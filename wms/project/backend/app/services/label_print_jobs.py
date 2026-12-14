"""Tracks CUPS label print jobs and releases printed PDFs from memory."""
from __future__ import annotations

import asyncio
from dataclasses import asdict, dataclass
from datetime import datetime
import time
from uuid import uuid4

from app.services.cups_printing import CupsError, CupsPrinting
from app.services.label_memory import LabelMemoryStore


class LabelPrintConflict(RuntimeError):
    pass


# CUPS can keep a job in an indeterminate state forever after its history is
# purged, or when ipptool/lpstat temporarily fail.  Without local bounds the
# printer would stay "busy" for the lifetime of the service.
ACTIVE_JOB_TIMEOUT_SECONDS = 30 * 60
UNKNOWN_STATE_GRACE_SECONDS = 120
UNKNOWN_STATE_MAX_FAILURES = 8
HISTORY_LIMIT = 200


@dataclass(slots=True)
class LabelPrintJob:
    id: str
    label_job_id: str
    wave_no: str
    printer: str
    cups_job: str
    status: str
    error: str | None
    created_at: str
    completed_at: str | None = None
    updated_at: str | None = None
    simple: bool = False


class LabelPrintJobs:
    def __init__(self, store: LabelMemoryStore, cups: CupsPrinting) -> None:
        self.store = store
        self.cups = cups
        self.jobs: dict[str, LabelPrintJob] = {}
        self._lock = asyncio.Lock()
        self._job_locks: dict[str, asyncio.Lock] = {}
        self._unknown_failures: dict[str, int] = {}
        self._unknown_since: dict[str, float] = {}
        self.automation = None  # set after WmsWaveLabelAutomation is constructed

    def _active(self) -> list[LabelPrintJob]:
        return [job for job in self.jobs.values() if job.status in {"printing", "queued"}]

    def _job_lock(self, job_id: str) -> asyncio.Lock:
        return self._job_locks.setdefault(job_id, asyncio.Lock())

    def _mark_failed(self, job: LabelPrintJob, message: str) -> None:
        job.status = "failed"
        job.error = message
        job.completed_at = datetime.now().astimezone().isoformat()
        job.updated_at = job.completed_at
        self._unknown_failures.pop(job.id, None)
        self._unknown_since.pop(job.id, None)

    def _age_seconds(self, job: LabelPrintJob) -> float:
        try:
            created = datetime.fromisoformat(job.created_at)
            return max(0.0, (datetime.now().astimezone() - created).total_seconds())
        except (TypeError, ValueError):
            return 0.0

    def _prune_history(self) -> None:
        finished = [
            job for job in self.jobs.values()
            if job.status in {"completed", "failed"}
        ]
        if len(finished) <= HISTORY_LIMIT:
            return
        finished.sort(key=lambda job: job.created_at)
        for job in finished[:len(finished) - HISTORY_LIMIT]:
            self.jobs.pop(job.id, None)
            self._job_locks.pop(job.id, None)
            self._unknown_failures.pop(job.id, None)
            self._unknown_since.pop(job.id, None)

    async def _expire_if_needed(self, job: LabelPrintJob) -> bool:
        if job.status not in {"printing", "queued"}:
            return True
        if self._age_seconds(job) <= ACTIVE_JOB_TIMEOUT_SECONDS:
            return False
        try:
            await self.cups.cancel(job.cups_job)
        except Exception:
            pass
        self._mark_failed(job, "打印任务超时，已请求取消；请检查打印机队列。")
        self._prune_history()
        return True

    async def submit(
        self, *, label_job_id: str, wave_no: str, printer: str,
        simple: bool = False,
    ) -> LabelPrintJob:
        if self.automation is None:
            raise LabelPrintConflict("面单打印服务尚未初始化。")
        async with self._lock:
            if any(job.wave_no == wave_no for job in self._active()):
                raise LabelPrintConflict(f"波次 {wave_no} 已有打印任务。")
            if any(job.printer == printer for job in self._active()):
                raise LabelPrintConflict(f"打印机 {printer} 正在打印其他波次。")
            try:
                item = self.store.acquire(wave_no)
            except Exception as exc:
                raise LabelPrintConflict(str(exc)) from exc
            try:
                if item.job_id != label_job_id:
                    raise LabelPrintConflict("该波次已由新的准备批次接管。")
                if item.printed:
                    raise LabelPrintConflict("该波次已经打印完成。")
                pdf = await self.automation.render_memory(item, simple=simple)
                title = f"Wave {wave_no}" + (" (simple)" if simple else "")
                cups_job = await self.cups.submit(printer, pdf, title=title)
            except CupsError as exc:
                raise LabelPrintConflict(f"提交 CUPS 失败：{exc}") from exc
            finally:
                self.store.release(item)
            job = LabelPrintJob(
                id=uuid4().hex, label_job_id=label_job_id, wave_no=wave_no,
                printer=printer, cups_job=cups_job, status="printing", error=None,
                created_at=datetime.now().astimezone().isoformat(), simple=simple,
            )
            job.updated_at = job.created_at
            self.jobs[job.id] = job
            self._prune_history()
            return job

    async def cancel(self, job_id: str) -> LabelPrintJob:
        async with self._job_lock(job_id):
            job = self.jobs.get(job_id)
            if not job:
                raise KeyError(job_id)
            if job.status in {"completed", "failed"}:
                return job
            await self.cups.cancel(job.cups_job)
            self._mark_failed(job, "用户强制停止")
            self._prune_history()
            return job

    async def refresh(self, job_id: str) -> LabelPrintJob:
        async with self._job_lock(job_id):
            job = self.jobs.get(job_id)
            if not job:
                raise KeyError(job_id)
            if job.status in {"completed", "failed"}:
                return job
            if await self._expire_if_needed(job):
                return job
            try:
                state = await self.cups.job_state(job.printer, job.cups_job)
            except CupsError as exc:
                job.error = str(exc)
                job.updated_at = datetime.now().astimezone().isoformat()
                failures = self._unknown_failures.get(job.id, 0) + 1
                self._unknown_failures[job.id] = failures
                self._unknown_since.setdefault(job.id, time.monotonic())
                if (failures >= UNKNOWN_STATE_MAX_FAILURES and
                        time.monotonic() - self._unknown_since[job.id] >= UNKNOWN_STATE_GRACE_SECONDS):
                    self._mark_failed(
                        job,
                        f"无法确认 CUPS 状态：{exc}；已释放打印机，请检查打印队列。",
                    )
                    self._prune_history()
                return job
            normalized = state.state.lower()
            if normalized == "completed":
                job.status = "completed"
                job.completed_at = state.completed_at or datetime.now().astimezone().isoformat()
                job.updated_at = job.completed_at
                job.error = None
                self.store.mark_printed(job.wave_no)
                self.store.release_old_printed(keep=1)
                self._unknown_failures.pop(job.id, None)
                self._unknown_since.pop(job.id, None)
                self._prune_history()
            elif normalized in {"canceled", "aborted"}:
                self._mark_failed(job, state.reasons or f"CUPS 状态：{normalized}")
                self._prune_history()
            elif normalized in {"pending", "processing"}:
                job.status = "printing"
                job.updated_at = datetime.now().astimezone().isoformat()
                self._unknown_failures.pop(job.id, None)
                self._unknown_since.pop(job.id, None)
            else:
                # Unknown is indeterminate, not a successful completion.  Keep
                # the job active for a bounded grace period, then fail it so the
                # printer can be used again.
                job.error = state.reasons or f"CUPS 状态：{normalized or 'unknown'}"
                job.updated_at = datetime.now().astimezone().isoformat()
                failures = self._unknown_failures.get(job.id, 0) + 1
                self._unknown_failures[job.id] = failures
                self._unknown_since.setdefault(job.id, time.monotonic())
                if (failures >= UNKNOWN_STATE_MAX_FAILURES and
                        time.monotonic() - self._unknown_since[job.id] >= UNKNOWN_STATE_GRACE_SECONDS):
                    self._mark_failed(job, f"无法确认 CUPS 打印状态：{job.error}；请检查打印队列。")
                    self._prune_history()
            return job

    def list(self) -> list[dict]:
        ordered = sorted(self.jobs.values(), key=lambda job: job.created_at, reverse=True)
        return [asdict(job) for job in ordered]

    def active_printer_waves(self) -> list[dict]:
        return [
            {"printer": job.printer, "wave_no": job.wave_no, "status": job.status, "job_id": job.id}
            for job in self._active()
        ]
