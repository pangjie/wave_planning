"""Inventory-update task scheduler (native to this Python service).

One small scheduler for the "内库库存文件更新" task.  It uses the existing
JobManager for execution and browser concurrency, and stores its config and run
history as atomic JSON beside the other runtime data.
"""
from __future__ import annotations

import asyncio
import json
import logging
import math
from copy import deepcopy
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Literal
from uuid import uuid4
from zoneinfo import ZoneInfo

from pydantic import BaseModel, Field, field_validator

from app.automation.wms_inventory_export import DEFAULT_WMS_STOCK_URL
from app.services.inventory_api import DEFAULT_INVENTORY_URL
from app.services.job_manager import ActiveJobConflictError, JobManager

RATE_LIMIT_BACKOFF_SECONDS = [600, 1800]
SCHEDULE_GRACE_SECONDS = 300
DEFAULT_CATCHUP_MINUTES = 360
DEFAULT_TIMEOUT_MINUTES = 30
DEFAULT_MAX_ATTEMPTS = 2
HISTORY_LIMIT = 50


class InventorySchedulerError(RuntimeError):
    pass


class InventoryTaskBusy(InventorySchedulerError):
    pass


def now_utc() -> datetime:
    return datetime.now(timezone.utc)


class InventoryTaskConfig(BaseModel):
    enabled: bool = False
    mode: Literal["daily", "weekly", "monthly", "interval"] = "daily"
    time: str = "08:00"
    weekday: int = Field(default=1, ge=1, le=7)  # 1=Monday..7=Sunday
    day: int = Field(default=1, ge=1, le=31)
    interval_value: int = Field(default=1, ge=1, le=999)
    interval_unit: Literal["minute", "hour", "day"] = "hour"
    timezone: str = "America/New_York"
    misfire: Literal["skip", "run_once"] = "run_once"
    catchup_minutes: int = Field(default=DEFAULT_CATCHUP_MINUTES, ge=1, le=4320)
    overlap: Literal["skip", "queue"] = "skip"
    max_attempts: int = Field(default=DEFAULT_MAX_ATTEMPTS, ge=1, le=10)
    timeout_minutes: int = Field(default=DEFAULT_TIMEOUT_MINUTES, ge=1, le=720)
    wms_url: str = DEFAULT_WMS_STOCK_URL
    inventory_url: str = DEFAULT_INVENTORY_URL

    @field_validator("time")
    @classmethod
    def valid_time(cls, value: str) -> str:
        if len(value) != 5 or datetime.strptime(value, "%H:%M").strftime("%H:%M") != value:
            raise ValueError("运行时间必须为 HH:MM")
        return value

    @field_validator("timezone")
    @classmethod
    def valid_timezone(cls, value: str) -> str:
        try:
            ZoneInfo(value)
        except (KeyError, ValueError) as exc:
            raise ValueError("请选择有效 IANA 时区") from exc
        return value

    @field_validator("wms_url", "inventory_url")
    @classmethod
    def valid_url(cls, value: str) -> str:
        value = value.strip()
        if not value.startswith(("http://", "https://")):
            raise ValueError("地址必须以 http:// 或 https:// 开头")
        return value


def _local_candidate(day, hour: int, minute: int, zone: ZoneInfo) -> datetime | None:
    local = datetime(day.year, day.month, day.day, hour, minute, tzinfo=zone)
    utc = local.astimezone(timezone.utc)
    if utc.astimezone(zone).replace(tzinfo=None) != local.replace(tzinfo=None):
        return None  # DST gap
    return utc


