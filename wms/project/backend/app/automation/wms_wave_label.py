"""Fetch a wave summary + shipping-label PDF and insert NEXT SKU separator pages.

The shipping-label PDF from WMS is in reverse real-label order.  The insertion
index is therefore calculated from the end of the downloaded PDF.
"""
from __future__ import annotations

import asyncio
import base64
import html
import io
from dataclasses import dataclass
from datetime import datetime
from pathlib import Path
from typing import Literal
from uuid import uuid4

import pdfplumber
from pypdf import PdfReader, PdfWriter
from playwright.async_api import async_playwright
import qrcode
from qrcode.constants import ERROR_CORRECT_M

from app.automation.common import (
    AutomationError,
    ProgressCallback,
    WAVE_NO_PATTERN,
    first_page,
    open_browser_context,
    resolve_headless,
    run_cleanup,
)
from app.automation.wave_pending import PendingWaveCatalog, WaveNotFoundError
from app.automation.wms_wave_print import (
    WmsWavePrintAutomation,
    _exact_text_locator,
)
from app.core.config import AutomationConfig, Settings


@dataclass(slots=True)
class LabelPrintResult:
    mode: Literal["print_waves"]
    wave_no: str
    kind: str
    channel: str
    orders: int
    skus: int
    picks: int
    summary_file: str | None
    label_file: str
    simple_file: str
    processed_file: str
    label_pages: int
    info_pages: int
    message: str
    completed_at: str


def _qr_data_uri(value: str) -> str:
    qr = qrcode.QRCode(version=2, error_correction=ERROR_CORRECT_M, box_size=5, border=1)
    qr.add_data(value)
    qr.make(fit=True)
    image = qr.make_image(fill_color="#111111", back_color="#ffffff")
    buffer = io.BytesIO()
    image.save(buffer, format="PNG")
    return "data:image/png;base64," + base64.b64encode(buffer.getvalue()).decode("ascii")


@dataclass(slots=True)
class LabelBatchResult:
    mode: Literal["print_waves"]
    items: list[dict[str, object]]
    message: str
    completed_at: str


