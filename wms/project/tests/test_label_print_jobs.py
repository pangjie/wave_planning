import asyncio
from datetime import datetime, timedelta
from types import SimpleNamespace

from app.services.cups_printing import CupsJobState
from app.services.label_print_jobs import (
    ACTIVE_JOB_TIMEOUT_SECONDS, HISTORY_LIMIT, LabelPrintJob, LabelPrintJobs,
)


class FakeStore:
    def __init__(self):
        self.item = SimpleNamespace(job_id="job-1", wave_no="W1", printed=False, kind="paper", label_pdf=b"label")
        self.released = []
        self.marked = []

    def acquire(self, wave):
        assert wave == "W1"
        return self.item

    def release(self, item):
        pass

    def mark_printed(self, wave):
        self.marked.append(wave)

    def release_old_printed(self, keep=1):
        self.released.append(keep)


class FakeAutomation:
    def __init__(self):
        self.simple_values = []

    async def render_memory(self, item, *, simple):
        assert item.wave_no == "W1"
        self.simple_values.append(simple)
        return b"%PDF-test"


class FakeCups:
    def __init__(self):
        self.status = "printing"
        self.cancelled = []

    async def submit(self, printer, pdf, *, title):
        assert printer == "_1e_7Label"
        assert pdf.startswith(b"%PDF")
        return "_1e_7Label-42"

    async def job_state(self, printer, job):
        await asyncio.sleep(0.01)
        return CupsJobState(state=self.status, reasons="")

    async def cancel(self, job):
        self.cancelled.append(job)


def test_submit_and_complete_marks_printed():
    store, cups = FakeStore(), FakeCups()
    jobs = LabelPrintJobs(store, cups)
    jobs.automation = FakeAutomation()

    job = asyncio.run(jobs.submit(label_job_id="job-1", wave_no="W1", printer="_1e_7Label"))
    assert job.status == "printing"
    assert job.cups_job == "_1e_7Label-42"
    assert job.simple is False
    assert jobs.automation.simple_values == [False]

    cups.status = "completed"
    completed = asyncio.run(jobs.refresh(job.id))
    assert completed.status == "completed"
    assert store.marked == ["W1"]
    assert store.released == [1]


def _job(job_id="job-x", status="printing"):
    now = datetime.now().astimezone().isoformat()
    return LabelPrintJob(
        id=job_id, label_job_id="label", wave_no="W1",
        printer="_1e_7Label", cups_job="_1e_7Label-1", status=status,
        error=None, created_at=now, updated_at=now,
    )


def test_unknown_cups_state_is_bounded_and_releases_printer():
    store, cups = FakeStore(), FakeCups()
    jobs = LabelPrintJobs(store, cups)
    jobs.automation = FakeAutomation()
    job = asyncio.run(jobs.submit(label_job_id="job-1", wave_no="W1", printer="_1e_7Label"))
    cups.status = "unknown"
    assert asyncio.run(jobs.refresh(job.id)).status == "printing"
    job.created_at = (datetime.now().astimezone() - timedelta(seconds=ACTIVE_JOB_TIMEOUT_SECONDS + 1)).isoformat()
    failed = asyncio.run(jobs.refresh(job.id))
    assert failed.status == "failed"
    assert "超时" in (failed.error or "")
    assert cups.cancelled == ["_1e_7Label-42"]
    assert jobs.active_printer_waves() == []


def test_cancel_and_refresh_cannot_revive_cancelled_job():
    store, cups = FakeStore(), FakeCups()
    jobs = LabelPrintJobs(store, cups)
    jobs.automation = FakeAutomation()
    job = asyncio.run(jobs.submit(label_job_id="job-1", wave_no="W1", printer="_1e_7Label"))

    async def race():
        return await asyncio.gather(jobs.cancel(job.id), jobs.refresh(job.id))

    cancelled, refreshed = asyncio.run(race())
    assert cancelled.status == "failed"
    assert refreshed.status == "failed"


def test_terminal_history_is_bounded():
    store, cups = FakeStore(), FakeCups()
    jobs = LabelPrintJobs(store, cups)
    for i in range(HISTORY_LIMIT + 5):
        job = _job(f"job-{i}", status="completed")
        job.created_at = (datetime.now().astimezone() - timedelta(seconds=i)).isoformat()
        jobs.jobs[job.id] = job
    jobs._prune_history()
    assert len(jobs.jobs) == HISTORY_LIMIT
    assert "job-0" in jobs.jobs
    assert f"job-{HISTORY_LIMIT + 4}" not in jobs.jobs


def test_submit_simple_skips_info_pages_and_records_mode():
    store, cups = FakeStore(), FakeCups()
    jobs = LabelPrintJobs(store, cups)
    jobs.automation = FakeAutomation()

    job = asyncio.run(jobs.submit(
        label_job_id="job-1", wave_no="W1", printer="_1e_7Label", simple=True,
    ))

    assert job.simple is True
    assert jobs.automation.simple_values == [True]