def next_occurrence(
    config: InventoryTaskConfig,
    after: datetime,
    *,
    anchor: datetime | None = None,
) -> datetime:
    if after.tzinfo is None:
        after = after.replace(tzinfo=timezone.utc)
    if config.mode == "interval":
        seconds = {
            "minute": 60,
            "hour": 3600,
            "day": 86400,
        }[config.interval_unit] * config.interval_value
        base = anchor or after
        if base.tzinfo is None:
            base = base.replace(tzinfo=timezone.utc)
        elapsed = max(0.0, (after - base).total_seconds())
        steps = math.floor(elapsed / seconds) + 1
        return base + timedelta(seconds=steps * seconds)

    zone = ZoneInfo(config.timezone)
    hour, minute = (int(part) for part in config.time.split(":"))
    local_after = after.astimezone(zone)
    if config.mode == "daily":
        for offset in range(4):
            candidate = _local_candidate(local_after.date() + timedelta(days=offset), hour, minute, zone)
            if candidate and candidate > after:
                return candidate
        raise ValueError("无法计算下一次运行时间")

    if config.mode == "weekly":
        target = config.weekday - 1  # Python Monday=0; UI 1=Monday..7=Sunday
        for offset in range(0, 15):
            day = local_after.date() + timedelta(days=offset)
            if day.weekday() != target:
                continue
            candidate = _local_candidate(day, hour, minute, zone)
            if candidate and candidate > after:
                return candidate
        raise ValueError("无法计算下一次运行时间")

    # Monthly: skip months that do not have the selected day (e.g. Feb 31).
    year, month = local_after.year, local_after.month
    for _ in range(25):
        try:
            base_day = datetime(year, month, 1, tzinfo=zone)
            day = base_day.replace(day=config.day)
            candidate = _local_candidate(day.date(), hour, minute, zone)
            if candidate and candidate > after:
                return candidate
        except ValueError:
            pass
        next_month = datetime(year, month, 1, tzinfo=zone) + timedelta(days=32)
        year, month = next_month.year, next_month.month
    raise ValueError("无法计算下一次运行时间")


def schedule_rule_text(config: InventoryTaskConfig) -> str:
    tz = config.timezone
    if config.mode == "daily":
        return f"每天 {config.time}（{tz}）"
    if config.mode == "weekly":
        weekday = ["周一", "周二", "周三", "周四", "周五", "周六", "周日"][config.weekday - 1]
        return f"每{weekday} {config.time}（{tz}）"
    if config.mode == "monthly":
        return f"每月 {config.day} 日 {config.time}（{tz}）"
    unit = {"minute": "分钟", "hour": "小时", "day": "天"}[config.interval_unit]
    return f"每 {config.interval_value} {unit}（{tz}）"


def _iso(value: datetime | None) -> str | None:
    return value.astimezone(timezone.utc).isoformat() if value else None


def _parse_iso(value: object) -> datetime | None:
    if not isinstance(value, str) or not value:
        return None
    parsed = datetime.fromisoformat(value)
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=timezone.utc)
    return parsed


def format_local(value: datetime | str | None, tz: str) -> str:
    if not value:
        return "—"
    parsed = datetime.fromisoformat(value) if isinstance(value, str) else value
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=timezone.utc)
    try:
        return parsed.astimezone(ZoneInfo(tz)).strftime("%m-%d %H:%M")
    except Exception:
        return parsed.strftime("%m-%d %H:%M")


