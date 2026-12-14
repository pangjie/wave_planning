# 任务协调层：串行占用浏览器、持久化进度、保留业务结果，并调度显式重试/跟随打印。
# JobRecord 是业务记录；tasks 是正在执行/清理的协程。终态记录不等于浏览器已释放。
from __future__ import annotations

import asyncio
import json
import logging
import os
import tempfile
import time
from contextlib import suppress
from dataclasses import asdict
from copy import deepcopy
from datetime import date, datetime
from typing import Literal
from pathlib import Path
from uuid import uuid4

from pydantic import BaseModel, Field

from app.automation.wms_wave_generate import SegmentWaveOutcome
from app.automation import (
    ExportResult,
    WaveGenerateResult,
    WavePickResult,
    WavePrintResult,
    LabelPrintResult,
    WmsWaveLabelAutomation,
    WmsExportAutomation,
    WmsWaveGenerateAutomation,
    WmsWavePickAutomation,
    WmsWavePrintAutomation,
    WmsInventoryExportAutomation,
)
from app.core.config import Settings
from app.automation.common import CheckpointError
from app.automation.custom_pick_list import generate_custom_pick_pdfs
from app.services.wave_records import read_records, upsert_records
from app.services.job_plans import save_plan, validate_plan, read_plan


JobStatus = Literal["queued", "running", "succeeded", "partial", "failed", "cancelled"]
RunMode = Literal["export", "print_waves", "pick_waves", "generate_waves", "inventory_sync"]
BrowserMode = Literal["headed", "headless"]


class ActiveJobConflictError(RuntimeError):
    """Raised when a second production task is submitted while one is active."""


class JobEvent(BaseModel):
    """One progress log line emitted by a running job."""
    stage: str
    message: str
    at: str = Field(default_factory=lambda: datetime.now().astimezone().isoformat())


class JobRecord(BaseModel):
    """In-memory projection of a submitted automation job."""
    id: str
    mode: RunMode
    browser_mode: BrowserMode = "headed"
    status: JobStatus = "queued"
    created_at: str = Field(default_factory=lambda: datetime.now().astimezone().isoformat())
    updated_at: str = Field(default_factory=lambda: datetime.now().astimezone().isoformat())
    events: list[JobEvent] = Field(default_factory=list)
    wave_nos: list[str] = Field(default_factory=list)
    wave_kinds: dict[str, str] = Field(default_factory=dict)
    segments: list[dict[str, object]] = Field(default_factory=list)
    reckless: bool = False
    generation_mode: Literal["channel", "scan"] = "channel"
    scan_phase: str | None = None
    scan_upper_merged_file: str | None = None
    scan_upper_planning_file: str | None = None
    result: dict[str, str | int | list[str] | list[dict[str, object]]] | None = None
    error: str | None = None
    persistence_error: str | None = None
    batch_id: str | None = None
    plan_id: str | None = None
    has_plan_snapshot: bool = False
    planning_export_file: str | None = None
    checkpoint_version: int = 0
    node_states: dict[str, str] = Field(default_factory=dict)
    current_node: str | None = None
    print_files: dict[str, dict[str, str]] = Field(default_factory=dict)
    custom_pick: bool = False
    label_prepare: bool = False
    label_items: list[dict[str, object]] = Field(default_factory=list)
    label_channel: str | None = None
    label_orders: int = 0
    label_skus: int = 0
    label_picks: int = 0
    custom_pick_file: str | None = None
    custom_follow_print: bool = False
    custom_follow_pick_file: str | None = None
    parent_id: str | None = None
    retry_job_id: str | None = None
    attempt: int = 1
    schedule_run_id: str | None = None
    schedule_stage: str | None = None
    created_range: dict[str, str] | None = None
    export_checkpoint: dict = Field(default_factory=dict)
    follow_print: bool = False
    follow_print_state: str = "off"
    follow_print_job_id: str | None = None
    follow_print_error: str | None = None
    generation_job_id: str | None = None
    inventory_wms_url: str | None = None
    inventory_url: str | None = None


