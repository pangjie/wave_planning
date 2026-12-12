import asyncio
import json
import os
import time
from datetime import datetime, timedelta

import pytest

from app.services.file_cleanup import (
    CleanupBusyError,
    CleanupScheduler,
    FileCleanupService,
)


class DummyManager:
    def __init__(self):
        self.jobs = {}
        self.tasks = {}
        self._run_lock = asyncio.Lock()


def make_tree(tmp_path):
    downloads = tmp_path / "downloads"
    outputs = tmp_path / "outputs"
    downloads.mkdir()
    outputs.mkdir()
    old = time.time() - 48 * 3600
    recent = time.time() - 60
    files = {
        "downloads": downloads / "ParcelOutbound_old.xlsx",
        "summary": outputs / "W001.pdf",
        "merged": outputs / "Paper合并_2026-01-01-x.pdf",
        "custom": outputs / "自定义拣货单-W001-x.pdf",
        "label": outputs / "面单-W001-x.pdf",
        "planning": outputs / "波次规划20260101-x.xlsx",
        "other": outputs / "other.txt",
        "recent": outputs / "面单-W001-recent.pdf",
    }
    for name, path in files.items():
        path.write_bytes(name.encode())
        os.utime(path, (old if name != "recent" else recent, old if name != "recent" else recent))
    return downloads, outputs, files


def test_cleanup_preview_and_permanent_delete(tmp_path):
    downloads, outputs, files = make_tree(tmp_path)
    service = FileCleanupService(DummyManager(), downloads, outputs)
    preview = service.preview()
    assert preview["totals"]["eligible_count"] == 7
    assert preview["totals"]["skipped_count"] == 1
    categories = {item["id"]: item for item in preview["categories"]}
    assert categories["wms_downloads"]["eligible_count"] == 1
    assert categories["summary_pdfs"]["eligible_count"] == 1
    assert categories["merged_pdfs"]["eligible_count"] == 1
    assert categories["custom_pick_pdfs"]["eligible_count"] == 1
    assert categories["label_pdfs"]["eligible_count"] == 1
    assert categories["planning_xlsx"]["eligible_count"] == 1
    assert categories["other_outputs"]["eligible_count"] == 1

    result = asyncio.run(service.execute({"wms_downloads", "label_pdfs"}))
    assert result["deleted_count"] == 2
    assert result["errors"] == []
    assert not files["downloads"].exists()
    assert not files["label"].exists()
    assert files["recent"].exists()
    assert files["summary"].exists()


def test_cleanup_refuses_while_production_job_active(tmp_path):
    downloads, outputs, _files = make_tree(tmp_path)
    manager = DummyManager()
    manager.jobs["running"] = type("Job", (), {"status": "running"})()
    service = FileCleanupService(manager, downloads, outputs)
    with pytest.raises(CleanupBusyError):
        asyncio.run(service.execute(None))


def test_cleanup_scheduler_persists_switch(tmp_path):
    downloads, outputs, _files = make_tree(tmp_path)
    manager = DummyManager()
    service = FileCleanupService(manager, downloads, outputs)
    scheduler = CleanupScheduler(manager, service, tmp_path / "data")
    assert scheduler.snapshot()["config"]["enabled"] is False
    enabled = scheduler.configure(True)
    assert enabled["config"]["enabled"] is True
    assert enabled["next_run"]
    datetime.fromisoformat(enabled["next_run"])
    assert (tmp_path / "data" / "cleanup-schedule.json").is_file()
    disabled = scheduler.configure(False)
    assert disabled["config"]["enabled"] is False
    assert disabled["next_run"] is None


def test_auto_cleanup_uses_all_categories(tmp_path):
    class FakeService:
        def __init__(self):
            self.calls = []

        def has_active_work(self):
            return False

        async def execute(self, categories):
            self.calls.append(categories)
            return {
                "deleted_count": 2, "deleted_bytes": 10, "errors": [],
                "categories": [], "totals": {},
                "completed_at": datetime.now().astimezone().isoformat(),
            }

    service = FakeService()
    scheduler = CleanupScheduler(DummyManager(), service, tmp_path / "data")
    scheduler.configure(True)
    asyncio.run(scheduler.run_auto())
    assert service.calls == [None]
    assert scheduler.last_run["trigger"] == "auto"
    assert scheduler.next_run


class CleanupManager(DummyManager):
    def prune_old_history(self, before):
        removed = 0
        for key, job in list(self.jobs.items()):
            if job.status not in {"queued", "running"} and datetime.fromisoformat(job.updated_at) < before:
                del self.jobs[key]
                removed += 1
        return removed


