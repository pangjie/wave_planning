"""Native inventory scheduler tests: recurrence, misfire, retry, persistence."""

from __future__ import annotations

import asyncio
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace
from zoneinfo import ZoneInfo

import pytest

from app.automation.common import AutomationError
from app.automation.wms_inventory_export import InventoryExportResult
from app.services.inventory_schedule import (
    InventoryScheduler,
    InventoryTaskConfig,
    next_occurrence,
    schedule_rule_text,
)
from app.services.job_manager import JobManager


class _ExportPlaceholder:
    async def run(self, *args, **kwargs):  # pragma: no cover - inventory mode only
        raise AssertionError("export automation must not run")


class _FakeInventoryAutomation:
    def __init__(self, *, fail_times: int = 0, delay: float = 0.0):
        self.fail_times = fail_times
        self.delay = delay
        self.calls = 0
        self.kwargs: list[dict] = []

    async def run(self, progress, **kwargs):
        self.calls += 1
        self.kwargs.append(kwargs)
        await progress("inventory_validating", "正在校验库存 Excel")
        if self.delay:
            await asyncio.sleep(self.delay)
        if self.calls <= self.fail_times:
            raise AutomationError("库存导出失败：测试故障")
        await progress("inventory_uploaded", "上传成功")
        return InventoryExportResult(
            message="内库库存文件更新完成：仓库 美东NJ仓(US006) · 版本 15 · 4,321 行",
            warehouse="美东NJ仓(US006)", revision=15, rows=4321,
            sku_count=3203, location_count=2870, total_stock=998877,
            task_filename="ProductInventory_1.xlsx",
            completed_at=datetime.now().astimezone().isoformat(),
        )


def _manager(settings, fake):
    return JobManager(
        export_automation=_ExportPlaceholder(),
        inventory_automation=fake,
        settings=settings,
    )


async def _settle(manager):
    await asyncio.gather(*list(manager.tasks.values()))
    await asyncio.sleep(0)


def _scheduler(settings, manager):
    return InventoryScheduler(manager, manager.wave_records_dir)


def test_recurrence_daily_weekly_monthly_interval_and_dst():
    tz = "America/New_York"
    daily = InventoryTaskConfig(mode="daily", time="08:00", timezone=tz)
    after = datetime(2026, 12, 14, 10, 0, tzinfo=timezone.utc)
    assert next_occurrence(daily, after) == datetime(2026, 12, 14, 13, 0, tzinfo=timezone.utc)
    assert next_occurrence(daily, datetime(2026, 12, 14, 13, 0, tzinfo=timezone.utc)) == datetime(2026, 12, 15, 13, 0, tzinfo=timezone.utc)

    weekly = InventoryTaskConfig(mode="weekly", weekday=3, time="09:30", timezone=tz)
    # 2026-12-14 is Monday; Wednesday 2026-12-16 09:30 EST = 14:30 UTC.
    assert next_occurrence(weekly, after) == datetime(2026, 12, 16, 14, 30, tzinfo=timezone.utc)

    monthly = InventoryTaskConfig(mode="monthly", day=15, time="08:00", timezone=tz)
    assert next_occurrence(monthly, datetime(2026, 12, 1, 10, 0, tzinfo=timezone.utc)) == datetime(2026, 12, 15, 13, 0, tzinfo=timezone.utc)
    # Day 31 skips months without it.
    month31 = InventoryTaskConfig(mode="monthly", day=31, time="08:00", timezone=tz)
    assert next_occurrence(month31, datetime(2027, 2, 1, 10, 0, tzinfo=timezone.utc)) == datetime(2027, 3, 31, 12, 0, tzinfo=timezone.utc)

    interval = InventoryTaskConfig(mode="interval", interval_value=2, interval_unit="hour", timezone=tz)
    anchor = datetime(2026, 12, 14, 10, 0, tzinfo=timezone.utc)
    assert next_occurrence(interval, anchor + timedelta(minutes=10), anchor=anchor) == anchor + timedelta(hours=2)
    assert next_occurrence(interval, anchor + timedelta(hours=2), anchor=anchor) == anchor + timedelta(hours=4)

    # 02:30 does not exist on 2026-03-08 in New York; skip to the next day.
    dst = InventoryTaskConfig(mode="daily", time="02:30", timezone=tz)
    assert next_occurrence(dst, datetime(2026, 3, 8, 5, 0, tzinfo=timezone.utc)) == datetime(2026, 3, 9, 6, 30, tzinfo=timezone.utc)
    assert "每天 08:00" in schedule_rule_text(daily)


