"""Safe file cleanup for WMS downloads and generated outputs.

Only regular files under the two configured roots are eligible.  All deletions
are permanent, older than the cutoff, and refused while a production job owns
the browser/task manager.
"""
from __future__ import annotations

import asyncio
import json
import os
from datetime import datetime, timedelta
from pathlib import Path
from typing import Iterable
from uuid import uuid4

from pydantic import BaseModel
from app.services.wave_records import prune_records, read_records


CUTOFF_HOURS = 24
CATEGORY_DEFS = [
    ("wms_downloads", "WMS 订单下载", "downloads"),
    ("summary_pdfs", "单波汇总 / 打印节点", "outputs"),
    ("merged_pdfs", "合并 PDF", "outputs"),
    ("custom_pick_pdfs", "自定义拣货单", "outputs"),
    ("label_pdfs", "面单 PDF", "outputs"),
    ("planning_xlsx", "波次规划 Excel", "outputs"),
    ("other_outputs", "其他输出文件", "outputs"),
    ("system_data", "任务记录 / 日志 / 清单 JSON", "data / logs"),
]


class CleanupBusyError(RuntimeError):
    pass


class CleanupConfig(BaseModel):
    enabled: bool = False


def _category_for(output_root: Path, path: Path) -> str:
    name = path.name
    if name.startswith("W") and name.endswith(".pdf"):
        return "summary_pdfs"
    if name.startswith("打印节点-"):
        return "summary_pdfs"
    if name.startswith("Paper合并"):
        return "merged_pdfs"
    if name.startswith("自定义拣货单-"):
        return "custom_pick_pdfs"
    if name.startswith("面单-") or name.startswith("面单插页-"):
        return "label_pdfs"
    if name.startswith("波次规划") and name.endswith(".xlsx"):
        return "planning_xlsx"
    return "other_outputs"


def _is_temporary(name: str) -> bool:
    return (
        name.startswith(".")
        or name.endswith(".tmp")
        or name.endswith(".part")
        or name.endswith(".crdownload")
        or name.endswith(".lock")
    )


