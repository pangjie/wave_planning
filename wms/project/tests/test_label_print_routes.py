import asyncio
from types import SimpleNamespace

from app.api.routes import label_print_status
from app.services.label_print_jobs import LabelPrintJob


class FakeService:
    def __init__(self, job):
        self.job = job

    async def refresh(self, job_id):
        assert job_id == self.job.id
        return self.job

    def active_printer_waves(self):
        return [{"printer": self.job.printer, "wave_no": self.job.wave_no}]


def test_status_route_serializes_slots_dataclass():
    # LabelPrintJob uses @dataclass(slots=True); __dict__ does not exist.
    job = LabelPrintJob(
        id="job-1", label_job_id="label-1", wave_no="W1",
        printer="_1e_7Label", cups_job="_1e_7Label-42", status="printing",
        error=None, created_at="2026-12-12T00:00:00-05:00",
    )
    request = SimpleNamespace(
        app=SimpleNamespace(state=SimpleNamespace(
            label_print_jobs=FakeService(job),
        ))
    )
    payload = asyncio.run(label_print_status("job-1", request))
    assert payload["job"]["id"] == "job-1"
    assert payload["job"]["status"] == "printing"
    assert payload["active"][0]["printer"] == "_1e_7Label"
