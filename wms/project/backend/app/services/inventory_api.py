"""Inner-inventory upload API client and host-local secret loading.

Flow: GET current inventory (warehouse + revision) -> POST multipart xlsx with
the observed revision -> validate ok=true receipt.  The bearer token is loaded
from the environment or the host-local secrets file and is never logged or
returned by API endpoints.
"""
from __future__ import annotations

import json
import os
import uuid
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any
from urllib.error import HTTPError, URLError
from urllib.parse import urlparse
from urllib.request import HTTPRedirectHandler, Request, build_opener

DEFAULT_INVENTORY_URL = (
    "https://dldvn9qewx9fn.cloudfront.net/api/v1/imports/current-inventory"
)


class InventoryApiError(RuntimeError):
    def __init__(self, status: int, message: str) -> None:
        super().__init__(message)
        self.status = status


class InventoryConfigError(RuntimeError):
    pass


@dataclass(slots=True)
class InventorySummary:
    warehouse: str
    revision: int
    rows: int | None = None
    sku_count: int | None = None
    location_count: int | None = None
    total_stock: int | None = None
    imported_at: str | None = None
    imported_by: str | None = None


@dataclass(slots=True)
class InventoryReceipt:
    ok: bool
    warehouse: str
    revision: int
    rows: int | None = None
    sku_count: int | None = None
    location_count: int | None = None
    total_stock: int | None = None
    imported_at: str | None = None
    imported_by: str | None = None


@dataclass(slots=True)
class InventoryConnection:
    url: str
    token: str = field(repr=False)
    request_timeout: float = 15.0
    upload_timeout: float = 120.0


class _NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        raise InventoryApiError(code, f"内库接口发生了重定向（HTTP {code}）")


def resolve_inventory_connection(
    settings,
    inventory_url: str | None = None,
    *,
    secrets_file: Path | None = None,
) -> InventoryConnection:
    """Resolve URL and bearer token without ever exposing the token.

    Priority: environment > task parameter URL > secrets file URL/default.
    """
    path = secrets_file or Path(
        os.getenv(
            "WMS_SECRETS_FILE",
            settings.automation_config_path.parent / "secrets.json",
        )
    ).expanduser()
    file_data: dict[str, Any] = {}
    if path.is_file():
        try:
            raw = json.loads(path.read_text("utf-8"))
            if isinstance(raw, dict):
                file_data = raw
        except (OSError, ValueError) as exc:
            raise InventoryConfigError(f"secrets 文件读取失败：{path}") from exc
    section = file_data.get("inventoryUpload") if isinstance(file_data, dict) else None
    section = section if isinstance(section, dict) else {}
    token = (
        os.getenv("INVENTORY_UPLOAD_TOKEN")
        or str(section.get("token") or "")
        or ""
    ).strip()
    url = (
        os.getenv("INVENTORY_UPLOAD_URL")
        or (inventory_url or "").strip()
        or str(section.get("url") or "").strip()
        or DEFAULT_INVENTORY_URL
    )
    if not token:
        raise InventoryConfigError(
            "未配置内库上传密钥：请设置 INVENTORY_UPLOAD_TOKEN，或写入 config/secrets.json 的 inventoryUpload.token"
        )
    parsed = urlparse(url)
    if parsed.scheme not in {"http", "https"} or not parsed.netloc:
        raise InventoryConfigError("内库上传地址无效，必须是 http/https URL")
    return InventoryConnection(
        url=url,
        token=token,
        request_timeout=float(section.get("requestTimeoutMs") or 15000) / 1000,
        upload_timeout=float(section.get("uploadTimeoutMs") or 120000) / 1000,
    )


def _optional_int(data: dict[str, Any], key: str) -> int | None:
    value = data.get(key)
    if value is None:
        return None
    if isinstance(value, bool) or not isinstance(value, int) or value < 0:
        raise ValueError(f"内库返回的 {key} 无效")
    return value


def _summary_from(data: dict[str, Any]) -> InventorySummary:
    if not isinstance(data, dict):
        raise ValueError("内库返回的库存摘要不是对象")
    warehouse = data.get("warehouse")
    revision = data.get("revision")
    if not isinstance(warehouse, str) or not warehouse.strip():
        raise ValueError("内库返回的仓库无效")
    if isinstance(revision, bool) or not isinstance(revision, int) or revision < 0:
        raise ValueError("内库返回的库存版本无效")
    return InventorySummary(
        warehouse=warehouse.strip(),
        revision=revision,
        rows=_optional_int(data, "rows"),
        sku_count=_optional_int(data, "skuCount"),
        location_count=_optional_int(data, "locationCount"),
        total_stock=_optional_int(data, "totalStock"),
        imported_at=str(data.get("importedAt") or "") or None,
        imported_by=str(data.get("importedBy") or "") or None,
    )