@pytest.mark.asyncio
async def test_manual_run_success_and_persistence(isolated_runtime):
    fake = _FakeInventoryAutomation()
    manager = _manager(isolated_runtime, fake)
    scheduler = _scheduler(isolated_runtime, manager)
    scheduler.configure(InventoryTaskConfig(enabled=False, max_attempts=2))
    before_next = scheduler.next_run
    scheduler.start_manual()
    t0 = datetime.now(timezone.utc)
    await scheduler.tick(t0)
    await _settle(manager)
    await scheduler.tick(t0 + timedelta(seconds=2))
    assert scheduler.next_run == before_next
    assert len(scheduler.runs) == 1
    run = scheduler.runs[0]
    assert run["status"] == "succeeded"
    assert run["trigger"] == "manual"
    assert run["attempt"] == 1
    assert run["result"]["warehouse"] == "美东NJ仓(US006)"
    assert run["result"]["revision"] == 15
    assert "内库库存文件更新完成" in run["summary"]
    assert fake.kwargs[0]["headless"] is True
    assert fake.kwargs[0]["wms_url"].startswith("https://wms.xlwms.com/")

    restored = _scheduler(isolated_runtime, manager)
    assert restored.config.max_attempts == 2
    assert len(restored.runs) == 1
    assert restored.runs[0]["status"] == "succeeded"


@pytest.mark.asyncio
async def test_scheduled_catchup_and_missed_skip(isolated_runtime):
    fake = _FakeInventoryAutomation()
    manager = _manager(isolated_runtime, fake)
    scheduler = _scheduler(isolated_runtime, manager)
    scheduler.configure(InventoryTaskConfig(enabled=True, mode="daily", time="08:00", misfire="run_once", catchup_minutes=360))
    now = datetime.now(timezone.utc)
    scheduler.next_run = now - timedelta(minutes=30)
    scheduler.save()
    await scheduler.tick(now)
    run = scheduler.runs[0]
    assert run["trigger"] == "schedule"
    assert run["status"] in {"queued", "running"}
    await _settle(manager)
    await scheduler.tick(now + timedelta(seconds=2))
    assert scheduler.runs[0]["status"] == "succeeded"
    assert fake.calls == 1

    # Beyond the catch-up window: record a missed run, do not export.
    scheduler.config.misfire = "run_once"
    scheduler.next_run = now - timedelta(hours=8)
    scheduler.save()
    await scheduler.tick(now)
    assert scheduler.runs[0]["status"] == "missed"
    assert fake.calls == 1

    # misfire=skip skips even within grace after the configured grace period.
    scheduler.config.misfire = "skip"
    scheduler.next_run = now - timedelta(minutes=10)
    scheduler.save()
    await scheduler.tick(now)
    assert scheduler.runs[0]["status"] == "missed"


