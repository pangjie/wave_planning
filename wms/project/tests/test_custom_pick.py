"""Local custom picking-list job: no WMS calls, PDF links and request validation."""
from __future__ import annotations

import json
import time
from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from pydantic import ValidationError

from app.api.routes import CreateJobRequest
from app.automation.custom_pick_list import CustomPickResult


def _items():
    return [{
        "wave_no": "WDEMO20261126001",
        "channel": "CBT",
        "kind": "mix",
        "order_count": 1,
        "sku_count": 2,
        "pick_qty": 3,
        "rows": [
            {"sku": "SKU-A", "loc": "A-1-000", "qty": 2},
            {"sku": "SKU-B", "loc": "A-1-001", "qty": 1},
        ],
    }]


def test_custom_pick_request_derives_waves_and_rejects_bad_rows():
    req = CreateJobRequest.model_validate({
        "mode": "print_waves", "confirm_production": True,
        "custom_pick": True, "custom_pick_items": _items(),
    })
    assert req.wave_nos == ["WDEMO20261126001"]
    with pytest.raises(ValidationError):
        CreateJobRequest.model_validate({
            "mode": "print_waves", "confirm_production": True,
            "custom_pick": True,
            "custom_pick_items": [{**_items()[0], "rows": [{"sku": "X", "loc": "A", "qty": 0}]}],
        })


def test_custom_pick_job_runs_without_wms_and_returns_pdf_link(app, monkeypatch):
    async def fake_generate(progress, *, items, output_dir, job_id, browser_channel=None):
        assert items and items[0]["wave_no"] == "WDEMO20261126001"
        await progress("custom_pick_start", "本地生成；不访问 WMS。")
        output_dir.mkdir(parents=True, exist_ok=True)
        name = f"自定义拣货单-{items[0]['wave_no']}-{job_id[:8]}.pdf"
        (output_dir / name).write_bytes(b"%PDF-1.4\nlocal custom pick\n")
        await progress("custom_pick_saved", name)
        return CustomPickResult(
            mode="print_waves", custom_pick=True,
            files=[{"wave_no": items[0]["wave_no"], "filename": name, "channel": "CBT", "kind": "mix", "rows": 2}],
            message="自定义拣货单完成。", completed_at="2026-11-25T00:00:00-05:00", elapsed_ms=12,
        )

    import app.automation.custom_pick_list as custom_module
    monkeypatch.setattr(custom_module, "generate_custom_pick_pdfs", fake_generate)
    with TestClient(app) as client:
        manager = app.state.job_manager
        response = client.post("/api/jobs", json={
            "mode": "print_waves", "confirm_production": True,
            "custom_pick": True, "custom_pick_items": _items(),
        })
        assert response.status_code == 202, response.text
        job_id = response.json()["id"]
        for _ in range(100):
            job = manager.get(job_id)
            if job and job.status not in {"queued", "running"}:
                break
            time.sleep(0.02)
        assert job and job.status == "succeeded", job
        files = job.result["custom_pick_files"]
        assert len(files) == 1
        download = client.get(f"/api/jobs/{job_id}/custom-pick/{files[0]['filename']}")
        assert download.status_code == 200
        assert download.content.startswith(b"%PDF")
        assert (Path(app.state.settings.outputs_dir) / files[0]["filename"]).is_file()


def test_custom_follow_items_map_confirmed_waves_and_prefer_plan_order(app):
    from fastapi.testclient import TestClient
    from app.services.job_manager import JobRecord
    from app.services.job_plans import save_plan

    with TestClient(app) as client:
        manager = app.state.job_manager
        plan = {"version": 1, "workbook": {"filename": "plan.xlsx", "sheets": [{
            "name": "波次表",
            "aoa": [["header"], ["CBT", "", "W-MIX", "", "", 1, 1, 1, ""], ["CBT", "", "W-HOT", "", "", 1, 1, 1, ""]],
            "waveRefs": [
                {"channel": "CBT", "seg_name": "混件1", "row": 1, "kind": "mix"},
                {"channel": "CBT", "seg_name": "爆品1", "row": 2, "kind": "hot"},
            ],
        }]}}
        job = JobRecord(
            id="custom-follow-gen", mode="generate_waves", custom_follow_print=True,
            custom_follow_pick_file="custom-follow-gen-follow.json",
            has_plan_snapshot=True, batch_id="B", plan_id="P",
            segments=[
                {"channel": "CBT", "seg_name": "混件1", "kind": "mix", "order_nos": ["O1"]},
                {"channel": "CBT", "seg_name": "爆品1", "kind": "hot", "order_nos": ["O2"]},
            ],
            result={"segments": [
                {"channel": "CBT", "seg_name": "混件1", "wave_no": "W-MIX"},
                {"channel": "CBT", "seg_name": "爆品1", "wave_no": "W-HOT"},
            ]},
        )
        manager.jobs[job.id] = job
        save_plan(manager.wave_records_dir, job.id, plan)
        manager.custom_picks_dir.mkdir(parents=True, exist_ok=True)
        (manager.custom_picks_dir / job.custom_follow_pick_file).write_text(
            json.dumps([{
                "channel": "CBT", "seg_name": "混件1", "kind": "mix",
                "order_count": 1, "sku_count": 1, "pick_qty": 2,
                "rows": [{"sku": "S1", "loc": "A-1-000", "qty": 2}],
            }], ensure_ascii=False), "utf-8")
        items = manager._custom_follow_items(job)
        assert items == [{
            "wave_no": "W-MIX", "channel": "CBT", "kind": "mix",
            "order_count": 1, "sku_count": 1, "pick_qty": 2,
            "rows": [{"sku": "S1", "loc": "A-1-000", "qty": 2}],
        }]
