"""Native scheduled task: WMS inventory export -> validate -> inner-inventory upload.

This is rebuilt for the local Python service (not a port of the Node clockwork
service).  It reuses the existing WMS browser profile, task-center adapter and
JobManager.  The inventory upload protects against duplicate whole-warehouse
replacement through the server revision and read-back reconciliation.
"""
from __future__ import annotations

import asyncio
import re
import shutil
import uuid
from dataclasses import dataclass, field
from datetime import datetime
from pathlib import Path
from typing import Literal

from openpyxl import load_workbook
from playwright.async_api import Page, TimeoutError as PlaywrightTimeoutError

from app.automation.common import (
    AutomationError,
    ProgressCallback,
    first_page,
    open_browser_context,
    wait_for_loading,
)
from app.automation.export_task_center import ExportTaskCenter
from app.core.config import AutomationConfig, Settings
from app.services.inventory_api import (
    InventoryApiClient,
    InventoryApiError,
    InventoryConfigError,
    InventoryReceipt,
    InventorySummary,
    resolve_inventory_connection,
)

INVENTORY_PREFIX = "ProductInventory_"
DEFAULT_WMS_STOCK_URL = "https://wms.xlwms.com/stock/sku"
RATE_LIMIT_RETRY_SECONDS = 30.0
UPLOAD_MAX_CONFLICT_RETRIES = 3
INVENTORY_TASK_WAIT_MS = 5 * 60 * 1000


class InventoryAuthError(AutomationError):
    """WMS login/session is unavailable; requires a human login."""


@dataclass(slots=True)
class InventoryExportResult:
    mode: Literal["inventory_sync"] = "inventory_sync"
    message: str = ""
    warehouse: str = ""
    revision: int = 0
    rows: int = 0
    sku_count: int | None = None
    location_count: int | None = None
    total_stock: int | None = None
    imported_at: str | None = None
    task_filename: str | None = None
    completed_at: str = ""
    warnings: list[str] = field(default_factory=list)


def validate_inventory_workbook(path: Path) -> dict[str, object]:
    try:
        workbook = load_workbook(path, read_only=True, data_only=True)
    except Exception as exc:
        raise AutomationError(f"库存 Excel 读取失败：{exc}") from exc
    try:
        sheet = workbook.worksheets[0]
        rows = sheet.iter_rows(values_only=True)
        try:
            header = next(rows)
        except StopIteration as exc:
            raise AutomationError("库存 Excel 中没有工作表数据") from exc
        header_text = [str(cell or "").strip() for cell in header]
        has_sku = any("sku" in cell.lower() for cell in header_text)
        has_location = any(
            ("库位" in cell) or ("location" in cell.lower()) for cell in header_text
        )
        if not has_sku or not has_location:
            raise AutomationError(
                "库存 Excel 表头不符合预期（缺少 SKU 或库位列）："
                + " | ".join(header_text[:12])[:200]
            )
        data_rows = 0
        for row in rows:
            if any(cell not in (None, "") for cell in row):
                data_rows += 1
        if data_rows < 1:
            raise AutomationError("库存 Excel 没有数据行")
        return {"rows": data_rows, "sheet": sheet.title}
    finally:
        workbook.close()