class FileCleanupService:
    def __init__(
        self, manager, downloads_dir: Path, outputs_dir: Path,
        data_dir: Path | None = None, logs_dir: Path | None = None,
    ) -> None:
        self.manager = manager
        self.downloads_dir = downloads_dir.resolve()
        self.outputs_dir = outputs_dir.resolve()
        self.data_dir = (data_dir or outputs_dir.parent / "data").resolve()
        self.logs_dir = (logs_dir or outputs_dir.parent / "logs").resolve()
        self.cutoff_hours = CUTOFF_HOURS

    def has_active_work(self) -> bool:
        if any(
            job.status in {"queued", "running"}
            for job in self.manager.jobs.values()
        ):
            return True
        return any(not task.done() for task in self.manager.tasks.values())

    def _iter_files(self, root: Path) -> Iterable[Path]:
        if not root.is_dir():
            return
        for path in root.rglob("*"):
            try:
                if path.is_symlink() or not path.is_file():
                    continue
            except OSError:
                continue
            if _is_temporary(path.name):
                continue
            yield path

    def _protected_system_files(self) -> set[Path]:
        """Files still referenced by a retained job must not be auto-deleted.

        Failed/partial jobs are intentionally retained across days so they can be
        retried.  Their plan snapshot and custom-pick manifest are required by
        retry/follow-print; deleting them in the daily cleanup makes those
        features permanently blocked.
        """
        protected: set[Path] = set()
        plans_dir = (self.data_dir / "plans").resolve()
        custom_dir = (self.data_dir / "custom-picks").resolve()
        for job in self.manager.jobs.values():
            job_id = getattr(job, "id", None)
            if job_id:
                protected.add(plans_dir / f"{job_id}.json")
            for field in ("custom_pick_file", "custom_follow_pick_file"):
                name = getattr(job, field, None)
                if name:
                    protected.add(custom_dir / str(name))
        return protected

    def _scan(self, selected: set[str] | None = None) -> dict:
        # Use a numeric timestamp so the cutoff is independent of locale/timezone.
        now_ts = datetime.now().timestamp()
        selected = selected or {key for key, _label, _root in CATEGORY_DEFS}
        categories = {
            key: {
                "id": key, "name": label, "root": root_name,
                "total_count": 0, "total_bytes": 0,
                "eligible_count": 0, "eligible_bytes": 0,
                "skipped_count": 0, "skipped_bytes": 0,
                "latest_mtime": None, "oldest_mtime": None,
                "record_total": 0, "record_eligible": 0,
            }
            for key, label, root_name in CATEGORY_DEFS
        }
        eligible: list[tuple[str, Path, int]] = []
        for root, root_name in ((self.downloads_dir, "downloads"), (self.outputs_dir, "outputs")):
            for path in self._iter_files(root):
                try:
                    stat = path.stat()
                except OSError:
                    continue
                category_id = "wms_downloads" if root == self.downloads_dir else _category_for(self.outputs_dir, path)
                item = categories[category_id]
                age = now_ts - stat.st_mtime
                is_eligible = age >= self.cutoff_hours * 3600 and category_id in selected
                item["total_count"] += 1
                item["total_bytes"] += stat.st_size
                if is_eligible:
                    item["eligible_count"] += 1
                    item["eligible_bytes"] += stat.st_size
                    eligible.append((category_id, path, stat.st_size))
                else:
                    item["skipped_count"] += 1
                    item["skipped_bytes"] += stat.st_size
                stamp = datetime.fromtimestamp(stat.st_mtime).astimezone().isoformat()
                if item["latest_mtime"] is None or stamp > item["latest_mtime"]:
                    item["latest_mtime"] = stamp
                if item["oldest_mtime"] is None or stamp < item["oldest_mtime"]:
                    item["oldest_mtime"] = stamp
        system = categories["system_data"]
        cutoff_dt = datetime.fromtimestamp(now_ts - self.cutoff_hours * 3600).astimezone()
        system_files = []
        for directory in (self.data_dir / "plans", self.data_dir / "custom-picks", self.logs_dir):
            system_files.extend(self._iter_files(directory))
        protected = self._protected_system_files()
        for path in system_files:
            try:
                stat = path.stat()
            except OSError:
                continue
            age = now_ts - stat.st_mtime
            is_eligible = (
                age >= self.cutoff_hours * 3600
                and "system_data" in selected
                and path.resolve() not in protected
            )
            system["total_count"] += 1
            system["total_bytes"] += stat.st_size
            if is_eligible:
                system["eligible_count"] += 1
                system["eligible_bytes"] += stat.st_size
                eligible.append(("system_data", path, stat.st_size))
            else:
                system["skipped_count"] += 1
                system["skipped_bytes"] += stat.st_size
            stamp = datetime.fromtimestamp(stat.st_mtime).astimezone().isoformat()
            if system["latest_mtime"] is None or stamp > system["latest_mtime"]:
                system["latest_mtime"] = stamp
            if system["oldest_mtime"] is None or stamp < system["oldest_mtime"]:
                system["oldest_mtime"] = stamp

        # Structured records can't be removed by unlinking the containing JSON;
        # count and later prune only entries older than the same cutoff.
        record_total = 0
        record_eligible = 0
        for job in self.manager.jobs.values():
            record_total += 1
            try:
                updated = datetime.fromisoformat(job.updated_at)
            except (TypeError, ValueError):
                continue
            if updated < cutoff_dt:
                record_eligible += 1
        wave_records: list[dict] = []
        try:
            wave_records = read_records(self.data_dir)
        except (OSError, ValueError):
            wave_records = []
        for record in wave_records:
            record_total += 1
            try:
                at = datetime.fromisoformat(str(record.get("at") or ""))
            except (TypeError, ValueError):
                continue
            if at < cutoff_dt:
                record_eligible += 1
        system["record_total"] = record_total
        system["record_eligible"] = record_eligible
        system["total_count"] += record_total
        if record_eligible:
            system["eligible_count"] += record_eligible
            system["skipped_count"] += record_total - record_eligible
        else:
            system["skipped_count"] += record_total
        if system["record_total"]:
            # The category has records even if there are no removable side files.
            # Keep these as sentinel counts for UI clarity.
            pass

        total_eligible = sum(c["eligible_count"] for c in categories.values())
        total_bytes = sum(c["eligible_bytes"] for c in categories.values())
        total_skipped = sum(c["skipped_count"] for c in categories.values())
        return {
            "cutoff_hours": self.cutoff_hours,
            "categories": [categories[key] for key, _label, _root in CATEGORY_DEFS],
            "totals": {
                "eligible_count": total_eligible,
                "eligible_bytes": total_bytes,
                "skipped_count": total_skipped,
            },
            "scanned_at": datetime.now().astimezone().isoformat(),
            "eligible": eligible,
        }

    def preview(self, selected: set[str] | None = None) -> dict:
        result = self._scan(selected)
        result.pop("eligible", None)
        result["busy"] = self.has_active_work()
        return result

    async def execute(self, categories: set[str] | None = None) -> dict:
        selected = categories or {key for key, _label, _root in CATEGORY_DEFS}
        if not selected.issubset({key for key, _label, _root in CATEGORY_DEFS}):
            raise ValueError("清理分类无效")
        if self.has_active_work():
            raise CleanupBusyError("有任务正在排队或执行，已禁止清理。")
        # The same lock blocks new production jobs while files are being removed.
        async with self.manager._run_lock:
            if self.has_active_work():
                raise CleanupBusyError("有任务正在排队或执行，已禁止清理。")
            return await asyncio.to_thread(self._delete_sync, selected)

    def _delete_sync(self, selected: set[str]) -> dict:
        scan = self._scan(selected)
        errors: list[dict[str, str]] = []
        deleted_count = 0
        deleted_bytes = 0
        for category_id, path, size in scan["eligible"]:
            try:
                resolved = path.resolve()
                is_download = resolved == self.downloads_dir or self.downloads_dir in resolved.parents
                is_output = resolved == self.outputs_dir or self.outputs_dir in resolved.parents
                is_system_file = category_id == "system_data" and (
                    self.data_dir in resolved.parents or self.logs_dir in resolved.parents
                )
                if not (is_download or is_output or is_system_file) or path.is_symlink() or not path.is_file():
                    raise OSError("路径不在允许的清理目录内")
                if category_id == "system_data" and path.suffix == ".log":
                    # launchd keeps the active stdout/stderr file open. Truncation
                    # frees the space without breaking the running process.
                    with path.open("wb"):
                        pass
                else:
                    path.unlink()
                deleted_count += 1
                deleted_bytes += size
            except OSError as exc:
                errors.append({"path": str(path), "error": str(exc)})
        if "system_data" in selected:
            cutoff_dt = datetime.now().astimezone() - timedelta(hours=self.cutoff_hours)
            try:
                removed_jobs = self.manager.prune_old_history(cutoff_dt)
                if removed_jobs:
                    deleted_count += removed_jobs
            except Exception as exc:
                errors.append({"path": str(self.data_dir / "jobs.json"), "error": f"任务记录清理失败：{exc}"})
            try:
                removed_records = prune_records(self.data_dir, cutoff_dt)
                if removed_records:
                    deleted_count += removed_records
            except Exception as exc:
                errors.append({"path": str(self.data_dir / "wave-records.json"), "error": f"波次记录清理失败：{exc}"})
        preview = self.preview(selected)
        preview.pop("busy", None)
        return {
            "deleted_count": deleted_count,
            "deleted_bytes": deleted_bytes,
            "errors": errors,
            "categories": preview["categories"],
            "totals": preview["totals"],
            "completed_at": datetime.now().astimezone().isoformat(),
        }