@dataclass
class InventoryScheduler:
    manager: JobManager
    root: Path
    config: InventoryTaskConfig = None  # type: ignore[assignment]
    next_run: datetime | None = None
    anchor: datetime | None = None
    runs: list[dict] = None  # type: ignore[assignment]
    error: str | None = None
    stop_event: asyncio.Event = None  # type: ignore[assignment]
    worker: asyncio.Task | None = None

    def __post_init__(self) -> None:
        self.config = InventoryTaskConfig()
        self.runs = []
        self.stop_event = asyncio.Event()
        self.path = self.root / "inventory-schedule.json"
        self.error = None
        if self.path.exists():
            try:
                data = json.loads(self.path.read_text("utf-8"))
                self.config = InventoryTaskConfig.model_validate(data["config"])
                self.next_run = _parse_iso(data.get("next_run"))
                self.anchor = _parse_iso(data.get("anchor"))
                self.runs = data.get("runs") or []
                if not isinstance(self.runs, list):
                    raise ValueError("执行记录格式错误")
                for run in self.runs:
                    for field in ("occurrence_at", "created_at"):
                        if run.get(field):
                            _parse_iso(run[field])
            except (OSError, ValueError, KeyError, TypeError) as exc:
                self.error = f"库存任务记录读取失败，调度已停用，原文件保留：{exc}"
                self.config.enabled = False
                self.next_run = None

    def save(self) -> None:
        self.path.parent.mkdir(parents=True, exist_ok=True)
        tmp = self.path.with_name(f".inventory-{uuid4().hex}.tmp")
        try:
            with tmp.open("w", encoding="utf-8") as stream:
                json.dump(
                    {
                        "config": self.config.model_dump(),
                        "next_run": _iso(self.next_run),
                        "anchor": _iso(self.anchor),
                        "runs": self.runs,
                    },
                    stream,
                    ensure_ascii=False,
                    indent=2,
                )
                stream.flush()
                import os
                os.fsync(stream.fileno())
            tmp.replace(self.path)
        finally:
            tmp.unlink(missing_ok=True)

    def _active_run(self) -> dict | None:
        return next(
            (
                run for run in self.runs
                if run.get("status") in {"queued", "running", "retrying", "waiting_for_human"}
            ),
            None,
        )

    def _manager_active(self) -> bool:
        return any(
            job.status in {"queued", "running"} for job in self.manager.jobs.values()
        )

    def _prune(self) -> None:
        if len(self.runs) > HISTORY_LIMIT:
            self.runs = self.runs[:HISTORY_LIMIT]

    def _new_run(
        self,
        *,
        trigger: str,
        occurrence: datetime,
        attempt: int = 1,
        max_attempts: int | None = None,
    ) -> dict:
        now = now_utc()
        return {
            "id": uuid4().hex,
            "task_key": "inventory",
            "occurrence_at": _iso(occurrence),
            "trigger": trigger,
            "status": "queued",
            "attempt": attempt,
            "max_attempts": max_attempts if max_attempts is not None else self.config.max_attempts,
            "job_id": None,
            "created_at": _iso(now),
            "started_at": None,
            "finished_at": None,
            "next_attempt_at": None,
            "error": None,
            "summary": None,
            "events": [],
            "result": None,
        }

    def _sync_events(self, run: dict, job) -> None:
        run["events"] = [
            {"at": event.at, "stage": event.stage, "message": event.message}
            for event in job.events
        ]

    async def _finish_with_failure(self, run: dict, message: str, *, now: datetime) -> None:
        run["error"] = message
        run["finished_at"] = _iso(now)
        if "WMS 未登录" in message or "登录失效" in message:
            run["status"] = "waiting_for_human"
            run["summary"] = "等待人工登录 WMS"
            return
        attempt = int(run.get("attempt") or 1)
        max_attempts = int(run.get("max_attempts") or self.config.max_attempts)
        if attempt < max_attempts:
            run["attempt"] = attempt + 1
            run["status"] = "retrying"
            delay = RATE_LIMIT_BACKOFF_SECONDS[min(attempt - 1, len(RATE_LIMIT_BACKOFF_SECONDS) - 1)]
            run["next_attempt_at"] = _iso(now + timedelta(seconds=delay))
            run["summary"] = f"第 {attempt} 次尝试失败，等待自动重试"
        else:
            run["status"] = "failed"
            run["summary"] = "失败"

    async def _monitor_running(self, now: datetime, changed: bool) -> bool:
        for run in self.runs:
            if run.get("status") != "running" or not run.get("job_id"):
                continue
            job = self.manager.get(str(run["job_id"]))
            if job is None:
                await self._finish_with_failure(run, "任务记录丢失，无法确认本次运行结果。", now=now)
                changed = True
                continue
            self._sync_events(run, job)
            if job.status in {"queued", "running"}:
                started = _parse_iso(run.get("started_at")) or now
                timeout = timedelta(minutes=int(run.get("timeout_minutes") or self.config.timeout_minutes))
                if now - started > timeout:
                    try:
                        await self.manager.cancel(job.id)
                    except Exception:
                        pass
                    await self._finish_with_failure(
                        run, f"运行超过 {int(timeout.total_seconds() // 60)} 分钟，已请求取消。", now=now
                    )
                    changed = True
                continue
            if job.status == "succeeded":
                result = job.result or {}
                run["status"] = "succeeded"
                run["finished_at"] = _iso(now)
                run["result"] = result
                run["summary"] = str(result.get("message") or "内库库存文件更新完成")
                run["error"] = None
                changed = True
            elif job.status in {"failed", "cancelled"}:
                await self._finish_with_failure(run, job.error or "任务已取消或失败。", now=now)
                changed = True
            else:
                await self._finish_with_failure(run, job.error or f"任务状态异常：{job.status}", now=now)
                changed = True
        return changed

    def _advance_next(self, now: datetime) -> None:
        if not self.config.enabled:
            self.next_run = None
            return
        self.next_run = next_occurrence(self.config, now, anchor=self.anchor)

    async def tick(self, now: datetime | None = None) -> None:
        now = now or now_utc()
        if now.tzinfo is None:
            now = now.replace(tzinfo=timezone.utc)
        changed = False
        # Auto-retry: a run waiting for backoff becomes queued again.
        for run in self.runs:
            if run.get("status") != "retrying":
                continue
            due = _parse_iso(run.get("next_attempt_at"))
            if due and now >= due:
                run["status"] = "queued"
                run["next_attempt_at"] = None
                run["error"] = None
                run["finished_at"] = None
                changed = True

        # Scheduled occurrence.
        if self.config.enabled and not self.error and self.next_run is not None and now >= self.next_run:
            due = self.next_run
            late_seconds = (now - due).total_seconds()
            catchup_seconds = self.config.catchup_minutes * 60
            skipped_reason = None
            if late_seconds > SCHEDULE_GRACE_SECONDS:
                if self.config.misfire == "skip" or late_seconds > catchup_seconds:
                    skipped_reason = "已错过计划时间，按配置跳过"
            active = self._active_run() or self._manager_active()
            if skipped_reason is None and active:
                if self.config.overlap == "skip":
                    skipped_reason = "上一次任务尚未结束，跳过本轮"
                # overlap=queue keeps the new run queued.
            if skipped_reason:
                run = self._new_run(trigger="schedule", occurrence=due)
                run["status"] = "missed"
                run["summary"] = skipped_reason
                run["error"] = skipped_reason
                run["finished_at"] = _iso(now)
                self.runs.insert(0, run)
            else:
                run = self._new_run(trigger="schedule", occurrence=due)
                if late_seconds > SCHEDULE_GRACE_SECONDS:
                    run["events"].append({
                        "at": _iso(now), "stage": "schedule_delayed",
                        "message": f"任务延迟 {int(late_seconds)} 秒后补跑，计划时间保持不变。",
                    })
                self.runs.insert(0, run)
            self._advance_next(now)
            changed = True

        # Dispatch one queued/retrying run when no WMS job is active.
        if not self._manager_active() and not any(
            run.get("status") == "running" for run in self.runs
        ):
            run = next((r for r in self.runs if r.get("status") == "queued"), None)
            if run is not None:
                try:
                    job = self.manager.create(
                        "inventory_sync",
                        "headless",
                        schedule_run_id=str(run["id"]),
                        schedule_stage="inventory",
                        inventory_wms_url=self.config.wms_url,
                        inventory_url=self.config.inventory_url,
                    )
                except ActiveJobConflictError:
                    job = None
                except Exception as exc:
                    await self._finish_with_failure(run, f"无法创建任务：{exc}", now=now)
                    changed = True
                    job = None
                if job is not None:
                    run["job_id"] = job.id
                    run["status"] = "running"
                    run["started_at"] = _iso(now)
                    run["finished_at"] = None
                    run["timeout_minutes"] = self.config.timeout_minutes
                    self._sync_events(run, job)
                    changed = True

        changed = await self._monitor_running(now, changed) or changed
        self._prune()
        if changed:
            self.save()

    async def loop(self) -> None:
        while not self.stop_event.is_set():
            try:
                await self.tick()
            except Exception as exc:
                self.error = f"库存任务调度已暂停：{exc}"
                logging.getLogger(__name__).exception("inventory scheduler paused")
            try:
                await asyncio.wait_for(self.stop_event.wait(), timeout=2)
            except TimeoutError:
                pass

    def start(self) -> None:
        self.worker = asyncio.create_task(self.loop())

    async def stop(self) -> None:
        self.stop_event.set()
        if self.worker:
            await self.worker

    def configure(self, config: InventoryTaskConfig) -> dict:
        if self.error:
            raise InventorySchedulerError(self.error)
        old = self.config
        self.config = config
        now = now_utc()
        if config.mode == "interval" or (old.mode == "interval" and config.mode != "interval"):
            self.anchor = now
        if config.enabled:
            if not self.next_run or not old.enabled or old.model_dump(exclude={"enabled"}) != config.model_dump(exclude={"enabled"}):
                self.anchor = now if config.mode == "interval" else None
                self.next_run = next_occurrence(config, now, anchor=self.anchor)
        else:
            self.next_run = None
        self.save()
        return self.snapshot()

    def set_enabled(self, enabled: bool) -> dict:
        return self.configure(self.config.model_copy(update={"enabled": enabled}))

    def start_manual(self) -> dict:
        if self.error:
            raise InventorySchedulerError(self.error)
        if self._active_run() or self._manager_active():
            raise InventoryTaskBusy("已有任务正在运行或等待重试，请等待结束后再立即执行。")
        run = self._new_run(trigger="manual", occurrence=now_utc())
        self.runs.insert(0, run)
        self.save()
        return self.snapshot()

    def retry(self, run_id: str) -> dict:
        run = next((r for r in self.runs if r["id"] == run_id), None)
        if run is None:
            raise KeyError(run_id)
        active = self._active_run()
        if (active is not None and active is not run) or self._manager_active():
            raise InventoryTaskBusy("已有任务正在运行，请稍后再重试。")
        if run.get("status") not in {"failed", "cancelled", "missed", "waiting_for_human", "retrying"}:
            raise ValueError("当前记录不可重试")
        was_retrying = run.get("status") == "retrying"
        run["status"] = "queued"
        if not was_retrying:
            run["attempt"] = 1
        run["job_id"] = None
        run["error"] = None
        run["summary"] = None
        run["finished_at"] = None
        run["next_attempt_at"] = None
        self.save()
        return self.snapshot()

    def resume(self, run_id: str) -> dict:
        return self.retry(run_id)

    async def cancel_active(self) -> None:
        run = self._active_run()
        if not run:
            return
        if run.get("job_id"):
            try:
                await self.manager.cancel(str(run["job_id"]))
            except Exception:
                pass
        run["status"] = "cancelled"
        run["finished_at"] = _iso(now_utc())
        run["summary"] = "用户取消"
        self.save()

    def snapshot(self) -> dict:
        runs = []
        for run in self.runs[:HISTORY_LIMIT]:
            item = deepcopy(run)
            if run.get("job_id"):
                job = self.manager.get(str(run["job_id"]))
                if job:
                    item["events"] = [
                        {"at": event.at, "stage": event.stage, "message": event.message}
                        for event in job.events
                    ]
                    if run.get("status") == "running":
                        item["status"] = "running" if job.status == "running" else run.get("status")
            runs.append(item)
        return {
            "config": self.config.model_dump(),
            "rule_text": schedule_rule_text(self.config),
            "next_run": _iso(self.next_run),
            "next_run_text": format_local(self.next_run, self.config.timezone) if self.next_run else "—",
            "anchor": _iso(self.anchor),
            "runs": runs,
            "error": self.error,
            "browser_busy": self._manager_active() or self._active_run() is not None,
            "active_run_id": (self._active_run() or {}).get("id"),
        }
