"""扫描优先：上半区生成 → 跟随打印/合并 → 下半区生成，阶段严格串行。"""
import asyncio
import json
from datetime import datetime
from types import SimpleNamespace

import pytest

from app.automation import WaveGenerateResult, WavePrintResult
from app.automation.wms_wave_generate import SegmentWaveOutcome
from app.core.config import Settings
from app.services.job_manager import JobManager


class FakeGenerate:
    def __init__(self):
        self.calls = []

    async def run(self, progress, *, segments, **kwargs):
        kinds = [s.get("kind") for s in segments]
        self.calls.append(kinds)
        outcomes = []
        for index, segment in enumerate(segments):
            await progress("segment_start", json.dumps(segment))
            await progress("wave_submitting", "submitting")
            wave_no = f"W{segment['seg_name']}{index}"
            data = {
                "channel": segment["channel"], "seg_name": segment["seg_name"],
                "wave_no": wave_no, "order_count": len(segment["order_nos"]),
            }
            await progress("segment_wave", json.dumps(data, ensure_ascii=False))
            outcomes.append(SegmentWaveOutcome(
                channel=segment["channel"], seg_name=segment["seg_name"],
                order_count=len(segment["order_nos"]), wave_no=wave_no,
            ))
        return WaveGenerateResult(
            mode="generate_waves", current_url="https://wms.invalid/wave",
            message="done", completed_at=datetime.now().astimezone().isoformat(),
            segments=outcomes, generated_count=len(outcomes), failed_count=0,
        )


class FakePrint:
    def __init__(self, merged_file):
        self.calls = []
        self.merged_file = merged_file

    async def run(self, progress, *, wave_nos, headless=None, completed_files=None, wave_kinds=None):
        self.calls.append(list(wave_nos))
        return WavePrintResult(
            mode="print_waves", wave_nos=list(wave_nos), failed_wave_nos=[],
            warnings=[], printed_files=[], merged_file=self.merged_file,
            current_url="https://wms.invalid/wave", message="merged",
            completed_at=datetime.now().astimezone().isoformat(),
        )


def plan_and_segments():
    segments = [
        {"channel": "C1", "seg_name": "单件1", "kind": "paper", "order_nos": ["O1"]},
        {"channel": "C2", "seg_name": "单件1", "kind": "paper", "order_nos": ["O2"]},
        {"channel": "C1", "seg_name": "混件1", "kind": "mix", "order_nos": ["O3"]},
        {"channel": "C1", "seg_name": "爆品1", "kind": "hot", "order_nos": ["O4"]},
        {"channel": "C2", "seg_name": "多件1", "kind": "multi", "order_nos": ["O5"]},
    ]
    rows = [["header"]] + [[s["channel"], "", "", "", "", 1, len(s["order_nos"]), 1, ""] for s in segments]
    refs = [{"channel": s["channel"], "seg_name": s["seg_name"], "row": i + 1, "kind": s["kind"]}
            for i, s in enumerate(segments)]
    plan = {"version": 1, "workbook": {"filename": "original.xlsx", "sheets": [
        {"name": "波次表", "aoa": rows, "waveRefs": refs},
    ]}}
    return segments, plan


@pytest.mark.asyncio
async def test_scan_priority_generates_upper_prints_then_lower(isolated_runtime):
    settings = Settings.from_environment().model_copy(
        update={"browser_profile_dir": isolated_runtime.browser_profile_dir}
    )
    segments, plan = plan_and_segments()
    generate = FakeGenerate()
    merged = str(isolated_runtime.outputs_dir / "upper.pdf")
    printer = FakePrint(merged)
    manager = JobManager(
        SimpleNamespace(), wave_generate_automation=generate,
        wave_print_automation=printer, settings=settings,
    )
    job = manager.create(
        "generate_waves", "headless", segments=segments,
        batch_id="B", plan_id="P", plan_snapshot=plan,
        follow_print=True, generation_mode="scan",
    )
    await asyncio.wait_for(manager.tasks[job.id], timeout=2)

    assert generate.calls == [["paper", "paper", "mix"], ["hot", "multi"]]
    assert len(printer.calls) == 1
    assert printer.calls[0] == ["W单件10", "W单件11", "W混件12"]
    assert job.status == "succeeded"
    assert job.scan_phase == "done"
    assert job.follow_print_state == "managed"
    assert job.follow_print_job_id is None
    assert any(e.stage == 'scan_upper_complete' for e in job.events)
    assert job.result["merged_file"] == merged
    assert [s["kind"] if "kind" in s else None for s in job.segments] == [s["kind"] for s in segments]