class CleanupScheduler:
    """Daily 00:00 local-time cleanup, persisted next to other runtime state."""

    def __init__(self, manager, service: FileCleanupService, data_dir: Path) -> None:
        self.manager = manager
        self.service = service
        self.path = data_dir / "cleanup-schedule.json"
        self.config = CleanupConfig()
        self.next_run: str | None = None
        self.last_run: dict | None = None
        self.error: str | None = None
        self.stop_event = asyncio.Event()
        self.wake_event = asyncio.Event()
        self.worker: asyncio.Task | None = None
        if self.path.exists():
            try:
                data = json.loads(self.path.read_text("utf-8"))
                self.config = CleanupConfig.model_validate(data.get("config", {}))
                self.next_run = data.get("next_run")
                self.last_run = data.get("last_run")
                if self.next_run:
                    datetime.fromisoformat(self.next_run)
            except (OSError, ValueError, KeyError, TypeError) as exc:
                self.error = f"文件清理配置读取失败，自动清理已停用，原文件保留：{exc}"
                self.config.enabled = False
        if self.config.enabled and not self.next_run:
            self.next_run = self._next_midnight()

    @staticmethod
    def _next_midnight(now: datetime | None = None) -> str:
        local = (now or datetime.now().astimezone()).astimezone()
        next_day = local.date() + timedelta(days=1)
        return datetime.combine(next_day, datetime.min.time()).astimezone().isoformat()

    def snapshot(self) -> dict:
        return {
            "config": self.config.model_dump(),
            "next_run": self.next_run,
            "last_run": self.last_run,
            "error": self.error,
            "busy": self.service.has_active_work(),
        }

    def configure(self, enabled: bool):
        old = (self.config.enabled, self.next_run)
        self.config.enabled = bool(enabled)
        self.next_run = self._next_midnight() if enabled else None
        try:
            self._save()
        except OSError:
            self.config.enabled, self.next_run = old
            raise
        self.wake_event.set()
        return self.snapshot()

    def _save(self) -> None:
        self.path.parent.mkdir(parents=True, exist_ok=True)
        tmp = self.path.with_name(f".cleanup-{uuid4().hex}.tmp")
        try:
            with tmp.open("w", encoding="utf-8") as stream:
                json.dump({
                    "config": self.config.model_dump(),
                    "next_run": self.next_run,
                    "last_run": self.last_run,
                }, stream, ensure_ascii=False)
                stream.flush()
                os.fsync(stream.fileno())
            os.replace(tmp, self.path)
        finally:
            tmp.unlink(missing_ok=True)

    async def run_auto(self) -> None:
        result: dict
        try:
            result = await self.service.execute(None)
            trigger = "auto"
            result["trigger"] = trigger
        except CleanupBusyError as exc:
            result = {
                "trigger": "auto", "deleted_count": 0, "deleted_bytes": 0,
                "errors": [], "skipped": True, "error": str(exc),
                "completed_at": datetime.now().astimezone().isoformat(),
            }
        except Exception as exc:
            result = {
                "trigger": "auto", "deleted_count": 0, "deleted_bytes": 0,
                "errors": [{"path": "", "error": str(exc)}], "skipped": False,
                "error": str(exc), "completed_at": datetime.now().astimezone().isoformat(),
            }
        self.last_run = result
        self.next_run = self._next_midnight()
        self._save()

    def record_manual(self, result: dict) -> None:
        self.last_run = {**result, "trigger": "manual"}
        try:
            self._save()
        except OSError:
            self.error = "文件清理结果保存失败"

    async def _loop(self) -> None:
        while not self.stop_event.is_set():
            self.wake_event.clear()
            if not self.config.enabled or not self.next_run:
                try:
                    await asyncio.wait_for(self.wake_event.wait(), timeout=3600)
                except TimeoutError:
                    pass
                continue
            try:
                due = datetime.fromisoformat(self.next_run)
            except ValueError:
                self.next_run = self._next_midnight()
                continue
            delay = max(0.0, (due - datetime.now().astimezone()).total_seconds())
            try:
                await asyncio.wait_for(self.stop_event.wait(), timeout=delay)
                break
            except TimeoutError:
                pass
            if self.wake_event.is_set():
                continue
            if not self.config.enabled:
                continue
            await self.run_auto()

    def start(self) -> None:
        if self.worker is None or self.worker.done():
            self.worker = asyncio.create_task(self._loop())

    async def stop(self) -> None:
        self.stop_event.set()
        self.wake_event.set()
        if self.worker and not self.worker.done():
            self.worker.cancel()
            try:
                await self.worker
            except asyncio.CancelledError:
                pass