class WmsInventoryExportAutomation:
    def __init__(self, settings: Settings, config: AutomationConfig) -> None:
        self.settings = settings
        self.config = config
        self.task_center = ExportTaskCenter(settings, config)

    async def run(
        self,
        progress: ProgressCallback,
        *,
        headless: bool = True,
        wms_url: str = DEFAULT_WMS_STOCK_URL,
        inventory_url: str | None = None,
    ) -> InventoryExportResult:
        warnings: list[str] = []
        try:
            connection = resolve_inventory_connection(self.settings, inventory_url)
        except InventoryConfigError as exc:
            raise AutomationError(str(exc)) from exc
        client = InventoryApiClient(connection)
        await progress("inventory_preflight", f"内库接口：{connection.url}")
        try:
            initial = await asyncio.to_thread(client.get_current_inventory)
        except InventoryApiError as exc:
            raise AutomationError(self._preflight_error(exc)) from exc
        await progress(
            "inventory_preflight_ok",
            f"内库接口可用：仓库 {initial.warehouse} · 版本 {initial.revision}"
            + (f" · {initial.rows} 行" if initial.rows is not None else ""),
        )

        run_dir = self.settings.downloads_dir / "inventory-runs" / uuid.uuid4().hex
        run_dir.mkdir(parents=True, exist_ok=True)
        temp_path: Path | None = None
        success = False
        try:
            async with open_browser_context(
                self.settings,
                headless=headless,
                downloads_dir=run_dir,
                cleanup_warnings=warnings,
            ) as context:
                page = await first_page(context)
                await self._open_inventory_page(page, progress, wms_url)
                await progress("inventory_task_snapshot", "已记录导出前任务中心，准备导出库存。")
                before = await self.task_center.snapshot(page, include_empty=True)
                await progress("inventory_export_submit", "正在提交「按筛选范围」库存导出。")
                await self._submit_export(page)
                task = await self.task_center.wait_until_downloadable(
                    page,
                    {item.key for item in before},
                    progress,
                    filename_prefix=INVENTORY_PREFIX,
                    unique_new=True,
                    timeout_ms=INVENTORY_TASK_WAIT_MS,
                    detect_errors=True,
                )
                await progress("inventory_downloading", f"库存导出已就绪，正在下载 {task.filename}")
                temp_path = await self.task_center.download(
                    page, task, warnings=warnings, target_dir=run_dir
                )

            await progress("inventory_validating", f"正在校验库存 Excel：{temp_path.name}")
            details = await asyncio.to_thread(validate_inventory_workbook, temp_path)
            rows = int(details["rows"])
            await progress("inventory_validated", f"库存 Excel 校验通过：{details['sheet']}，{rows} 行")
            await progress("inventory_uploading", f"开始上传内库（当前版本 {initial.revision}）。")
            receipt = await self._upload_with_reconciliation(
                client, progress, temp_path, rows, initial
            )
            summary = self._summary_text(receipt, rows)
            await progress("inventory_uploaded", f"上传成功：{summary}")
            success = True
            return InventoryExportResult(
                message=f"内库库存文件更新完成：{summary}",
                warehouse=receipt.warehouse,
                revision=receipt.revision,
                rows=receipt.rows if receipt.rows is not None else rows,
                sku_count=receipt.sku_count,
                location_count=receipt.location_count,
                total_stock=receipt.total_stock,
                imported_at=receipt.imported_at,
                task_filename=temp_path.name if temp_path else None,
                completed_at=datetime.now().astimezone().isoformat(),
                warnings=warnings,
            )
        finally:
            if success:
                # Upload succeeded: no local inventory file is retained.
                if temp_path:
                    temp_path.unlink(missing_ok=True)
                shutil.rmtree(run_dir, ignore_errors=True)
            else:
                # Keep the failed temp directory for inspection; cleanup rules can
                # remove it later.  Never delete a file that may be needed to check
                # whether an upload actually happened.
                pass

    @staticmethod
    def _preflight_error(exc: InventoryApiError) -> str:
        if exc.status == 404:
            return "内库上传接口返回 404：目标环境可能尚未部署新版接口，或上传地址配置错误"
        if exc.status in (401, 403):
            return f"内库接口鉴权失败（HTTP {exc.status}）：请检查 INVENTORY_UPLOAD_TOKEN / secrets 配置"
        if exc.status == 503:
            return f"内库接口暂不可用（HTTP 503）：{exc}"
        return f"内库接口不可用：{exc}"

    async def _open_inventory_page(self, page: Page, progress: ProgressCallback, wms_url: str) -> None:
        await progress("inventory_navigating", f"正在打开 WMS 库存页：{wms_url}")
        await page.goto(wms_url, wait_until="domcontentloaded", timeout=self.config.timeouts_ms.navigation)
        tab = page.locator(".el-tabs__item").filter(has_text="按库位查询").first
        try:
            await tab.wait_for(state="visible", timeout=20_000)
        except PlaywrightTimeoutError as exc:
            try:
                title = await page.title()
            except Exception:
                title = ""
            raise InventoryAuthError(
                f"WMS 未登录或库存页面未就绪（{page.url}，{title}）。请在本机重新登录 WMS 后重试。"
            ) from exc
        await page.wait_for_timeout(1000)
        await tab.click(timeout=self.config.timeouts_ms.action)
        await wait_for_loading(
            page, self.config.selectors.loading_mask, 60_000, "库存页面加载遮罩超时。"
        )
        export_button = page.locator('button:has-text("导出")').filter(has_text=re.compile(r"^\s*导出\s*$")).first
        try:
            await export_button.wait_for(state="visible", timeout=30_000)
        except PlaywrightTimeoutError as exc:
            raise AutomationError("库存页未出现「导出」按钮，页面结构可能已变化。") from exc
        await page.wait_for_timeout(1500)

    async def _submit_export(self, page: Page) -> None:
        export_button = page.locator('button:has-text("导出")').filter(has_text=re.compile(r"^\s*导出\s*$")).first
        if await export_button.count() != 1 or not await export_button.is_enabled():
            raise AutomationError("库存页「导出」按钮不可用或无法唯一定位。")
        await export_button.click(timeout=self.config.timeouts_ms.action)
        menu = page.locator("li.ak-dropdown-item").filter(has_text=re.compile(r"^\s*按筛选范围\s*$")).first
        try:
            await menu.wait_for(state="visible", timeout=self.config.timeouts_ms.dialog)
        except PlaywrightTimeoutError as exc:
            raise AutomationError("导出菜单中未出现「按筛选范围」。") from exc
        await menu.click(timeout=self.config.timeouts_ms.action)

    async def _upload_with_reconciliation(
        self,
        client: InventoryApiClient,
        progress: ProgressCallback,
        path: Path,
        expected_rows: int,
        initial: InventorySummary,
    ) -> InventoryReceipt:
        summary = initial
        base_revision = initial.revision
        for attempt in range(1, UPLOAD_MAX_CONFLICT_RETRIES + 1):
            try:
                return await asyncio.to_thread(client.upload_inventory, path, summary.revision)
            except InventoryApiError as exc:
                if exc.status == 409:
                    await progress("inventory_conflict", f"内库版本冲突，重新读取版本后重试（第 {attempt} 次）。")
                    summary = await asyncio.to_thread(client.get_current_inventory)
                    continue
                if exc.status == 429:
                    await progress("inventory_busy", "内库正在处理另一份上传，等待 30 秒后重试。")
                    await asyncio.sleep(RATE_LIMIT_RETRY_SECONDS)
                    summary = await asyncio.to_thread(client.get_current_inventory)
                    continue
                if exc.status in (400, 413):
                    raise AutomationError(f"内库拒绝库存文件（HTTP {exc.status}）：{exc}") from exc
                if exc.status in (401, 403):
                    raise AutomationError(
                        f"内库上传鉴权失败（HTTP {exc.status}）：请检查上传密钥。"
                    ) from exc
                if exc.status == 404:
                    raise AutomationError("内库上传接口不存在（HTTP 404），请检查上传地址。") from exc
                if exc.status == 0 or exc.status >= 500:
                    reconciled = await self._reconcile(client, base_revision, expected_rows)
                    if reconciled:
                        await progress(
                            "inventory_reconciled",
                            "上传响应异常，但内库版本已更新，按上传成功处理。",
                        )
                        return reconciled
                    raise AutomationError(f"内库上传失败（HTTP {exc.status or '网络'}）：{exc}") from exc
                raise AutomationError(f"内库上传失败（HTTP {exc.status}）：{exc}") from exc
        raise AutomationError("内库库存版本连续冲突，请稍后重试。")

    async def _reconcile(
        self, client: InventoryApiClient, base_revision: int, expected_rows: int
    ) -> InventoryReceipt | None:
        try:
            summary = await asyncio.to_thread(client.get_current_inventory)
        except InventoryApiError:
            return None
        rows_match = summary.rows is None or summary.rows == expected_rows
        if summary.revision > base_revision and rows_match:
            return InventoryReceipt(
                ok=True,
                warehouse=summary.warehouse,
                revision=summary.revision,
                rows=summary.rows,
                sku_count=summary.sku_count,
                location_count=summary.location_count,
                total_stock=summary.total_stock,
                imported_at=summary.imported_at,
                imported_by=summary.imported_by,
            )
        return None

    @staticmethod
    def _summary_text(receipt: InventoryReceipt, rows: int) -> str:
        parts = [
            f"仓库 {receipt.warehouse}",
            f"版本 {receipt.revision}",
            f"{receipt.rows if receipt.rows is not None else rows} 行",
        ]
        if receipt.sku_count is not None:
            parts.append(f"{receipt.sku_count} SKU")
        if receipt.location_count is not None:
            parts.append(f"{receipt.location_count} 库位")
        if receipt.total_stock is not None:
            parts.append(f"总库存 {receipt.total_stock}")
        return " · ".join(parts)