class WmsWaveLabelAutomation:
    """One-wave label preparation; summary printing is delegated to the old flow."""

    def __init__(
        self,
        settings: Settings,
        config: AutomationConfig,
        summary_automation: WmsWavePrintAutomation | None = None,
    ) -> None:
        self.settings = settings
        self.config = config
        self.summary = summary_automation or WmsWavePrintAutomation(settings, config)
        self.catalog = PendingWaveCatalog(config)

    async def prepare(
        self,
        progress: ProgressCallback,
        *,
        wave_no: str,
        kind: str,
        channel: str,
        orders: int,
        skus: int,
        picks: int,
        headless: bool | None = None,
    ) -> LabelPrintResult:
        if not WAVE_NO_PATTERN.fullmatch(wave_no):
            raise AutomationError(f"波次号格式异常：{wave_no}")
        if kind not in {"hot", "paper", "multi", "mix"}:
            raise AutomationError("波次分类无效，无法准备面单")
        if not channel:
            raise AutomationError("面单准备缺少渠道名称。")
        effective_headless = resolve_headless(self.settings, headless)
        summary_file: Path | None = None
        if kind in {"hot", "paper"}:
            await progress("label_prepare_start", f"面单准备：波次 {wave_no}（{kind}），先复用汇总拣货单打印。")
            summary_result = await self.summary.run(
                progress,
                wave_nos=[wave_no],
                headless=effective_headless,
            )
            if not summary_result.printed_files:
                raise AutomationError("汇总拣货单打印完成，但没有可用 PDF。")
            summary_file = Path(summary_result.printed_files[0])
            if not summary_file.is_file():
                raise AutomationError("汇总拣货单 PDF 不存在。")
        else:
            await progress(
                "label_prepare_start",
                f"面单准备：波次 {wave_no}（{kind}），按要求只获取面单 PDF，不打印汇总拣货单。",
            )

        label_file = await self._fetch_label_pdf(progress, wave_no, effective_headless)
        label_pages = len(PdfReader(label_file).pages)
        cover_bytes = await self._render_cover_pdf(
            wave_no, channel, kind, orders, skus, picks,
            float(PdfReader(label_file).pages[0].mediabox.width),
            float(PdfReader(label_file).pages[0].mediabox.height),
        )
        info_pages = 0
        if kind in {"hot", "paper"}:
            if summary_file is None:
                raise AutomationError("爆品/单件面单缺少汇总拣货单。")
            info_file, info_pages = await self._insert_info_pages(
                progress, wave_no, summary_file, label_file
            )
            simple_file = self._add_covers(label_file, cover_bytes, wave_no, "无插页")
            processed_file = self._add_covers(info_file, cover_bytes, wave_no, "插页")
        else:
            simple_file = self._add_covers(label_file, cover_bytes, wave_no, "无插页")
            processed_file = simple_file
            await progress(
                "label_insert_skipped",
                f"波次 {wave_no} 为 {kind}，不插 SKU 信息页；仅在末尾生成两张波次说明页。",
            )

        message = f"波次 {wave_no} 面单已准备："
        if summary_file is not None:
            message += "汇总拣货单、"
        message += "面单 PDF"
        if info_pages:
            message += f"，已插入 {info_pages} 张 NEXT SKU 信息页"
        message += "，并在末尾添加两张波次说明页。"
        await progress("label_prepare_done", message)
        return LabelPrintResult(
            mode="print_waves",
            wave_no=wave_no,
            kind=kind,
            channel=channel,
            orders=orders,
            skus=skus,
            picks=picks,
            summary_file=str(summary_file) if summary_file else None,
            label_file=str(label_file),
            simple_file=str(simple_file),
            processed_file=str(processed_file),
            label_pages=label_pages,
            info_pages=info_pages,
            message=message,
            completed_at=datetime.now().astimezone().isoformat(),
        )

    async def prepare_batch(
        self,
        progress: ProgressCallback,
        *,
        items: list[dict[str, object]],
        headless: bool | None = None,
    ) -> LabelBatchResult:
        if not items:
            raise AutomationError("面单准备批次为空。")
        effective_headless = resolve_headless(self.settings, headless)
        normalized: list[dict[str, object]] = []
        seen: set[str] = set()
        for raw in items:
            wave = str(raw.get("wave_no") or "").strip()
            kind = str(raw.get("kind") or "")
            channel = str(raw.get("channel") or "").strip()
            if not wave or wave in seen or not WAVE_NO_PATTERN.fullmatch(wave):
                raise AutomationError(f"面单准备批次波次号无效或重复：{wave}")
            if kind not in {"hot", "paper", "multi", "mix"}:
                raise AutomationError(f"波次 {wave} 分类无效。")
            if not channel:
                raise AutomationError(f"波次 {wave} 缺少渠道名称。")
            try:
                orders = int(raw.get("orders") or 0)
                skus = int(raw.get("skus") or 0)
                picks = int(raw.get("picks") or 0)
            except (TypeError, ValueError) as exc:
                raise AutomationError(f"波次 {wave} 三围数据无效。") from exc
            if min(orders, skus, picks) < 0:
                raise AutomationError(f"波次 {wave} 三围数据无效。")
            normalized.append({
                "wave_no": wave, "kind": kind, "channel": channel,
                "orders": orders, "skus": skus, "picks": picks,
            })
            seen.add(wave)

        summary_files: dict[str, Path] = {}
        summary_items = [item for item in normalized if item["kind"] in {"hot", "paper"}]
        if summary_items:
            waves = [str(item["wave_no"]) for item in summary_items]
            await progress(
                "label_batch_summary",
                f"面单批次：先为 {len(waves)} 个爆品/单件波次并行打印汇总拣货单（最多 3 并发）。",
            )
            summary_result = await self.summary.run(
                progress,
                wave_nos=waves,
                headless=effective_headless,
                max_concurrent=3,
            )
            summary_waves = summary_result.wave_nos or waves
            if len(summary_result.printed_files) != len(summary_waves):
                raise AutomationError("汇总拣货单结果数量与波次数量不一致。")
            summary_files = {
                wave: Path(path)
                for wave, path in zip(summary_waves, summary_result.printed_files, strict=True)
            }

        errors: dict[str, str] = {}
        label_files: dict[str, Path] = {}
        label_items = normalized
        async with open_browser_context(
            self.settings, headless=effective_headless
        ) as context:
            pages = [await first_page(context)]
            if len(label_items) > 1:
                pages.append(await context.new_page())
            queue = list(label_items)
            queue_lock = asyncio.Lock()

            async def next_item():
                async with queue_lock:
                    return queue.pop(0) if queue else None

            async def worker(page):
                while True:
                    item = await next_item()
                    if item is None:
                        return
                    wave = str(item["wave_no"])
                    try:
                        label_files[wave] = await self._fetch_label_pdf_with_context(
                            context, page, progress, wave
                        )
                    except Exception as exc:
                        errors[wave] = f"面单获取失败：{exc}"

            await progress(
                "label_batch_fetch",
                f"面单批次：{len(label_items)} 个波次使用最多 2 个并发页面获取面单。",
            )
            await asyncio.gather(*(worker(page) for page in pages))

        compose_sem = asyncio.Semaphore(2)
        results: dict[str, dict[str, object]] = {}

        async def compose_item(item: dict[str, object]) -> None:
            wave = str(item["wave_no"])
            kind = str(item["kind"])
            if wave in errors or wave not in label_files:
                results[wave] = {
                    **item, "status": "failed",
                    "error": errors.get(wave, "面单 PDF 未获取。"),
                }
                return
            summary_file = summary_files.get(wave)
            if kind in {"hot", "paper"} and summary_file is None:
                results[wave] = {
                    **item, "status": "failed",
                    "error": "缺少汇总拣货单，未生成信息页。",
                }
                return
            try:
                async with compose_sem:
                    label_file = label_files[wave]
                    box = PdfReader(label_file).pages[0].mediabox
                    width, height = float(box.width), float(box.height)
                    cover = await self._render_cover_pdf(
                        wave, str(item["channel"]), kind,
                        int(item["orders"]), int(item["skus"]), int(item["picks"]),
                        width, height,
                    )
                    if kind in {"hot", "paper"}:
                        info_file, info_pages = await self._insert_info_pages(
                            progress, wave, summary_file, label_file
                        )
                        simple_file = self._add_covers(label_file, cover, wave, "无插页")
                        processed_file = self._add_covers(info_file, cover, wave, "插页")
                    else:
                        simple_file = self._add_covers(label_file, cover, wave, "无插页")
                        processed_file = simple_file
                        info_pages = 0
                    results[wave] = {
                        **item, "status": "ready",
                        "summary_file": str(summary_file) if summary_file else None,
                        "label_file": str(label_file),
                        "simple_file": str(simple_file),
                        "processed_file": str(processed_file),
                        "label_pages": len(PdfReader(label_file).pages),
                        "info_pages": info_pages,
                        "error": None,
                    }
            except Exception as exc:
                results[wave] = {**item, "status": "failed", "error": str(exc)}

        await progress("label_batch_compose", "面单批次：面单已获取，开始 2 并发插页和生成说明页。")
        await asyncio.gather(*(compose_item(item) for item in normalized))
        ordered = [results[str(item["wave_no"])] for item in normalized]
        ready = sum(1 for item in ordered if item.get("status") == "ready")
        message = f"面单批次完成：{ready}/{len(ordered)} 个波次准备就绪。"
        await progress("label_batch_done", message)
        return LabelBatchResult(
            mode="print_waves", items=ordered, message=message,
            completed_at=datetime.now().astimezone().isoformat(),
        )

    async def _fetch_label_pdf(
        self, progress: ProgressCallback, wave_no: str, headless: bool
    ) -> Path:
        cleanup_warnings: list[str] = []
        async with open_browser_context(
            self.settings,
            headless=headless,
            cleanup_warnings=cleanup_warnings,
        ) as context:
            page = await first_page(context)
            output = await self._fetch_label_pdf_with_context(
                context, page, progress, wave_no
            )
        for warning in cleanup_warnings:
            await progress("label_cleanup_warning", warning)
        return output

    async def _fetch_label_pdf_with_context(
        self, context, control, progress: ProgressCallback, wave_no: str
    ) -> Path:
        rows = await self.catalog.locate_wave(
            control,
            wave_no,
            progress,
            label="面单打印",
            tab_text=self.config.wave_printing.wave_tab_text,
        )
        selectors = self.config.wave_printing.selectors
        timeout = self.config.wave_printing.timeouts_ms.action
        more = _exact_text_locator(rows.locator(selectors.more_button), "更多")
        if await more.count() != 1 or not await more.is_enabled():
            raise AutomationError(f"波次 {wave_no} 的“更多”按钮无法唯一定位或不可用。")
        await more.click(timeout=timeout)
        menu_item = _exact_text_locator(
            control.locator(selectors.print_summary_item), "查看面单"
        )
        try:
            await menu_item.wait_for(state="visible", timeout=timeout)
        except Exception as exc:
            raise AutomationError(
                f"波次 {wave_no} 的“更多”菜单中未出现“查看面单”。"
            ) from exc
        if await menu_item.count() != 1:
            raise AutomationError(f"波次 {wave_no} 的“查看面单”选项不唯一。")

        pdf_urls: list[str] = []
        popups: list = []

        def remember_response(response) -> None:
            url = response.url
            if ("/merged_pdf/" in url or url.lower().split("?", 1)[0].endswith(".pdf")) and response.status == 200:
                if url not in pdf_urls:
                    pdf_urls.append(url)

        def remember_popup(popup) -> None:
            popups.append(popup)

        control.on("response", remember_response)
        control.on("popup", remember_popup)
        try:
            await menu_item.click(timeout=timeout)
            await progress("label_pdf_opening", f"波次 {wave_no}：正在等待 WMS 面单 PDF。")
            for _ in range(120):
                if pdf_urls:
                    break
                # Only inspect popups opened by this worker page. Scanning the
                # shared context.pages lets a concurrent worker steal another
                # wave's PDF and produces a wrong label file.
                for popup in popups:
                    url = popup.url
                    if url.startswith("http") and (".pdf" in url.lower() or "/merged_pdf/" in url):
                        if url not in pdf_urls:
                            pdf_urls.append(url)
                        break
                await asyncio.sleep(0.25)
        finally:
            control.remove_listener("response", remember_response)
            control.remove_listener("popup", remember_popup)

        if not pdf_urls:
            raise AutomationError(f"波次 {wave_no} 没有返回面单 PDF 地址。")
        response = await context.request.get(pdf_urls[-1], timeout=120000)
        if response.status != 200:
            raise AutomationError(f"面单 PDF 下载失败：HTTP {response.status}")
        content = await response.body()
        if not content.startswith(b"%PDF"):
            raise AutomationError("WMS 返回的面单内容不是 PDF。")
        output = self.settings.outputs_dir / f"面单-{wave_no}-{uuid4().hex[:8]}.pdf"
        output.parent.mkdir(parents=True, exist_ok=True)
        output.write_bytes(content)
        await progress("label_pdf_saved", f"波次 {wave_no} 面单 PDF 已保存：{output.name}。")
        for popup in popups:
            await run_cleanup(popup.close, f"关闭波次 {wave_no} 面单页面")
        return output

    @staticmethod
    def _parse_summary_rows(path: Path) -> list[tuple[str, str, int]]:
        rows: list[tuple[str, str, int]] = []
        with pdfplumber.open(path) as pdf:
            for page in pdf.pages:
                candidate = None
                for table in page.extract_tables():
                    if not table:
                        continue
                    if any(
                        row and len(row) >= 6
                        and str(row[0] or "").strip() in {"NO.", "1"}
                        for row in table
                    ):
                        candidate = table
                        break
                if not candidate:
                    continue
                for row in candidate:
                    if not row or len(row) < 6:
                        continue
                    no = str(row[0] or "").strip()
                    loc = str(row[1] or "").strip()
                    sku = str(row[2] or "").strip()
                    qty_text = str(row[5] or "").strip().replace(",", "")
                    if not no.isdigit():
                        continue
                    try:
                        qty = int(qty_text)
                    except ValueError as exc:
                        raise AutomationError(f"汇总拣货单第 {no} 行数量无法解析：{qty_text}") from exc
                    if not loc or not sku or qty <= 0:
                        raise AutomationError(f"汇总拣货单第 {no} 行库位/SKU/数量不完整。")
                    if rows and int(no) != int(rows[-1][0]) + 1:
                        raise AutomationError("汇总拣货单行号不连续，停止插页。")
                    rows.append((no, loc, sku, qty))  # type: ignore[arg-type]
        if not rows:
            raise AutomationError("汇总拣货单没有解析到任何明细行。")
        return [(loc, sku, qty) for _no, loc, sku, qty in rows]  # type: ignore[misc]

    async def _insert_info_pages(
        self, progress: ProgressCallback, wave_no: str, summary_file: Path, label_file: Path
    ) -> tuple[Path, int]:
        rows = self._parse_summary_rows(summary_file)
        reader = PdfReader(label_file)
        page_count = len(reader.pages)
        total_qty = sum(row[2] for row in rows)
        if total_qty != page_count:
            raise AutomationError(
                f"汇总数量 {total_qty} 与面单页数 {page_count} 不一致，拒绝插页。"
            )
        await progress(
            "label_info_rendering",
            f"波次 {wave_no}：解析到 {len(rows)} 个库位/SKU 组，正在生成 {len(rows)} 张信息页。",
        )
        box = reader.pages[0].mediabox
        width, height = float(box.width), float(box.height)
        info_bytes = await self._render_info_pdf(rows, width, height)
        info_reader = PdfReader(io.BytesIO(info_bytes))
        if len(info_reader.pages) != len(rows):
            raise AutomationError("信息页生成数量与汇总明细组数不一致。")
        for page in info_reader.pages:
            page.mediabox.lower_left = (0, 0)
            page.mediabox.upper_right = (width, height)

        # WMS 面单是倒序：实际第 s 页对应 PDF 索引 page_count-s。
        # 信息页放在该 SKU 组在倒序 PDF 中的最后一个物理页之后；这样
        # 首组（实际第 1 页）的信息页落在正文末尾，符合倒序成品结构。
        insertions_after: dict[int, list[int]] = {}
        actual_start = 1
        for index, row in enumerate(rows):
            after_index = page_count - actual_start
            if after_index < 0 or after_index >= page_count:
                raise AutomationError("面单倒序页码映射越界。")
            insertions_after.setdefault(after_index, []).append(index)
            actual_start += row[2]

        writer = PdfWriter()
        added = 0
        for index, page in enumerate(reader.pages):
            writer.add_page(page)
            for info_index in insertions_after.get(index, []):
                writer.add_page(info_reader.pages[info_index])
                added += 1
        output = self.settings.outputs_dir / f"面单插页-{wave_no}-{uuid4().hex[:8]}.pdf"
        with output.open("wb") as stream:
            writer.write(stream)
        await progress(
            "label_info_inserted",
            f"波次 {wave_no}：已按倒序规则插入 {added} 张信息页，最终 {len(PdfReader(output).pages)} 页。",
        )
        return output, added

    @staticmethod
    async def _render_cover_pdf(
        wave_no: str, channel: str, kind: str, orders: int, skus: int, picks: int,
        width: float, height: float,
    ) -> bytes:
        suffix = html.escape(wave_no[-3:])
        channel_text = html.escape(channel[:6])
        kind_text = html.escape({'hot':'爆品','paper':'单件','multi':'多件','mix':'混件'}.get(kind, kind))
        qr_uri = _qr_data_uri(wave_no)
        # Fixed geometry: no per-wave auto fitting. These sizes accommodate the
        # documented maxima (3 wave digits, 6 channel chars, 3-digit metrics).
        section = """<section>
<div class="wave">%s</div>
<div class="channel">%s</div>
<div class="kind-row"><img class="kind-qr" src="%s" alt="%s"><span class="kind-text">%s</span></div>
<div class="metrics"><div class="metric"><span>ORDERS</span><b>%s</b></div><div class="metric"><span>SKUs</span><b>%s</b></div><div class="metric"><span>PICKS</span><b>%s</b></div></div>
</section>""" % (suffix, channel_text, qr_uri, html.escape(wave_no), kind_text, orders, skus, picks)
        document = f"""<!doctype html><html><head><meta charset="utf-8"><style>
@page{{size:{width}pt {height}pt;margin:0}}
*{{box-sizing:border-box}}body{{margin:0;color:#111;font-family:"PingFang SC","Hiragino Sans GB","Microsoft YaHei",Arial,sans-serif}}
section{{position:relative;width:{width}pt;height:{height}pt;padding:14pt;page-break-after:always;overflow:hidden}}
section:last-child{{page-break-after:auto}}
.wave{{position:absolute;top:10pt;left:14pt;right:14pt;height:170pt;display:flex;align-items:center;justify-content:center;font-size:160pt;font-weight:900;line-height:1;letter-spacing:1pt;white-space:nowrap}}
.channel{{position:absolute;top:184pt;left:14pt;right:14pt;height:68pt;display:flex;align-items:center;justify-content:center;font-size:68pt;font-weight:900;line-height:1;white-space:nowrap;overflow:hidden}}
.kind-row{{position:absolute;top:258pt;left:14pt;right:14pt;height:68pt;display:flex;align-items:center;justify-content:center;gap:10pt;white-space:nowrap;overflow:hidden}}
.kind-qr{{display:block;width:68pt;height:68pt;flex:0 0 68pt;border:0;padding:0}}
.kind-text{{display:block;font-size:68pt;font-weight:900;line-height:1;white-space:nowrap}}
.metrics{{position:absolute;left:14pt;right:14pt;top:342pt;display:flex;justify-content:space-between;gap:8pt;border-top:2pt solid #111;padding-top:16pt;font-size:16pt;font-weight:900}}
.metric{{flex:1;min-width:0;text-align:center}}.metric span{{display:block;letter-spacing:.5pt}}.metric b{{display:block;font-size:32pt;line-height:1.12;font-variant-numeric:tabular-nums;white-space:nowrap}}
</style></head><body>{section}{section}</body></html>"""
        async with async_playwright() as playwright:
            browser = await playwright.chromium.launch(headless=True, channel="chrome")
            try:
                page = await browser.new_page()
                await page.set_content(document, wait_until="load")
                return await page.pdf(
                    print_background=True,
                    prefer_css_page_size=True,
                    margin={"top": "0", "bottom": "0", "left": "0", "right": "0"},
                )
            finally:
                await browser.close()

    def _add_covers(self, content_file: Path, cover_bytes: bytes, wave_no: str, suffix: str) -> Path:
        content_reader = PdfReader(content_file)
        cover_reader = PdfReader(io.BytesIO(cover_bytes))
        if len(cover_reader.pages) != 2:
            raise AutomationError("波次说明页生成失败：页数不为 2。")
        width = float(content_reader.pages[0].mediabox.width)
        height = float(content_reader.pages[0].mediabox.height)
        for page in cover_reader.pages:
            page.mediabox.lower_left = (0, 0)
            page.mediabox.upper_right = (width, height)
        writer = PdfWriter()
        for page in content_reader.pages:
            writer.add_page(page)
        # Two identical wave-info pages, both at the very end.
        writer.add_page(cover_reader.pages[0])
        writer.add_page(cover_reader.pages[1])
        output = self.settings.outputs_dir / f"面单-{wave_no}-{suffix}-{uuid4().hex[:8]}.pdf"
        with output.open("wb") as stream:
            writer.write(stream)
        return output

    @staticmethod
    async def _render_info_pdf(
        rows: list[tuple[str, str, int]], width: float, height: float
    ) -> bytes:
        # Fixed typography and fixed vertical anchors. SKU may use two lines;
        # location is limited to 8 chars by the source format.
        sections = "".join(
            "<section>"
            "<div class='next'>NEXT SKU</div>"
            "<div class='rule rule-next'></div>"
            "<div class='sku'>" + html.escape(sku) + "</div>"
            "<div class='rule rule-sku'></div>"
            "<div class='loc'>" + html.escape(loc) + "</div>"
            "</section>"
            for loc, sku, _qty in rows
        )
        document = f"""<!doctype html><html><head><meta charset="utf-8"><style>
@page{{size:{width}pt {height}pt;margin:0}}
*{{box-sizing:border-box}}body{{margin:0;color:#111;font-family:"PingFang SC","Hiragino Sans GB","Microsoft YaHei",Arial,sans-serif}}
section{{position:relative;width:{width}pt;height:{height}pt;padding:14pt;page-break-after:always;overflow:hidden}}
section:last-child{{page-break-after:auto}}
.next{{position:absolute;left:14pt;right:14pt;top:56pt;height:80pt;display:flex;align-items:center;justify-content:center;font-size:52pt;font-weight:900;line-height:1;letter-spacing:1pt;white-space:nowrap}}
.rule{{position:absolute;left:14pt;right:14pt;height:2pt;background:#111}}
.rule-next{{top:146pt}}
.sku{{position:absolute;left:14pt;right:14pt;top:172pt;height:100pt;display:flex;align-items:center;justify-content:center;text-align:center;font-size:40pt;font-weight:900;line-height:1.12;overflow-wrap:anywhere;word-break:break-all;overflow:hidden}}
.rule-sku{{top:290pt}}
.loc{{position:absolute;left:14pt;right:14pt;top:316pt;height:64pt;display:flex;align-items:center;justify-content:center;font-size:40pt;font-weight:900;line-height:1;font-family:Menlo,Consolas,monospace;white-space:nowrap;overflow:hidden}}
</style></head><body>{sections}</body></html>"""
        async with async_playwright() as playwright:
            browser = await playwright.chromium.launch(headless=True, channel="chrome")
            try:
                page = await browser.new_page()
                await page.set_content(document, wait_until="load")
                return await page.pdf(
                    print_background=True,
                    prefer_css_page_size=True,
                    margin={"top": "0", "bottom": "0", "left": "0", "right": "0"},
                )
            finally:
                await browser.close()
