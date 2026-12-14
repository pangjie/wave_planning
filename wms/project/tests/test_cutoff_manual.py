"""Manual cutoff execution and bounded failed-stage auto retry."""

from __future__ import annotations

import asyncio
import json
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace

import pytest
from openpyxl import Workbook

from app.automation.wms_export import ExportResult
from app.services.cutoff_schedule import CutoffConfig, CutoffScheduler
from app.services.job_manager import JobManager

HEAD = ["Outbound Order No/出库单号", "Shipping Carrier/物流承运商", "Type of order variety/订单品种类型",
        "Package 1\nTracking No./物流跟踪号", "SKU 1\nSKU", "Total Qty of SKU/总数量", "Client/客户"]


def _row(order: str, sku: str = "SKU1"):
    return [order, "USPS", "单品单件", "001234567890123456789012", sku, 1, "客户(CODE)"]


def _workbook(path, rows):
    wb = Workbook()
    sheet = wb.active
    sheet.title = "出库单"
    sheet.append(HEAD)
    for row in rows:
        sheet.append(row)
    wb.save(path)
    wb.close()
    return path


async def _finish(manager):
    await asyncio.gather(*list(manager.tasks.values()))
    await asyncio.sleep(0)


async def _export(progress, **kwargs):
    await progress("created_range_verified", "range verified")
    await progress("export_checkpoint", json.dumps({"submitted": True, "task_key": "one"}))
    path = _workbook(_EXPORT_DIR / "export.xlsx", [_row("A")])
    return ExportResult(
        mode="export", template="渠道拆分", current_url="", message="ok", completed_at="",
        downloaded_file=str(path), task_filename="export.xlsx",
    )


_EXPORT_DIR = None


@pytest.mark.asyncio
async def test_manual_run_completes_without_changing_next_cutoff(isolated_runtime):
    global _EXPORT_DIR
    _EXPORT_DIR = isolated_runtime.downloads_dir
    manager = JobManager(SimpleNamespace(run=_export), settings=isolated_runtime)
    scheduler = CutoffScheduler(manager, isolated_runtime.downloads_dir)
    scheduler.config = CutoffConfig(enabled=True, cutoff_time="12:00", advance_minutes=30, max_attempts=2)
    scheduler.next_cutoff = (datetime.now(timezone.utc) + timedelta(days=1)).isoformat()
    original_next = scheduler.next_cutoff
    scheduler.start_manual()
    now = datetime.fromisoformat(scheduler.runs[-1]["cutoff"])
    assert scheduler.runs[-1]["trigger"] == "manual"
    assert scheduler.next_cutoff == original_next
    for _ in range(6):
        await scheduler.tick(now)
        await _finish(manager)
        await scheduler.tick(now + timedelta(seconds=1))
        await _finish(manager)
        if scheduler.runs[-1]["status"] == "succeeded":
            break
    run = scheduler.runs[-1]
    assert run["status"] == "succeeded"
    assert run["trigger"] == "manual"
    assert scheduler.next_cutoff == original_next
    assert run["files"]["base"] and run["files"]["delta"]
    assert run["counts"]["total"] >= 1


@pytest.mark.asyncio
async def test_failed_stage_auto_retries_at_five_minutes(isolated_runtime):
    calls = []

    async def flaky_export(progress, **kwargs):
        calls.append(kwargs)
        await progress("created_range_verified", "range verified")
        await progress("export_checkpoint", json.dumps({"submitted": True, "task_key": "one"}))
        if len(calls) == 1:
            raise ValueError("failed before submit")
        path = _workbook(isolated_runtime.downloads_dir / "retry-export.xlsx", [_row("A")])
        return ExportResult(
            mode="export", template="渠道拆分", current_url="", message="ok", completed_at="",
            downloaded_file=str(path), task_filename="retry-export.xlsx",
        )

    manager = JobManager(SimpleNamespace(run=flaky_export), settings=isolated_runtime)
    scheduler = CutoffScheduler(manager, isolated_runtime.downloads_dir)
    scheduler.config = CutoffConfig(enabled=True, cutoff_time="07:00", advance_minutes=30, max_attempts=2)
    scheduler.next_cutoff = (datetime.now(timezone.utc) + timedelta(hours=1)).isoformat()
    scheduler.start_manual()
    t0 = datetime.fromisoformat(scheduler.runs[-1]["cutoff"])
    await scheduler.tick(t0)
    await _finish(manager)
    await scheduler.tick(t0 + timedelta(seconds=1))
    run = scheduler.runs[-1]
    assert run["status"] == "failed"
    assert run.get("next_retry_at") == (t0 + timedelta(seconds=1) + timedelta(minutes=5)).isoformat()
    assert run["attempt"] == 1
    # After the 5-minute backoff the failed stage is retried automatically.
    retry_at = datetime.fromisoformat(run["next_retry_at"])
    await scheduler.tick(retry_at)
    await _finish(manager)
    for _ in range(6):
        await scheduler.tick(retry_at + timedelta(seconds=2))
        await _finish(manager)
        if scheduler.runs[-1]["status"] == "succeeded":
            break
    run = scheduler.runs[-1]
    assert run["status"] == "succeeded"
    assert run["attempt"] == 2
    assert len(calls) == 3  # failed base (attempt 1), then base + delta (attempt 2)


@pytest.mark.asyncio
async def test_uncertain_submit_never_schedules_auto_retry(isolated_runtime):
    async def uncertain(progress, **kwargs):
        await progress("export_checkpoint", json.dumps({"submitted": True}))
        raise ValueError("disconnected")

    manager = JobManager(SimpleNamespace(run=uncertain), settings=isolated_runtime)
    scheduler = CutoffScheduler(manager, isolated_runtime.downloads_dir)
    scheduler.config = CutoffConfig(enabled=True, cutoff_time="07:00", advance_minutes=30, max_attempts=2)
    scheduler.next_cutoff = (datetime.now(timezone.utc) + timedelta(hours=1)).isoformat()
    scheduler.start_manual()
    t0 = datetime.fromisoformat(scheduler.runs[-1]["cutoff"])
    await scheduler.tick(t0)
    await _finish(manager)
    await scheduler.tick(t0 + timedelta(seconds=1))
    run = scheduler.runs[-1]
    assert run["status"] == "failed"
    assert "next_retry_at" not in run
    with pytest.raises(ValueError, match="身份未确认"):
        scheduler.retry(run["id"])