def test_system_data_prunes_records_but_keeps_browser_profile(tmp_path):
    downloads = tmp_path / "downloads"; downloads.mkdir()
    outputs = tmp_path / "outputs"; outputs.mkdir()
    data = tmp_path / "data"; (data / "plans").mkdir(parents=True); (data / "custom-picks").mkdir()
    logs = tmp_path / "logs"; logs.mkdir()
    (data / "browser-profile").mkdir()
    old = time.time() - 48 * 3600
    plan = data / "plans" / "old.json"; plan.write_text("{}")
    recent_plan = data / "plans" / "recent.json"; recent_plan.write_text("{}")
    manifest = data / "custom-picks" / "old.json"; manifest.write_text("[]")
    log = logs / "launchd.out.log"; log.write_text("old log")
    for path in (plan, manifest, log):
        os.utime(path, (old, old))
    os.utime(recent_plan, (time.time() - 60, time.time() - 60))
    manager = CleanupManager()
    manager.jobs["old"] = type("Job", (), {"status": "succeeded", "updated_at": (datetime.now().astimezone() - timedelta(days=2)).isoformat()})()
    manager.jobs["recent"] = type("Job", (), {"status": "succeeded", "updated_at": datetime.now().astimezone().isoformat()})()
    (data / "wave-records.json").write_text(json.dumps({"records": [
        {"channel": "CBT", "seg_name": "混件1", "wave_no": "WOLD", "at": (datetime.now().astimezone() - timedelta(days=2)).isoformat()},
        {"channel": "CBT", "seg_name": "混件1", "wave_no": "WNEW", "at": datetime.now().astimezone().isoformat()},
    ]}))
    service = FileCleanupService(manager, downloads, outputs, data_dir=data, logs_dir=logs)
    preview = service.preview()
    system = next(c for c in preview["categories"] if c["id"] == "system_data")
    assert system["record_total"] == 4  # 2 jobs + 2 wave records
    assert system["record_eligible"] == 2
    assert (data / "browser-profile").exists()

    result = asyncio.run(service.execute({"system_data"}))
    assert result["deleted_count"] >= 3
    assert not plan.exists()
    assert not manifest.exists()
    assert recent_plan.exists()
    assert log.exists() and log.stat().st_size == 0
    assert (data / "browser-profile").exists()
    assert "old" not in manager.jobs and "recent" in manager.jobs
    records = json.loads((data / "wave-records.json").read_text())["records"]
    assert [r["wave_no"] for r in records] == ["WNEW"]


def test_system_data_keeps_retry_plan_referenced_by_retained_job(tmp_path):
    downloads = tmp_path / "downloads"; downloads.mkdir()
    outputs = tmp_path / "outputs"; outputs.mkdir()
    data = tmp_path / "data"; (data / "plans").mkdir(parents=True); (data / "custom-picks").mkdir()
    logs = tmp_path / "logs"; logs.mkdir()
    old = time.time() - 48 * 3600
    kept_plan = data / "plans" / "job-keep.json"; kept_plan.write_text("{}")
    stale_plan = data / "plans" / "job-stale.json"; stale_plan.write_text("{}")
    orphan_plan = data / "plans" / "orphan.json"; orphan_plan.write_text("{}")
    kept_manifest = data / "custom-picks" / "job-keep.json"; kept_manifest.write_text("[]")
    for path in (kept_plan, stale_plan, orphan_plan, kept_manifest):
        os.utime(path, (old, old))
    manager = CleanupManager()
    manager.jobs["job-keep"] = type("Job", (), {
        "id": "job-keep", "status": "partial",
        "updated_at": (datetime.now().astimezone() - timedelta(days=2)).isoformat(),
        "custom_pick_file": "job-keep.json", "custom_follow_pick_file": None,
    })()
    manager.jobs["job-stale"] = type("Job", (), {
        "id": "job-stale", "status": "succeeded",
        "updated_at": (datetime.now().astimezone() - timedelta(days=2)).isoformat(),
        "custom_pick_file": None, "custom_follow_pick_file": None,
    })()
    service = FileCleanupService(manager, downloads, outputs, data_dir=data, logs_dir=logs)
    preview = service.preview()
    system = next(c for c in preview["categories"] if c["id"] == "system_data")
    assert system["eligible_count"] >= 1
    asyncio.run(service.execute({"system_data"}))
    assert kept_plan.exists()
    assert kept_manifest.exists()
    assert stale_plan.exists()  # still referenced by a retained job
    assert not orphan_plan.exists()