@pytest.mark.asyncio
async def test_scan_priority_without_follow_print_skips_printer(isolated_runtime):
    settings = Settings.from_environment().model_copy(
        update={"browser_profile_dir": isolated_runtime.browser_profile_dir}
    )
    segments, plan = plan_and_segments()
    generate = FakeGenerate()
    printer = FakePrint(str(isolated_runtime.outputs_dir / "unused.pdf"))
    manager = JobManager(
        SimpleNamespace(), wave_generate_automation=generate,
        wave_print_automation=printer, settings=settings,
    )
    job = manager.create(
        "generate_waves", "headless", segments=segments,
        batch_id="B", plan_id="P", plan_snapshot=plan,
        follow_print=False, generation_mode="scan",
    )
    await asyncio.wait_for(manager.tasks[job.id], timeout=2)

    assert printer.calls == []
    assert generate.calls == [["paper", "paper", "mix"], ["hot", "multi"]]
    assert job.status == "succeeded"
    assert job.scan_phase == "done"
    assert "merged_file" not in job.result


def test_scan_upper_planning_export_endpoint(app, tmp_path):
    from fastapi.testclient import TestClient
    from app.services.job_manager import JobRecord
    from app.services.job_plans import save_plan

    segments = [{"channel": "C1", "seg_name": "单件1", "kind": "paper", "order_nos": ["O1"]}]
    plan = {"version": 1, "workbook": {"filename": "plan.xlsx", "sheets": [{
        "name": "波次表", "aoa": [["header"], ["C1", "", "", "", "", 1, 1, 1, ""]],
        "waveRefs": [{"channel": "C1", "seg_name": "单件1", "row": 1, "kind": "paper"}],
    }]}}
    body = b"PK\x03\x04" + b"x" * 2000
    with TestClient(app) as client:
        manager = app.state.job_manager
        job = JobRecord(
            id="scan-upper-test", mode="generate_waves", generation_mode="scan",
            has_plan_snapshot=True, batch_id="B", plan_id="P", segments=segments,
        )
        manager.jobs[job.id] = job
        save_plan(manager.wave_records_dir, job.id, plan)
        first = client.post(f"/api/jobs/{job.id}/scan-upper-planning-export", content=body)
        assert first.status_code == 200, first.text
        assert first.json()["file"].endswith(".xlsx")
        assert job.scan_upper_planning_file == first.json()["file"]
        target = app.state.settings.outputs_dir / first.json()["file"]
        assert target.is_file() and target.read_bytes() == body
        second = client.post(f"/api/jobs/{job.id}/scan-upper-planning-export", content=body)
        assert second.status_code == 200
        assert second.json()["file"] == first.json()["file"]


def test_scan_upper_merged_pdf_is_downloadable_while_running(app):
    from fastapi.testclient import TestClient
    from app.services.job_manager import JobRecord

    pdf_bytes = b"%PDF-1.4\nmock upper summary\n"
    with TestClient(app) as client:
        manager = app.state.job_manager
        path = app.state.settings.outputs_dir / "上半区汇总.pdf"
        path.write_bytes(pdf_bytes)
        job = JobRecord(
            id="scan-upper-pdf", mode="generate_waves", generation_mode="scan",
            status="running", scan_upper_merged_file=str(path),
        )
        manager.jobs[job.id] = job
        response = client.get(f"/api/jobs/{job.id}/scan-upper-merged")
        assert response.status_code == 200, response.text
        assert response.content == pdf_bytes
        assert response.headers["content-type"].startswith("application/pdf")
