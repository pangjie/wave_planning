"""Inventory API client and secret loading tests (owned loopback server only)."""

from __future__ import annotations

import json
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import pytest

from app.services.inventory_api import (
    InventoryApiClient,
    InventoryApiError,
    InventoryConfigError,
    InventoryConnection,
    inventory_credentials_status,
    resolve_inventory_connection,
)


class _Handler(BaseHTTPRequestHandler):
    revision = 14
    uploads: list[dict] = []
    mode = "ok"

    def log_message(self, *args):  # noqa: D401 - silence test server
        return

    def _json(self, status: int, payload: dict) -> None:
        body = json.dumps(payload).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        if self.headers.get("Authorization") != "Bearer test-token":
            self._json(401, {"error": "bad token"})
            return
        self._json(200, {
            "warehouse": "美东NJ仓(US006)", "revision": self.revision,
            "rows": 4321, "skuCount": 3203, "locationCount": 2870,
            "totalStock": 998877, "importedAt": "2026-12-14T18:19:38.712Z",
        })

    def do_POST(self):
        if self.headers.get("Authorization") != "Bearer test-token":
            self._json(401, {"error": "bad token"})
            return
        if self.mode == "conflict":
            self._json(409, {"error": "revision conflict"})
            return
        length = int(self.headers.get("Content-Length", "0"))
        body = self.rfile.read(length)
        assert b'name="revision"' in body
        assert b'name="file"' in body
        assert b"PK" in body
        type(self).uploads.append({
            "content_type": self.headers.get("Content-Type", ""),
            "length": length,
        })
        type(self).revision += 1
        self._json(200, {
            "ok": True, "warehouse": "美东NJ仓(US006)",
            "revision": self.revision, "rows": 4321, "skuCount": 3203,
            "locationCount": 2870, "totalStock": 998877,
            "importedAt": "2026-12-14T19:00:00.000Z",
        })


@pytest.fixture
def inventory_server(test_network):
    _Handler.revision = 14
    _Handler.uploads = []
    _Handler.mode = "ok"
    server = ThreadingHTTPServer(("127.0.0.1", 0), _Handler)
    port = server.server_address[1]
    test_network("127.0.0.1", port)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        yield f"http://127.0.0.1:{port}/api/v1/imports/current-inventory"
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=2)


def _xlsx_bytes() -> bytes:
    from openpyxl import Workbook
    import io
    workbook = Workbook()
    sheet = workbook.active
    sheet.append(["SKU", "库位", "总库存"])
    sheet.append(["SKU-1", "A-01", 5])
    buffer = io.BytesIO()
    workbook.save(buffer)
    return buffer.getvalue()


def test_get_and_multipart_upload(tmp_path, inventory_server):
    path = tmp_path / "ProductInventory_test.xlsx"
    path.write_bytes(_xlsx_bytes())
    client = InventoryApiClient(InventoryConnection(url=inventory_server, token="test-token"))
    current = client.get_current_inventory()
    assert current.warehouse == "美东NJ仓(US006)"
    assert current.revision == 14
    assert current.sku_count == 3203
    receipt = client.upload_inventory(path, current.revision)
    assert receipt.ok is True
    assert receipt.revision == 15
    assert receipt.rows == 4321
    assert _Handler.uploads and "multipart/form-data; boundary=" in _Handler.uploads[0]["content_type"]


def test_auth_error_surfaces_status(tmp_path, inventory_server):
    client = InventoryApiClient(InventoryConnection(url=inventory_server, token="wrong-token"))
    with pytest.raises(InventoryApiError) as error:
        client.get_current_inventory()
    assert error.value.status == 401


def test_conflict_surfaces_status(tmp_path, inventory_server):
    _Handler.mode = "conflict"
    path = tmp_path / "ProductInventory_conflict.xlsx"
    path.write_bytes(_xlsx_bytes())
    client = InventoryApiClient(InventoryConnection(url=inventory_server, token="test-token"))
    with pytest.raises(InventoryApiError) as error:
        client.upload_inventory(path, 14)
    assert error.value.status == 409


def test_secret_loading_priority_and_status(isolated_runtime, monkeypatch, tmp_path):
    secrets = tmp_path / "secrets.json"
    secrets.write_text(json.dumps({"inventoryUpload": {"token": "file-token", "url": "https://example.test/api"}}), "utf-8")
    secrets.chmod(0o600)
    monkeypatch.setenv("WMS_SECRETS_FILE", str(secrets))
    monkeypatch.delenv("INVENTORY_UPLOAD_TOKEN", raising=False)
    monkeypatch.delenv("INVENTORY_UPLOAD_URL", raising=False)
    connection = resolve_inventory_connection(isolated_runtime, "https://task.test/api")
    assert connection.token == "file-token"
    assert connection.url == "https://task.test/api"
    assert "file-token" not in repr(connection)

    monkeypatch.setenv("INVENTORY_UPLOAD_TOKEN", "env-token")
    assert resolve_inventory_connection(isolated_runtime).token == "env-token"

    monkeypatch.delenv("INVENTORY_UPLOAD_TOKEN")
    secrets.unlink()
    with pytest.raises(InventoryConfigError):
        resolve_inventory_connection(isolated_runtime)
    status = inventory_credentials_status(isolated_runtime)
    assert status["configured"] is False
