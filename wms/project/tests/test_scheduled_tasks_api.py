"""Unified scheduled-task page API: adapters, config mapping, secret write."""

from __future__ import annotations

import json
from pathlib import Path

from fastapi.testclient import TestClient


def test_task_page_lists_both_tasks_and_config_mapping(app):
    with TestClient(app) as client:
        page = client.get("/api/scheduled-tasks")
        assert page.status_code == 200
        data = page.json()
        assert [task["key"] for task in data["tasks"]] == ["cutoff", "inventory"]
        cutoff, inventory = data["tasks"]
        assert cutoff["schedule"]["daily_only"] is True
        assert cutoff["schedule"]["mode"] == "daily"
        assert cutoff["params"]["lookback_days"] == 7
        assert "advanced" not in cutoff
        assert inventory["schedule"]["mode"] == "daily"
        assert inventory["advanced"]["misfire"] == "run_once"
        assert inventory["advanced"]["timeout_minutes"] == 30
        assert "secret_configured" in inventory["params"]

        # Cutoff: daily only; lookback is a real task parameter (1-30 days).
        updated = client.put("/api/scheduled-tasks/cutoff/config", json={
            "schedule": {"mode": "daily", "time": "06:45", "timezone": "America/New_York"},
            "params": {"advance_minutes": 45, "lookback_days": 10},
        })
        assert updated.status_code == 200
        cutoff = updated.json()["tasks"][0]
        assert cutoff["schedule"]["time"] == "06:45"
        assert cutoff["params"]["advance_minutes"] == 45
        assert cutoff["params"]["lookback_days"] == 10
        assert "往前 10 天" in cutoff["description"]
        assert "advanced" not in cutoff
        assert cutoff["rule_text"] == "每天 06:45（America/New_York）"

        bad_lookback = client.put("/api/scheduled-tasks/cutoff/config", json={
            "schedule": {"mode": "daily", "time": "06:45", "timezone": "America/New_York"},
            "params": {"advance_minutes": 45, "lookback_days": 31},
        })
        assert bad_lookback.status_code == 422

        rejected = client.put("/api/scheduled-tasks/cutoff/config", json={
            "schedule": {"mode": "weekly", "time": "06:45", "timezone": "America/New_York"},
        })
        assert rejected.status_code == 422

        # Inventory: all four schedule modes and task params.
        updated = client.put("/api/scheduled-tasks/inventory/config", json={
            "schedule": {
                "mode": "weekly", "weekday": 3, "time": "09:30",
                "timezone": "America/New_York",
            },
            "advanced": {"misfire": "skip", "overlap": "queue", "max_attempts": 4, "timeout_minutes": 45},
            "params": {
                "wms_url": "https://wms.xlwms.com/stock/sku",
                "inventory_url": "https://example.test/api/v1/imports/current-inventory",
            },
        })
        assert updated.status_code == 200
        inventory = updated.json()["tasks"][1]
        assert inventory["schedule"]["mode"] == "weekly"
        assert inventory["schedule"]["weekday"] == 3
        assert inventory["advanced"]["overlap"] == "queue"
        assert inventory["advanced"]["max_attempts"] == 4
        assert inventory["advanced"]["timeout_minutes"] == 45
        assert inventory["params"]["inventory_url"] == "https://example.test/api/v1/imports/current-inventory"
        assert "每周三 09:30" in inventory["rule_text"]

        # Preview uses the submitted schedule without saving it.
        preview = client.post("/api/scheduled-tasks/inventory/preview", json={
            "schedule": {"mode": "monthly", "day": 20, "time": "08:00", "timezone": "America/New_York"},
        })
        assert preview.status_code == 200
        assert "每月 20 日 08:00" in preview.json()["rule_text"]

        # Toggle and verify next run appears/disappears.
        enabled = client.post("/api/scheduled-tasks/inventory/enabled", json={"enabled": True})
        assert enabled.status_code == 200
        inventory = enabled.json()["tasks"][1]
        assert inventory["enabled"] is True
        assert inventory["next_run"] is not None
        disabled = client.post("/api/scheduled-tasks/inventory/enabled", json={"enabled": False})
        assert disabled.json()["tasks"][1]["next_run"] is None


def test_inventory_token_endpoint_writes_secret_without_echo(app, isolated_runtime, monkeypatch, tmp_path):
    secrets = tmp_path / "secrets.json"
    secrets.write_text(json.dumps({"inventoryUpload": {"url": "https://example.test/api"}}), "utf-8")
    monkeypatch.setenv("WMS_SECRETS_FILE", str(secrets))
    monkeypatch.delenv("INVENTORY_UPLOAD_TOKEN", raising=False)
    token = "unit-test-token-0123456789abcdef"
    with TestClient(app) as client:
        response = client.post("/api/scheduled-tasks/inventory/token", json={"token": token})
        assert response.status_code == 200
        assert response.json() == {"configured": True}
        assert token not in response.text
        page = client.get("/api/scheduled-tasks").json()
        inventory = page["tasks"][1]
        assert inventory["params"]["secret_configured"] is True
        assert token not in json.dumps(page)
    saved = json.loads(secrets.read_text("utf-8"))
    assert saved["inventoryUpload"]["token"] == token
    assert saved["inventoryUpload"]["url"] == "https://example.test/api"
    assert secrets.stat().st_mode & 0o777 == 0o600