class JobManager:
    """In-memory job registry with a single-browser concurrency guard."""

    def __init__(
        self,
        export_automation: WmsExportAutomation,
        wave_pick_automation: WmsWavePickAutomation | None = None,
        wave_print_automation: WmsWavePrintAutomation | None = None,
        wave_generate_automation: WmsWaveGenerateAutomation | None = None,
        label_print_automation: WmsWaveLabelAutomation | None = None,
        inventory_automation: WmsInventoryExportAutomation | None = None,
        settings: Settings | None = None,
    ) -> None:
        self.settings = settings
        self.export_automation = export_automation
        self.wave_pick_automation = wave_pick_automation
        self.wave_print_automation = wave_print_automation
        self.wave_generate_automation = wave_generate_automation
        self.label_print_automation = label_print_automation
        self.inventory_automation = inventory_automation
        # 波次记录目录：data/（与浏览器配置同级）
        self.wave_records_dir = (
            settings.browser_profile_dir.parent
            if settings
            else Path(__file__).resolve().parents[3] / "data"
        )
        # 任务历史在 data/jobs.json；普通历史按日保留，重试/截单/联程等按 _retain 延长。
        # 测试未提供 settings 时不落盘。
        self._jobs_file = self.wave_records_dir / "jobs.json"
        self.custom_picks_dir = self.wave_records_dir / "custom-picks"
        self._persist_enabled = settings is not None
        self._last_persist = 0.0
        self.jobs: dict[str, JobRecord] = {}
        self.tasks: dict[str, asyncio.Task[None]] = {}
        self._load_persisted()
        self._run_lock = asyncio.Lock()
        self.closing = False
        self.outputs_dir = settings.outputs_dir if settings else self.wave_records_dir.parent / "outputs"

    @staticmethod
    def _same_day(created_at: str) -> bool:
        try:
            return datetime.fromisoformat(created_at).date() == date.today()
        except ValueError:
            return False

    def _load_persisted(self) -> None:
        if not self._persist_enabled:
            return
        try:
            raw = json.loads(self._jobs_file.read_text("utf-8"))
        except FileNotFoundError:
            return
        except (json.JSONDecodeError, UnicodeError) as exc:
            raise ValueError(f"任务历史无法读取，原文件已保留：{self._jobs_file}（{exc}）") from exc
        # 先校验整份文件；不能跳过坏记录后把剩余部分覆盖回去。
        try:
            if not isinstance(raw, list):
                raise ValueError("根节点必须是任务列表")
            loaded: dict[str, JobRecord] = {}
            for item in raw:
                job = JobRecord.model_validate(item)
                datetime.fromisoformat(job.created_at)
                datetime.fromisoformat(job.updated_at)
                if not job.id or job.id in loaded:
                    raise ValueError("任务 ID 为空或重复")
                loaded[job.id] = job
        except ValueError as exc:
            raise ValueError(f"任务历史格式错误，原文件已保留：{self._jobs_file}（{exc}）") from exc
        recovered = False
        for job in loaded.values():
            if job.status in {"queued", "running"}:
                job.status = "failed"
                job.error = "服务重启，原任务已中断；已确认结果已保留，其余操作结果待核对，请勿直接重复执行。"
                job.updated_at = datetime.now().astimezone().isoformat()
                job.events.append(JobEvent(stage="interrupted", message=job.error))
                recovered = True
            if self._retain(job):
                self.jobs[job.id] = job
        if recovered:
            self._persist(force=True)

    def _retain(self, job: JobRecord) -> bool:
        if job.follow_print or job.generation_job_id:
            return True
        if job.schedule_run_id:
            return True
        # 跨午夜执行的任务不能被裁掉；重启发现的中断任务至少展示到恢复当天结束。
        return (job.checkpoint_version == 1 and job.status in {"failed", "partial"} and not job.retry_job_id) or self._same_day(job.created_at) or job.status in {"queued", "running"} or (
            any(event.stage == "interrupted" and self._same_day(event.at) for event in job.events)
        )

    def prune_old_history(self, before: datetime) -> int:
        """Remove terminal task records older than the cleanup cutoff.

        The cleanup coordinator owns the production lock and refuses to run while
        any task is active, so removing completed records is safe here.
        """
        removed = 0
        for job_id, job in list(self.jobs.items()):
            if job.status in {"queued", "running"}:
                continue
            try:
                updated = datetime.fromisoformat(job.updated_at)
            except (TypeError, ValueError):
                continue
            if updated >= before:
                continue
            del self.jobs[job_id]
            task = self.tasks.get(job_id)
            if task is None or task.done():
                self.tasks.pop(job_id, None)
            removed += 1
        if removed:
            self._persist(force=True)
        return removed

    def _persist(self, force: bool = False) -> None:
        """节流写盘：事件流最多每秒写一次；force=True（终态）总是写。"""
        if not self._persist_enabled:
            return
        now = time.monotonic()
        if not force and now - self._last_persist < 1.0:
            return
        data = [job.model_dump(mode="json") for job in self.jobs.values() if self._retain(job)]
        data.sort(key=lambda item: item.get("created_at", ""))
        serialized = json.dumps(data, ensure_ascii=False, indent=1)
        self._jobs_file.parent.mkdir(parents=True, exist_ok=True)
        tmp: Path | None = None
        try:
            with tempfile.NamedTemporaryFile(
                mode="w", encoding="utf-8", dir=self._jobs_file.parent,
                prefix=".jobs-", suffix=".tmp", delete=False,
            ) as temporary:
                tmp = Path(temporary.name)
                temporary.write(serialized)
            os.replace(tmp, self._jobs_file)
            self._last_persist = now
        finally:
            if tmp is not None:
                with suppress(FileNotFoundError):
                    tmp.unlink()

    @staticmethod
    def _storage_warning(job: JobRecord, target: str, exc: Exception) -> None:
        message = f"{target}保存失败：{exc}。已确认结果仍保留在当前任务中；请先处理保存问题，勿重复执行 WMS 操作。"
        if job.persistence_error != message:
            job.events.append(JobEvent(stage="persistence_warning", message=message))
        job.persistence_error = message

    def _save_job(self, job: JobRecord, *, force: bool = False) -> bool:
        job.updated_at = datetime.now().astimezone().isoformat()
        try:
            self._persist(force=force)
            return True
        except OSError as exc:
            self._storage_warning(job, "任务记录", exc)
            return False

    def _save_wave_records(self, job: JobRecord) -> bool:
        outcomes = (job.result or {}).get("segments", [])
        try:
            records = []
            submitted = {(s["channel"], s["seg_name"]): s for s in job.segments}
            for outcome in outcomes:
                if not isinstance(outcome, dict) or not outcome.get("wave_no"):
                    continue
                record = dict(outcome)
                if job.plan_id:
                    segment = submitted.get((outcome.get("channel"), outcome.get("seg_name")))
                    if segment is None:
                        raise ValueError("已确认波次无法匹配提交分段")
                    record.update(batch_id=job.batch_id, plan_id=job.plan_id,
                                  job_id=job.id, order_nos=segment["order_nos"])
                records.append(record)
            upsert_records(self.wave_records_dir, records)
            return True
        except (OSError, ValueError) as exc:
            self._storage_warning(job, "波次历史", exc)
            return False

    def create(
        self,
        mode: RunMode,
        browser_mode: BrowserMode = "headed",
        *,
        wave_nos: list[str] | None = None,
        wave_kinds: dict[str, str] | None = None,
        segments: list[dict[str, object]] | None = None,
        reckless: bool = False,
        generation_mode: Literal["channel", "scan"] = "channel",
        batch_id: str | None = None,
        plan_id: str | None = None,
        plan_snapshot: dict | None = None,
        schedule_run_id: str | None = None,
        schedule_stage: str | None = None,
        created_range: dict[str, str] | None = None,
        export_checkpoint: dict | None = None,
        follow_print: bool = False,
        generation_job_id: str | None = None,
        custom_pick: bool = False,
        label_prepare: bool = False,
        label_items: list[dict[str, object]] | None = None,
        label_channel: str | None = None,
        label_orders: int = 0,
        label_skus: int = 0,
        label_picks: int = 0,
        custom_pick_items: list[dict[str, object]] | None = None,
        custom_follow_print: bool = False,
        custom_pick_segments: list[dict[str, object]] | None = None,
        inventory_wms_url: str | None = None,
        inventory_url: str | None = None,
    ) -> JobRecord:
        active_job = next(
            (job for job in self.jobs.values() if job.status in {"queued", "running"}),
            None,
        )
        if active_job or self._run_lock.locked() or any(not task.done() for task in self.tasks.values()):
            raise ActiveJobConflictError(
                "已有任务正在排队或执行，请等待当前任务结束后再提交。"
            )
        if mode == "generate_waves":
            # 已知历史不可读取时不要先去 WMS 建立波次。
            read_records(self.wave_records_dir)
        if any(v is not None for v in (batch_id, plan_id, plan_snapshot)):
            if mode != "generate_waves" or not batch_id or not plan_id or plan_snapshot is None:
                raise ValueError("计划身份与快照必须一起提交，且仅用于生成波次")
            validate_plan(plan_snapshot, segments or [])
        if follow_print:
            if mode != "generate_waves" or plan_snapshot is None:
                raise ValueError("跟随打印需要生成任务的完整快照")
            refs = next(s for s in plan_snapshot["workbook"]["sheets"] if s["name"] == "波次表")["waveRefs"]
            if any(r.get("kind") not in {"paper", "mix", "hot", "multi"} for r in refs):
                raise ValueError("跟随打印缺少明确分类")
        if custom_follow_print:
            if mode != "generate_waves" or not follow_print or plan_snapshot is None:
                raise ValueError("自定义跟随打印只支持带计划快照的生成任务")
        elif custom_pick_segments:
            raise ValueError("非生成任务不能提交自定义跟随打印分段")
        if custom_pick:
            if mode != "print_waves":
                raise ValueError("自定义拣货单只支持打印波次")
            if not custom_pick_items:
                raise ValueError("自定义拣货单缺少拣货数据")
            if any(not isinstance(item, dict) or not item.get("wave_no") or not item.get("rows") for item in custom_pick_items):
                raise ValueError("自定义拣货单数据不完整")
        elif custom_pick_items:
            raise ValueError("非自定义打印不能提交拣货单数据")
        kinds = dict(wave_kinds or {})
        if label_prepare:
            if mode != "print_waves":
                raise ValueError("面单准备只支持打印波次任务")
            if not label_items:
                raise ValueError("面单准备缺少波次条目")
            if len(label_items) > 5:
                raise ValueError("面单内存模式一次最多准备 5 个波次")
            if custom_pick:
                raise ValueError("面单准备不能同时使用自定义拣货单")
            if len({str(i.get("wave_no") or "") for i in label_items}) != len(label_items):
                raise ValueError("面单准备波次重复")
        if kinds:
            if mode != "print_waves":
                raise ValueError("只有特定波次打印任务可以提供波次分类")
            if set(kinds) != set(wave_nos or []):
                raise ValueError("波次分类必须覆盖本次打印的全部波次")
            allowed = {"paper", "mix", "hot", "multi"} if label_prepare else {"paper", "mix"}
            if any(kind not in allowed for kind in kinds.values()):
                raise ValueError("波次分类无效")
        if label_prepare and len(kinds) != len(wave_nos or []):
            raise ValueError("面单准备必须为每个波次提供分类")
        if label_prepare and not label_items:
            raise ValueError("面单准备缺少批次条目")
        job = JobRecord(
            id=uuid4().hex,
            mode=mode,
            browser_mode=browser_mode,
            wave_nos=list(wave_nos or []),
            wave_kinds=kinds,
            segments=deepcopy(segments or []),
            reckless=reckless,
            generation_mode=generation_mode,
            batch_id=batch_id, plan_id=plan_id, has_plan_snapshot=plan_snapshot is not None,
            checkpoint_version=1 if mode in {"generate_waves", "print_waves"} else 0,
            node_states={self.segment_key(s): "pending" for s in (segments or [])},
            schedule_run_id=schedule_run_id, schedule_stage=schedule_stage,
            created_range=deepcopy(created_range), export_checkpoint=deepcopy(export_checkpoint or {}),
            follow_print=follow_print,
            follow_print_state=("managed" if generation_mode == "scan" else ("waiting_generation" if follow_print else "off")),
            generation_job_id=generation_job_id,
            custom_pick=custom_pick,
            label_prepare=label_prepare,
            label_items=deepcopy(label_items or []),
            label_channel=label_channel,
            label_orders=label_orders,
            label_skus=label_skus,
            label_picks=label_picks,
            custom_follow_print=custom_follow_print,
            scan_phase=("upper_generate" if generation_mode == "scan" else None),
            inventory_wms_url=inventory_wms_url,
            inventory_url=inventory_url,
        )
        if plan_snapshot is not None:
            # 先保存不可变快照；任一步失败均不得启动生产任务。
            save_plan(self.wave_records_dir, job.id, plan_snapshot)
        job.events.append(JobEvent(stage="queued", message="任务已进入队列。"))
        self.jobs[job.id] = job
        generation = self.jobs.get(generation_job_id or "")
        if generation_job_id and (not generation or generation.follow_print_state != "pending" or generation.follow_print_job_id):
            del self.jobs[job.id]
            raise ValueError("跟随打印关联状态已改变，未重复启动")
        if generation:
            generation.follow_print_job_id = job.id
            generation.follow_print_state = "started"
        custom_manifest: Path | None = None
        follow_manifest: Path | None = None
        try:
            if custom_pick and custom_pick_items:
                self.custom_picks_dir.mkdir(parents=True, exist_ok=True)
                custom_manifest = self.custom_picks_dir / f"{job.id}.json"
                tmp = custom_manifest.with_suffix(".tmp")
                tmp.write_text(json.dumps(custom_pick_items, ensure_ascii=False), "utf-8")
                tmp.replace(custom_manifest)
                job.custom_pick_file = custom_manifest.name
            if custom_follow_print:
                self.custom_picks_dir.mkdir(parents=True, exist_ok=True)
                follow_manifest = self.custom_picks_dir / f"{job.id}-follow.json"
                tmp = follow_manifest.with_suffix(".tmp")
                tmp.write_text(json.dumps(custom_pick_segments or [], ensure_ascii=False), "utf-8")
                tmp.replace(follow_manifest)
                job.custom_follow_pick_file = follow_manifest.name
            # 必须先成功保存接受的请求，再安排生产执行；不能被日志节流跳过。
            self._persist(force=True)
            task = asyncio.create_task(self._execute(job.id))
            self.tasks[job.id] = task
            task.add_done_callback(lambda finished: self._release_task(job.id, finished))
        except Exception:
            # No ghost queued job may survive a failed manifest/persist/task
            # creation, or every later create() would be rejected as active.
            self.jobs.pop(job.id, None)
            for path in (custom_manifest, follow_manifest):
                if path:
                    path.unlink(missing_ok=True)
            if generation:
                generation.follow_print_job_id = None
                generation.follow_print_state = "pending"
            raise
        return job

    @staticmethod
    def segment_key(segment: dict) -> str:
        return json.dumps([segment["channel"], segment["seg_name"]], ensure_ascii=False)

    def retry(self, job_id: str) -> JobRecord:
        # 方案 B：创建新轮次，沿用原始输入和可靠结果，不读取当前网页上的新规划。
        # pending/searching 未进入生产提交，可续跑；done 跳过；uncertain 必须人工核对。
        # 先持久化父子关联再调度，保证重复点击/HTTP 响应丢失不会创建两个重试任务。
        original = self.jobs.get(job_id)
        if original is None:
            raise ValueError("原任务不存在。")
        # An interrupted HTTP response may be retried; never create two rounds.
        if original.retry_job_id:
            child = self.jobs.get(original.retry_job_id)
            if child is None:
                raise ValueError("该任务已有重试记录，但记录不可用，请勿重复执行。")
            return child
        if original.status not in {"failed", "partial"} or original.mode not in {"generate_waves", "print_waves"}:
            raise ValueError("仅失败或部分完成的生成/打印任务可以重试；主动取消不续跑。")
        if original.checkpoint_version != 1 or original.persistence_error:
            raise ValueError("缺少可靠续跑记录或记录保存异常，请先核对，不能直接重试。")
        if any(j.status in {"queued", "running"} for j in self.jobs.values()) or any(not t.done() for t in self.tasks.values()):
            raise ActiveJobConflictError("任务或浏览器清理仍在运行，请稍后重试。")
        snapshot = None
        if original.mode == "generate_waves":
            expected = {self.segment_key(s) for s in original.segments}
            if set(original.node_states) != expected or any(v not in {"pending", "searching", "done"} for v in original.node_states.values()):
                raise ValueError("存在已尝试提交但结果未确认的分段，方案 B 不会重复提交，请人工核对 WMS。")
            confirmed = {self.segment_key(s) for s in (original.result or {}).get("segments", []) if s.get("wave_no")}
            if confirmed != {k for k, v in original.node_states.items() if v == "done"}:
                raise ValueError("已确认波次与续跑记录不一致，请人工核对。")
            if not original.has_plan_snapshot:
                raise ValueError("缺少原始计划快照，不能安全续跑。")
            snapshot = read_plan(self.wave_records_dir, original.id, original.segments)
            read_records(self.wave_records_dir)
        child = original.model_copy(deep=True)
        child.id = uuid4().hex
        child.parent_id = original.id
        child.retry_job_id = None
        child.attempt += 1
        child.created_at = child.updated_at = datetime.now().astimezone().isoformat()
        child.status = "queued"
        child.error = None
        child.current_node = None
        child.planning_export_file = None
        if child.follow_print:
            child.follow_print_job_id = None
            child.follow_print_state = (
                "cancelled" if original.follow_print_state == "cancelled"
                else ("managed" if child.generation_mode == "scan" else "waiting_generation")
            )
            child.follow_print_error = None
        child.events = [JobEvent(stage="queued", message=f"第 {child.attempt} 轮：按原任务输入续跑，保留已确认结果。")]
        if child.mode == "generate_waves":
            child.result = {"mode": child.mode, "segments": [s for s in (original.result or {}).get("segments", []) if s.get("wave_no")]}
        else:
            child.result = None  # Never advertise an earlier partial merge as this round's result.
        if snapshot is not None:
            save_plan(self.wave_records_dir, child.id, snapshot)
        self.jobs[child.id] = child
        original.retry_job_id = child.id
        try:
            self._persist(force=True)
        except OSError:
            original.retry_job_id = None
            del self.jobs[child.id]
            raise
        task = asyncio.create_task(self._execute(child.id))
        self.tasks[child.id] = task
        task.add_done_callback(lambda finished: self._release_task(child.id, finished))
        return child

    def _release_task(self, job_id: str, task: asyncio.Task[None]) -> None:
        # A terminal status alone is not enough: browser teardown and final
        # persistence must finish before shutdown stops tracking this executor.
        if self.tasks.get(job_id) is task:
            del self.tasks[job_id]
        if not task.cancelled():
            error = task.exception()
            if error is not None:
                logging.getLogger(__name__).error(
                    "后台任务 %s 意外退出", job_id,
                    exc_info=(type(error), error, error.__traceback__),
                )
        self.dispatch_follow_print()

    def cancel_follow_print(self, job_id: str) -> None:
        job = self.jobs.get(job_id)
        if not job or not job.follow_print:
            raise ValueError("不存在跟随打印设置")
        if job.follow_print_job_id:
            raise ValueError("打印任务已经创建，请取消正在执行的打印任务")
        previous = job.follow_print_state
        job.follow_print_state = "cancelled"
        try:
            self._persist(force=True)
        except OSError:
            job.follow_print_state = previous
            raise

    def arm_follow_print(self, job_id: str) -> None:
        # “生成完成”和“规划文件已保存”是两道独立门槛；只有二者都满足才允许打印。
        job = self.jobs[job_id]
        if (not job.follow_print or job.generation_mode == "scan" or
                job.status != "succeeded" or not job.planning_export_file or job.retry_job_id):
            return
        if job.follow_print_state not in {"waiting_generation", "waiting_file", "pending"}:
            return
        job.follow_print_state = "pending"
        self._persist(force=True)
        self.dispatch_follow_print()

    def _follow_waves(self, job: JobRecord) -> dict[str, str]:
        """Use typed original row refs, never names or current UI selection."""
        # 返回 wave_no -> kind；跟随打印只取 paper/mix，子任务可直接据此生成三版合并。
        from openpyxl import load_workbook
        if job.persistence_error:
            raise ValueError("生成记录保存异常，请人工核对")
        plan = read_plan(self.wave_records_dir, job.id, job.segments)
        table = next(s for s in plan["workbook"]["sheets"] if s["name"] == "波次表")
        outcomes = (job.result or {}).get("segments", [])
        by_key = {self.segment_key(s): s.get("wave_no") for s in outcomes}
        expected = {self.segment_key(s) for s in job.segments}
        if set(by_key) != expected or len(outcomes) != len(expected) or any(not by_key[k] or job.node_states.get(k) != "done" for k in expected):
            raise ValueError("生成结果尚未全部确认，不能跟随打印")
        if len(set(by_key.values())) != len(expected):
            raise ValueError("波次号重复，不能跟随打印")
        path = self.outputs_dir / job.planning_export_file
        book = load_workbook(path, read_only=True, data_only=True)
        waves: dict[str, str] = {}
        try:
            sheet = book["波次表"]
            rows = list(sheet.values)
            for ref in sorted(table["waveRefs"], key=lambda r: r["row"]):
                wave = by_key[self.segment_key(ref)]
                if ref.get("kind") not in {"paper", "mix", "hot", "multi"}:
                    raise ValueError("快照缺少明确分类")
                if ref["row"] >= len(rows) or len(rows[ref["row"]]) < 7 or rows[ref["row"]][2] != wave or rows[ref["row"]][6] != table["aoa"][ref["row"]][6]:
                    raise ValueError("已保存规划文件与确认波次不一致")
                if ref["kind"] in {"paper", "mix"}:
                    waves[wave] = ref["kind"]
        finally:
            book.close()
        return waves

    def _custom_follow_items(self, job: JobRecord, only_keys: set[str] | None = None) -> list[dict[str, object]]:
        """Map pre-submitted segment rows to confirmed wave numbers; no WMS fallback."""
        if not job.custom_follow_print or not job.custom_follow_pick_file:
            raise ValueError("自定义跟随打印缺少提交清单")
        manifest = self.custom_picks_dir / job.custom_follow_pick_file
        try:
            raw = json.loads(manifest.read_text("utf-8"))
        except (OSError, json.JSONDecodeError) as exc:
            raise ValueError(f"自定义跟随打印清单读取失败：{exc}") from exc
        if not isinstance(raw, list):
            raise ValueError("自定义跟随打印清单格式无效")
        by_key: dict[tuple[str, str], dict[str, object]] = {}
        for item in raw:
            if not isinstance(item, dict):
                raise ValueError("自定义跟随打印清单条目无效")
            key = (str(item.get("channel") or ""), str(item.get("seg_name") or ""))
            if not key[0] or not key[1] or key in by_key:
                raise ValueError("自定义跟随打印清单分段缺失或重复")
            by_key[key] = item

        plan = read_plan(self.wave_records_dir, job.id, job.segments)
        table = next(s for s in plan["workbook"]["sheets"] if s["name"] == "波次表")
        outcome_by_key = {
            self.segment_key(s): str(s["wave_no"])
            for s in (job.result or {}).get("segments", [])
            if s.get("wave_no")
        }
        items: list[dict[str, object]] = []
        for ref in sorted(table["waveRefs"], key=lambda r: r["row"]):
            if ref.get("kind") not in {"paper", "mix"}:
                continue
            key = (str(ref["channel"]), str(ref["seg_name"]))
            seg_key = self.segment_key({"channel": key[0], "seg_name": key[1]})
            if only_keys is not None and seg_key not in only_keys:
                continue
            if key not in by_key:
                raise ValueError(f"自定义跟随打印缺少分段：{key[0]} / {key[1]}")
            wave = outcome_by_key.get(seg_key)
            if not wave:
                raise ValueError(f"自定义跟随打印分段尚无确认波次：{key[0]} / {key[1]}")
            data = by_key[key]
            items.append({
                "wave_no": wave,
                "channel": key[0],
                "kind": ref["kind"],
                "order_count": int(data.get("order_count") or 0),
                "sku_count": int(data.get("sku_count") or 0),
                "pick_qty": int(data.get("pick_qty") or 0),
                "rows": data["rows"],
            })
        if len({item["wave_no"] for item in items}) != len(items):
            raise ValueError("自定义跟随打印存在重复波次号")
        return items

    def dispatch_follow_print(self) -> None:
        if self.closing or self._run_lock.locked() or any(not t.done() for t in self.tasks.values()) or any(j.status in {"queued", "running"} for j in self.jobs.values()):
            return
        for job in list(self.jobs.values()):
            if (not job.follow_print or job.generation_mode == "scan" or
                job.status != "succeeded" or not job.planning_export_file or
                job.retry_job_id or job.follow_print_job_id):
                continue
            if job.follow_print_state not in {"waiting_generation", "waiting_file", "pending"}:
                continue
            try:
                waves = self._follow_waves(job)
                if not waves:
                    job.follow_print_state = "skipped"
                    job.events.append(JobEvent(stage="follow_print", message="本次没有单件或混件波次，已跳过跟随打印。"))
                    self._persist(force=True)
                    continue
                job.follow_print_state = "pending"
                if job.custom_follow_print:
                    custom_items = self._custom_follow_items(job)
                    if not custom_items:
                        job.follow_print_state = "skipped"
                        job.events.append(JobEvent(stage="follow_print", message="本次没有可生成自定义拣货单的单件或混件波次，已跳过跟随打印。"))
                        self._persist(force=True)
                        continue
                    # Parent link and child are persisted together by create(), before execution.
                    self.create("print_waves", job.browser_mode, wave_nos=[str(i["wave_no"]) for i in custom_items],
                                custom_pick=True, custom_pick_items=custom_items,
                                generation_job_id=job.id)
                else:
                    # Parent link and child are persisted together by create(), before execution.
                    self.create("print_waves", job.browser_mode, wave_nos=list(waves), wave_kinds=waves,
                                generation_job_id=job.id)
                return
            except Exception as exc:
                job.follow_print_state = "blocked"
                job.follow_print_error = str(exc)
                self._save_job(job, force=True)

    def get(self, job_id: str) -> JobRecord | None:
        return self.jobs.get(job_id)

    def list(self) -> list[JobRecord]:
        # 与 jobs.json 留存口径一致，包含尚在执行或今天恢复的跨日任务。
        return sorted(
            (job for job in self.jobs.values() if self._retain(job)),
            key=lambda item: item.created_at,
            reverse=True,
        )[:50]

    async def cancel(self, job_id: str) -> JobRecord | None:
        job = self.jobs.get(job_id)
        task = self.tasks.get(job_id)
        if not job:
            return None
        if task and not task.done():
            # A second cancellation must not interrupt browser teardown already
            # underway (for example, service shutdown after the user cancelled).
            if not task.cancelling():
                task.cancel()
            try:
                await asyncio.shield(task)
            except asyncio.CancelledError:
                if not task.done():
                    # The caller disappeared, but the executor still owns its
                    # cleanup. It will persist its own terminal state on exit.
                    raise
        if job.status in {"queued", "running"}:
            job.status = "cancelled"
            job.updated_at = datetime.now().astimezone().isoformat()
            if not job.events or job.events[-1].stage != "cancelled":
                job.events.append(JobEvent(stage="cancelled", message="任务已取消。"))
        self._save_job(job, force=True)
        return job

    async def _run_scan_generation(self, job: JobRecord, progress: ProgressCallback) -> WaveGenerateResult:
        """Run scan priority as upper generation → upper print/merge → lower generation.

        打印复用现有 WmsWavePrintAutomation；生成/打印串行，不并发打开生产页面。
        """
        if not self.wave_generate_automation:
            raise RuntimeError("生成波次自动化尚未配置。")
        valid_kinds = {"hot", "paper", "multi", "mix"}
        if any(s.get("kind") not in valid_kinds for s in job.segments):
            raise ValueError("扫描优先分段缺少有效分类")
        upper = [s for s in job.segments if s.get("kind") in {"paper", "mix"}]
        lower = [s for s in job.segments if s.get("kind") in {"hot", "multi"}]
        warnings: list[str] = []
        results: list[WaveGenerateResult] = []
        last_url = ""

        async def run_part(part: list[dict[str, object]], phase: str) -> WaveGenerateResult | None:
            nonlocal last_url
            remaining = [s for s in part if job.node_states.get(self.segment_key(s)) != "done"]
            if not remaining:
                return None
            job.scan_phase = phase
            self._save_job(job, force=True)
            await progress("scan_phase", f"扫描优先：开始{phase}（{len(remaining)} 个未完成分段）。")
            res = await self.wave_generate_automation.run(
                progress,
                headless=job.browser_mode == "headless",
                segments=remaining,
                reckless=job.reckless,
            )
            results.append(res)
            last_url = res.current_url or last_url
            warnings.extend(res.warnings)
            return res

        # 上半区：单件 + 混件
        await run_part(upper, "upper_generate")
        upper_keys = [self.segment_key(s) for s in upper]
        if any(job.node_states.get(key) != "done" for key in upper_keys):
            return self._scan_result(job, warnings, last_url, results)
        if upper:
            await progress(
                "scan_upper_complete",
                f"扫描优先：上半区 {len(upper)} 个分段已生成，立即导出上半区波次规划。",
            )

        # 上半区打印和合并。只有用户开启跟随打印时才执行；不再强制。
        if job.follow_print and not job.scan_upper_merged_file:
            waves = [
                str(o["wave_no"])
                for s in upper
                for o in [self._outcome_for(job, s)]
                if o and o.get("wave_no")
            ]
            if waves:
                job.scan_phase = "upper_print"
                self._save_job(job, force=True)
                await progress(
                    "scan_upper_print",
                    f"扫描优先：上半区 {len(waves)} 个波次已全部生成，开始跟随打印并合并。",
                )
                if job.custom_follow_print:
                    custom_items = self._custom_follow_items(job, only_keys=set(upper_keys))
                    if not custom_items:
                        raise ValueError("自定义跟随打印缺少上半区拣货数据")
                    custom_result = await generate_custom_pick_pdfs(
                        progress, items=custom_items, output_dir=self.outputs_dir, job_id=job.id,
                        browser_channel=getattr(self.settings, "browser_channel", None),
                        merge_variants=False,
                    )
                    warnings.extend(custom_result.warnings)
                    if not custom_result.merged_file:
                        raise RuntimeError("上半区自定义拣货单已完成但没有合并文件")
                    job.scan_upper_merged_file = custom_result.merged_file
                else:
                    if not self.wave_print_automation:
                        raise RuntimeError("打印波次自动化尚未配置。")
                    print_result = await self.wave_print_automation.run(
                        progress,
                        wave_nos=waves,
                        headless=job.browser_mode == "headless",
                        completed_files=job.print_files or None,
                    )
                    warnings.extend(print_result.warnings)
                    if not print_result.merged_file:
                        raise RuntimeError("上半区打印已完成但没有合并文件")
                    job.scan_upper_merged_file = print_result.merged_file
                job.scan_phase = "lower_generate"
                self._save_job(job, force=True)
                await progress(
                    "scan_upper_merged",
                    f"扫描优先：上半区汇总拣货单已合并：{job.scan_upper_merged_file}",
                )
        if job.scan_upper_merged_file:
            job.scan_phase = "lower_generate"
            self._save_job(job, force=True)

        # 下半区：爆品 + 多件
        await run_part(lower, "lower_generate")
        lower_keys = [self.segment_key(s) for s in lower]
        if all(job.node_states.get(key) == "done" for key in lower_keys):
            job.scan_phase = "done"
            self._save_job(job, force=True)
        return self._scan_result(job, warnings, last_url, results)

    def _outcome_for(self, job: JobRecord, segment: dict[str, object]) -> dict[str, object] | None:
        key = self.segment_key(segment)
        for outcome in (job.result or {}).get("segments", []):
            if self.segment_key(outcome) == key:
                return outcome
        return None

    def _scan_result(
        self,
        job: JobRecord,
        warnings: list[str],
        last_url: str,
        results: list[WaveGenerateResult],
    ) -> WaveGenerateResult:
        by_key: dict[str, dict[str, object]] = {}
        for result in results:
            for outcome in result.segments:
                by_key[self.segment_key(outcome.__dict__)] = outcome.__dict__
        for outcome in (job.result or {}).get("segments", []):
            by_key[self.segment_key(outcome)] = outcome
        segments: list[SegmentWaveOutcome] = []
        for item in job.segments:
            key = self.segment_key(item)
            outcome = by_key.get(key)
            segments.append(SegmentWaveOutcome(
                channel=str(item["channel"]),
                seg_name=str(item["seg_name"]),
                order_count=len(item.get("order_nos") or []),
                wave_no=(str(outcome["wave_no"]) if outcome and outcome.get("wave_no") else None),
                note=(str(outcome["note"]) if outcome and outcome.get("note") else None),
            ))
        generated = sum(1 for item in segments if item.wave_no)
        failed = len(segments) - generated
        message = (
            f"扫描优先完成：上半区/下半区累计 {generated}/{len(segments)} 个分段成功。"
            if not failed else
            f"扫描优先部分完成：{generated}/{len(segments)} 个分段成功，{failed} 个分段失败（详见结果明细）。"
        )
        return WaveGenerateResult(
            mode="generate_waves",
            current_url=last_url,
            message=message,
            completed_at=datetime.now().astimezone().isoformat(),
            segments=segments,
            generated_count=generated,
            failed_count=failed,
            warnings=warnings,
            merged_file=job.scan_upper_merged_file,
        )

    async def _execute(self, job_id: str) -> None:
        # progress 不只是日志接口：检查点事件会同步保存，可抛错阻止下一步操作。
        # 因此自动化代码必须 await progress，不能把关键事件改成后台 fire-and-forget。
        job = self.jobs[job_id]

        async def progress(stage: str, message: str) -> None:
            job.status = "running"
            job.updated_at = datetime.now().astimezone().isoformat()
            job.events.append(JobEvent(stage=stage, message=message))
            if stage == "export_checkpoint":
                job.export_checkpoint.update(json.loads(message))
                try:
                    self._persist(force=True)
                except OSError as exc:
                    raise CheckpointError("导出检查点未保存，已停止执行。") from exc
                return
            if stage in {"segment_start", "wave_submitting", "print_checkpoint"}:
                if stage == "segment_start":
                    key = self.segment_key(json.loads(message))
                    if key not in job.node_states:
                        raise ValueError("分段检查点不属于原任务")
                    job.current_node = key
                    job.node_states[key] = "searching"
                elif stage == "wave_submitting":
                    # 真正点击提交前写 uncertain；进程若此时退出，也不能直接重复提交。
                    if job.current_node is None:
                        raise ValueError("提交缺少分段检查点")
                    job.node_states[job.current_node] = "uncertain"
                else:
                    data = json.loads(message)
                    allowed_waves = set(job.wave_nos)
                    if job.generation_mode == "scan":
                        allowed_waves.update(
                            str(o.get("wave_no"))
                            for o in (job.result or {}).get("segments", [])
                            if o.get("wave_no")
                        )
                    if data["wave_no"] not in allowed_waves:
                        raise ValueError("打印检查点不属于原任务")
                    job.print_files[data.pop("wave_no")] = data
                if not self._save_job(job, force=True):
                    raise CheckpointError("续跑检查点保存失败，停止操作。")
            # 生成波次逐段上报：立即持久化，保证中断时已完成分段的波次号不丢失
            if stage == "segment_wave" and job.mode == "generate_waves":
                data = json.loads(message)
                if not isinstance(data, dict) or not data.get("wave_no"):
                    raise ValueError("分段成功事件缺少波次号，已停止。")
                if job.result is None:
                    job.result = {"mode": "generate_waves", "segments": []}
                outcomes = job.result.setdefault("segments", [])
                key = self.segment_key(data)
                if key not in job.node_states or any(o.get("wave_no") == data["wave_no"] and self.segment_key(o) != key for o in outcomes):
                    raise CheckpointError("确认波次与原分段不匹配或被多个分段共用，已停止，请核对。")
                if not any(o.get("wave_no") == data["wave_no"] for o in outcomes):
                    outcomes.append(data)
                job.result["generated_count"] = len(outcomes)
                job.node_states[key] = "done"
                # 先把业务事实存入任务；索引是派生记录，失败不能丢掉事实。
                job_saved = self._save_job(job, force=True)
                records_saved = self._save_wave_records(job)
                if not job_saved or not records_saved:
                    raise RuntimeError("已确认波次的本地记录保存失败，后续分段已停止；请核对已确认结果，勿重新生成。")
            else:
                # 普通日志写入失败会显示警告；确认波次的检查点必须强制成功。
                self._save_job(job)

        try:
            async with self._run_lock:
                if job.mode == "generate_waves":
                    if not self.wave_generate_automation:
                        raise RuntimeError("生成波次自动化尚未配置。")
                    if job.generation_mode == "scan":
                        result: WaveGenerateResult | WavePickResult | WavePrintResult | ExportResult = (
                            await self._run_scan_generation(job, progress)
                        )
                    else:
                        remaining = [s for s in job.segments if job.node_states.get(self.segment_key(s)) != "done"]
                        result = (
                            await self.wave_generate_automation.run(
                                progress,
                                headless=job.browser_mode == "headless",
                                segments=remaining,
                                reckless=job.reckless,
                            )
                            if remaining else WaveGenerateResult(mode="generate_waves", current_url="", message="已确认节点全部保留。",
                                completed_at=datetime.now().astimezone().isoformat(), segments=[], generated_count=0, failed_count=0)
                        )
                elif job.mode == "pick_waves":
                    if not self.wave_pick_automation:
                        raise RuntimeError("波次拣货自动化尚未配置。")
                    result: WavePickResult | WavePrintResult | ExportResult = (
                        await self.wave_pick_automation.run(
                            progress,
                            headless=job.browser_mode == "headless",
                            wave_nos=job.wave_nos,
                        )
                    )
                elif job.mode == "inventory_sync":
                    if not self.inventory_automation:
                        raise RuntimeError("内库库存同步自动化尚未配置。")
                    result = await self.inventory_automation.run(
                        progress,
                        headless=job.browser_mode == "headless",
                        wms_url=job.inventory_wms_url or "https://wms.xlwms.com/stock/sku",
                        inventory_url=job.inventory_url,
                    )
                elif job.mode == "print_waves":
                    if job.label_prepare:
                        if not self.label_print_automation:
                            raise RuntimeError("面单打印自动化尚未配置。")
                        result = await self.label_print_automation.prepare_batch_memory(
                            progress, job_id=job.id, items=job.label_items or [],
                            headless=job.browser_mode == "headless",
                        )
                    elif job.custom_pick:
                        # 纯本地链路：订单规划数据 -> HTML -> Chromium PDF，不打开 WMS。
                        from app.automation.custom_pick_list import generate_custom_pick_pdfs
                        if not job.custom_pick_file:
                            raise RuntimeError("自定义拣货单数据文件不存在。")
                        manifest = self.custom_picks_dir / job.custom_pick_file
                        try:
                            items = json.loads(manifest.read_text("utf-8"))
                        except (OSError, json.JSONDecodeError) as exc:
                            raise RuntimeError(f"自定义拣货单数据读取失败：{exc}") from exc
                        result = await generate_custom_pick_pdfs(
                            progress, items=items, output_dir=self.outputs_dir, job_id=job.id,
                            browser_channel=getattr(self.settings, "browser_channel", None),
                        )
                    else:
                        if not self.wave_print_automation:
                            raise RuntimeError("选中波次打印自动化尚未配置。")
                        print_kwargs = {"completed_files": job.print_files} if job.parent_id else {}
                        if job.wave_kinds:
                            print_kwargs["wave_kinds"] = dict(job.wave_kinds)
                        result = await self.wave_print_automation.run(
                            progress,
                            wave_nos=job.wave_nos,
                            headless=job.browser_mode == "headless",
                            **print_kwargs,
                        )
                else:
                    result = await self.export_automation.run(
                        progress,
                        headless=job.browser_mode == "headless",
                        **({"created_range": job.created_range, "checkpoint": job.export_checkpoint} if job.schedule_run_id else {}),
                    )
                result_data = {
                    key: value
                    for key, value in asdict(result).items()
                    if value is not None
                }
                if job.label_prepare and isinstance(result_data.get("items"), list):
                    result_data["failed_wave_nos"] = [
                        str(item.get("wave_no")) for item in result_data["items"]
                        if item.get("status") != "ready"
                    ]
                if job.custom_pick:
                    result_data["custom_pick_files"] = result_data.pop("files", [])
                if job.mode == "generate_waves":
                    combined = {self.segment_key(s): s for s in result_data.get("segments", [])}
                    # Confirmed checkpoints take precedence over cleanup errors.
                    combined.update({self.segment_key(s): s for s in (job.result or {}).get("segments", []) if s.get("wave_no")})
                    result_data["segments"] = [combined.get(self.segment_key(s), {"channel": s["channel"], "seg_name": s["seg_name"], "wave_no": None}) for s in job.segments]
                    result_data["generated_count"] = sum(bool(s.get("wave_no")) for s in result_data["segments"])
                    result_data["failed_count"] = len(job.segments) - result_data["generated_count"]
                    result_data["message"] = f"累计完成 {result_data['generated_count']}/{len(job.segments)} 个分段。"
            job.status = "partial" if (result_data.get("failed_wave_nos") or result_data.get("failed_count")) else "succeeded"
            job.result = result_data
            for notice in result_data.get("notices", []):
                if not any(event.message == notice for event in job.events):
                    job.events.append(JobEvent(stage="warning", message=notice))
            for warning in result_data.get("warnings", []):
                if not any(event.message == warning for event in job.events):
                    job.events.append(JobEvent(stage="warning", message=warning))
            completion_stage = (
                "completed_with_warnings"
                if job.status == "partial" or result_data.get("warnings") else "completed"
            )
            job.events.append(
                JobEvent(stage=completion_stage, message=str(result_data["message"]))
            )
        except asyncio.CancelledError:
            job.status = "cancelled"
            job.events.append(JobEvent(stage="cancelled", message="任务已取消。"))
            raise
        except Exception as exc:
            job.status = "failed"
            job.error = str(exc)
            job.events.append(JobEvent(stage="failed", message=str(exc)))
        finally:
            # 保存/索引异常只附警告，不能覆盖已确认的业务结果，也不能再次抛错丢失终态。
            if job.mode == "generate_waves" and job.result:
                self._save_wave_records(job)
            if (job.follow_print and job.generation_mode != "scan" and
                job.status == "succeeded" and job.follow_print_state == "waiting_generation"):
                job.follow_print_state = "waiting_file"
            self._save_job(job, force=True)