@pytest.mark.asyncio
async def test_auto_retry_then_success(isolated_runtime):
    fake = _FakeInventoryAutomation(fail_times=1)
    manager = _manager(isolated_runtime, fake)
    scheduler = _scheduler(isolated_runtime, manager)
    scheduler.configure(InventoryTaskConfig(enabled=False, max_attempts=2, timeout_minutes=5))
    scheduler.start_manual()
    t0 = datetime.now(timezone.utc)
    await scheduler.tick(t0)
    await _settle(manager)
    await scheduler.tick(t0 + timedelta(seconds=2))
    run = scheduler.runs[0]
    assert run["status"] == "retrying"
    assert run["attempt"] == 2
    assert run["next_attempt_at"] is not None
    due = datetime.fromisoformat(run["next_attempt_at"])
    await scheduler.tick(due + timedelta(seconds=1))
    await _settle(manager)
    await scheduler.tick(due + timedelta(seconds=2))
    assert scheduler.runs[0]["status"] == "succeeded"
    assert fake.calls == 2


@pytest.mark.asyncio
async def test_overlap_skip_and_waiting_human(isolated_runtime):
    fake = _FakeInventoryAutomation(fail_times=1)
    manager = _manager(isolated_runtime, fake)
    scheduler = _scheduler(isolated_runtime, manager)
    scheduler.configure(InventoryTaskConfig(enabled=True, overlap="skip", max_attempts=1))
    now = datetime.now(timezone.utc)
    scheduler.next_run = now - timedelta(seconds=10)
    scheduler.save()
    await scheduler.tick(now)
    await _settle(manager)
    await scheduler.tick(now + timedelta(seconds=2))
    assert scheduler.runs[0]["status"] == "failed"

    # Login failure enters waiting_for_human and is not auto-retried.
    class _AuthFail(_FakeInventoryAutomation):
        async def run(self, progress, **kwargs):
            await progress("inventory_navigating", "打开库存页")
            raise AutomationError("WMS 未登录或库存页面未就绪。请在本机重新登录 WMS 后重试。")

    class _AuthThenOk(_FakeInventoryAutomation):
        async def run(self, progress, **kwargs):
            self.calls += 1
            if self.calls == 1:
                await progress("inventory_navigating", "打开库存页")
                raise AutomationError("WMS 未登录或库存页面未就绪。请在本机重新登录 WMS 后重试。")
            return await super().run(progress, **kwargs)

    manager2 = _manager(isolated_runtime, _AuthThenOk())
    scheduler2 = _scheduler(isolated_runtime, manager2)
    scheduler2.configure(InventoryTaskConfig(enabled=False, max_attempts=3))
    scheduler2.start_manual()
    await scheduler2.tick(datetime.now(timezone.utc))
    await _settle(manager2)
    await scheduler2.tick(datetime.now(timezone.utc) + timedelta(seconds=1))
    run = scheduler2.runs[0]
    assert run["status"] == "waiting_for_human"
    assert run["error"].startswith("WMS 未登录")
    # Resume after human login: active run itself must not block the resume.
    scheduler2.resume(run["id"])
    await scheduler2.tick(datetime.now(timezone.utc) + timedelta(seconds=2))
    await _settle(manager2)
    await scheduler2.tick(datetime.now(timezone.utc) + timedelta(seconds=3))
    assert scheduler2.runs[0]["status"] == "succeeded"


@pytest.mark.asyncio
async def test_overlap_skip_records_missed_while_running(isolated_runtime):
    fake = _FakeInventoryAutomation(delay=0.2)
    manager = _manager(isolated_runtime, fake)
    scheduler = _scheduler(isolated_runtime, manager)
    scheduler.configure(InventoryTaskConfig(enabled=True, overlap="skip", max_attempts=1))
    now = datetime.now(timezone.utc)
    scheduler.next_run = now - timedelta(seconds=10)
    scheduler.save()
    await scheduler.tick(now)
    assert scheduler.runs[0]["status"] == "running"
    # Another occurrence due while the first run is still active is skipped.
    scheduler.next_run = now - timedelta(seconds=5)
    scheduler.save()
    await scheduler.tick(now)
    assert any(run["status"] == "missed" and "尚未结束" in (run.get("summary") or "") for run in scheduler.runs)
    await _settle(manager)
    await scheduler.tick(now + timedelta(seconds=2))
    assert scheduler.runs[-1]["status"] == "succeeded"