def _request_error(exc: HTTPError) -> InventoryApiError:
    detail = f"HTTP {exc.code}"
    try:
        payload = json.loads(exc.read().decode("utf-8", "replace"))
        if isinstance(payload, dict):
            detail = str(payload.get("error") or payload.get("message") or detail)
    except Exception:
        pass
    return InventoryApiError(exc.code, detail)


def _open(request: Request, timeout: float, *, upload: bool = False):
    opener = build_opener(_NoRedirect)
    try:
        return opener.open(request, timeout=timeout)
    except HTTPError as exc:
        raise _request_error(exc) from exc
    except (URLError, TimeoutError, OSError) as exc:
        reason = getattr(exc, "reason", exc)
        raise InventoryApiError(0, f"内库网络错误：{reason}") from exc


def _auth_headers(token: str) -> dict[str, str]:
    return {
        "Authorization": f"Bearer {token}",
        "Accept": "application/json",
        "Cache-Control": "no-store",
    }


class InventoryApiClient:
    def __init__(self, connection: InventoryConnection) -> None:
        self.connection = connection

    def get_current_inventory(self) -> InventorySummary:
        request = Request(
            self.connection.url,
            headers=_auth_headers(self.connection.token),
            method="GET",
        )
        with _open(request, self.connection.request_timeout) as response:
            try:
                payload = json.loads(response.read().decode("utf-8"))
            except (ValueError, UnicodeDecodeError) as exc:
                raise InventoryApiError(response.status, "内库返回内容不是有效 JSON") from exc
        try:
            return _summary_from(payload)
        except ValueError as exc:
            raise InventoryApiError(200, str(exc)) from exc

    def upload_inventory(self, file_path: Path, revision: int) -> InventoryReceipt:
        if isinstance(revision, bool) or not isinstance(revision, int) or revision < 0:
            raise InventoryApiError(0, "内库库存版本无效")
        file_bytes = file_path.read_bytes()
        if not file_bytes.startswith(b"PK"):
            raise InventoryApiError(0, "待上传文件不是有效的 xlsx")
        boundary = f"----WavePlanning{uuid.uuid4().hex}"
        parts: list[bytes] = []
        parts.append(
            (
                f"--{boundary}\r\n"
                'Content-Disposition: form-data; name="revision"\r\n\r\n'
                f"{revision}\r\n"
            ).encode("utf-8")
        )
        filename = file_path.name.replace('"', "_")
        parts.append(
            (
                f"--{boundary}\r\n"
                f'Content-Disposition: form-data; name="file"; filename="{filename}"\r\n'
                "Content-Type: application/vnd.openxmlformats-officedocument.spreadsheetml.sheet\r\n\r\n"
            ).encode("utf-8")
        )
        parts.append(file_bytes)
        parts.append(f"\r\n--{boundary}--\r\n".encode("utf-8"))
        body = b"".join(parts)
        headers = _auth_headers(self.connection.token)
        headers["Content-Type"] = f"multipart/form-data; boundary={boundary}"
        headers["Content-Length"] = str(len(body))
        request = Request(
            self.connection.url,
            data=body,
            headers=headers,
            method="POST",
        )
        with _open(request, self.connection.upload_timeout, upload=True) as response:
            try:
                payload = json.loads(response.read().decode("utf-8"))
            except (ValueError, UnicodeDecodeError) as exc:
                raise InventoryApiError(response.status, "内库上传回执不是有效 JSON") from exc
        if not isinstance(payload, dict) or payload.get("ok") is not True:
            raise InventoryApiError(200, "内库上传回执无效（缺少 ok=true）")
        summary = _summary_from(payload)
        return InventoryReceipt(ok=True, **{
            "warehouse": summary.warehouse,
            "revision": summary.revision,
            "rows": summary.rows,
            "sku_count": summary.sku_count,
            "location_count": summary.location_count,
            "total_stock": summary.total_stock,
            "imported_at": summary.imported_at,
            "imported_by": summary.imported_by,
        })


def inventory_credentials_status(settings, inventory_url: str | None = None) -> dict[str, object]:
    """Non-secret status for the task config UI."""
    try:
        connection = resolve_inventory_connection(settings, inventory_url)
        return {"configured": True, "url": connection.url}
    except InventoryConfigError as exc:
        return {"configured": False, "error": str(exc)}
