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
from app.automation.wave_pending import PendingWaveCatalog, WaveListNotReadyError
from app.automation.wms_wave_print import (
    WmsWavePrintAutomation,
    _exact_text_locator,
)
from app.core.config import AutomationConfig, Settings
from app.services.label_memory import LabelMemoryLimitError, LabelMemoryStore


LABEL_PAGE_WIDTH_PT = 100 / 25.4 * 72
LABEL_PAGE_HEIGHT_PT = 150 / 25.4 * 72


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
        memory_store: LabelMemoryStore | None = None,
    ) -> None:
        self.settings = settings
        self.config = config
        self.summary = summary_automation or WmsWavePrintAutomation(settings, config)
        self.catalog = PendingWaveCatalog(config)
        self.memory_store = memory_store or LabelMemoryStore()
        self._render_lock = asyncio.Lock()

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
            LABEL_PAGE_WIDTH_PT, LABEL_PAGE_HEIGHT_PT,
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
            # Sequential single-page fetch: concurrent workers loading the same
            # VXE table can race on rendering and produce false empty reads.
            pages = [await first_page(context)]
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
                f"面单批次：{len(label_items)} 个波次使用单页面顺序获取面单。",
            )
            await asyncio.gather(*(worker(page) for page in pages))

        compose_sem = asyncio.Semaphore(2)
        results: dict[str, dict[str, object]] = {}
        insert_queue: asyncio.Queue = asyncio.Queue()
        insert_futures: dict[str, asyncio.Future] = {}

        async def insert_worker() -> None:
            # Exactly one insertion worker: summary parsing, info-page rendering
            # and PDF insertion are serialized in queue order.
            while True:
                request = await insert_queue.get()
                if request is None:
                    insert_queue.task_done()
                    return
                wave, summary_file, label_file, future = request
                try:
                    if future.done():
                        continue
                    try:
                        result = await self._insert_info_pages(
                            progress, wave, summary_file, label_file
                        )
                        if not future.done():
                            future.set_result(result)
                    except Exception as exc:
                        if not future.done():
                            future.set_exception(exc)
                finally:
                    insert_queue.task_done()

        loop = asyncio.get_running_loop()
        # Enqueue in normalized plan order before starting compose workers.
        for item in normalized:
            wave = str(item["wave_no"])
            kind = str(item["kind"])
            summary_file = summary_files.get(wave)
            if (
                kind in {"hot", "paper"}
                and wave in label_files
                and summary_file is not None
            ):
                future = loop.create_future()
                insert_futures[wave] = future
                await insert_queue.put((wave, summary_file, label_files[wave], future))
        insert_worker_task = asyncio.create_task(insert_worker())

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
                    cover = await self._render_cover_pdf(
                        wave, str(item["channel"]), kind,
                        int(item["orders"]), int(item["skus"]), int(item["picks"]),
                        LABEL_PAGE_WIDTH_PT, LABEL_PAGE_HEIGHT_PT,
                    )
                    if kind in {"hot", "paper"}:
                        info_future = insert_futures.get(wave)
                        if info_future is None:
                            raise AutomationError("信息页插入队列缺少当前波次。")
                        info_file, info_pages = await info_future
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
                future = insert_futures.get(wave)
                if future is not None and not future.done():
                    future.cancel()
                results[wave] = {**item, "status": "failed", "error": str(exc)}

        await progress(
            "label_batch_compose",
            "面单批次：面单已获取，2 并发生成说明页；信息页按队列逐个插入。",
        )
        try:
            await asyncio.gather(*(compose_item(item) for item in normalized))
        finally:
            await insert_queue.put(None)
            await insert_worker_task
        ordered = [results[str(item["wave_no"])] for item in normalized]
        ready = sum(1 for item in ordered if item.get("status") == "ready")
        message = f"面单批次完成：{ready}/{len(ordered)} 个波次准备就绪。"
        await progress("label_batch_done", message)
        return LabelBatchResult(
            mode="print_waves", items=ordered, message=message,
            completed_at=datetime.now().astimezone().isoformat(),
        )

    async def prepare_batch_memory(
        self,
        progress: ProgressCallback,
        *,
        job_id: str,
        items: list[dict[str, object]],
        headless: bool | None = None,
    ) -> LabelBatchResult:
        # Memory-only small batch path. No summary, label or composed PDF is
        # written to outputs/; final insertion happens when the user prints.
        if not items:
            raise AutomationError("面单准备批次为空。")
        if len(items) > 5:
            raise AutomationError("内存模式一次最多准备 5 个波次。")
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

        # Capture labels first.  A label failure is terminal for that wave:
        # there is no point spending time on its summary/info pages afterwards.
        label_pdfs: dict[str, bytes] = {}
        label_errors: dict[str, str] = {}
        async with open_browser_context(
            self.settings, headless=effective_headless
        ) as context:
            # Sequential single-page fetch: two pages opening the same VXE
            # table can race and one can read the empty placeholder before rows
            # render. Corrections > speed for label preparation.
            pages = [await first_page(context)]
            queue = list(normalized)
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
                    # Retry only failures that happen before any WMS side effect.
                    for attempt in range(2):
                        try:
                            label_pdfs[wave] = await self._fetch_label_pdf_bytes_with_context(
                                context, page, progress, wave
                            )
                            break
                        except WaveListNotReadyError as exc:
                            if attempt == 0:
                                await progress(
                                    "label_list_retry",
                                    f"波次 {wave} 列表尚未就绪，等待后重试一次。",
                                )
                                await asyncio.sleep(0.8)
                                continue
                            label_errors[wave] = f"面单获取失败：{exc}"
                            break
                        except Exception as exc:
                            label_errors[wave] = f"面单获取失败：{exc}"
                            break

            await progress(
                "label_batch_fetch",
                f"面单批次：使用单页面顺序获取面单，PDF 只保存在内存中。",
            )
            await asyncio.gather(*(worker(page) for page in pages))

        # If every label failed, fail the batch without opening another browser
        # for summaries (most commonly the pending list is simply empty).
        if not label_pdfs:
            results = [
                {
                    **item,
                    "status": "failed",
                    "error": label_errors.get(
                        str(item["wave_no"]), "面单获取失败：未获取到面单 PDF。"
                    ),
                }
                for item in normalized
            ]
            message = f"面单批次完成：0/{len(results)} 个波次已进入内存，等待打印。"
            await progress("label_batch_done", message)
            return LabelBatchResult(
                mode="print_waves", items=results, message=message,
                completed_at=datetime.now().astimezone().isoformat(),
            )

        # Only fetch summaries for waves whose label PDF is already in hand.
        summary_items = [
            item for item in normalized
            if item["kind"] in {"hot", "paper"}
            and str(item["wave_no"]) in label_pdfs
        ]
        summary_pdfs: dict[str, bytes] = {}
        summary_error: str | None = None
        if summary_items:
            waves = [str(item["wave_no"]) for item in summary_items]
            await progress(
                "label_batch_summary",
                f"面单批次：面单已获取，继续为 {len(waves)} 个爆品/单件波次并行捕获汇总拣货单（最多 3 并发，仅内存）。",
            )
            try:
                summary_pdfs = await self.summary.capture(
                    progress,
                    wave_nos=waves,
                    headless=effective_headless,
                    max_concurrent=3,
                )
            except Exception as exc:
                summary_error = f"汇总拣货单捕获失败：{exc}"
                await progress("label_batch_summary_failed", summary_error)

        results: list[dict[str, object]] = []
        for item in normalized:
            wave = str(item["wave_no"])
            kind = str(item["kind"])
            error = label_errors.get(wave)
            if not error and kind in {"hot", "paper"}:
                if summary_error:
                    error = summary_error
                elif wave not in summary_pdfs:
                    error = "汇总拣货单未返回 PDF。"
            if error:
                results.append({**item, "status": "failed", "error": error})
                continue
            label_pdf = label_pdfs[wave]
            summary_pdf = summary_pdfs.get(wave, b"")
            try:
                label_pages = len(PdfReader(io.BytesIO(label_pdf)).pages)
                evicted = self.memory_store.put(
                    job_id=job_id,
                    wave_no=wave,
                    channel=str(item["channel"]),
                    kind=kind,
                    orders=int(item["orders"]),
                    skus=int(item["skus"]),
                    picks=int(item["picks"]),
                    summary_pdf=summary_pdf,
                    label_pdf=label_pdf,
                    label_pages=label_pages,
                )
            except LabelMemoryLimitError as exc:
                results.append({**item, "status": "failed", "error": str(exc)})
                continue
            results.append({
                **item, "status": "ready", "memory": True,
                "label_pages": label_pages, "info_pages": 0,
                "evicted_waves": evicted, "error": None,
            })

        ready = sum(1 for item in results if item.get("status") == "ready")
        message = f"面单批次完成：{ready}/{len(results)} 个波次已进入内存，等待打印。"
        await progress("label_batch_done", message)
        return LabelBatchResult(
            mode="print_waves", items=results, message=message,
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

    async def _fetch_label_pdf_bytes_with_context(
        self, context, control, progress: ProgressCallback, wave_no: str
    ) -> bytes:
        try:
            rows = await self.catalog.locate_wave(
                control,
                wave_no,
                progress,
                label="面单打印",
                # Labels are normally fetched while waves are still pending.
                tab_text=self.config.wave_picking.pending_tab_text,
            )
        except WaveNotFoundError:
            # A wave may have moved to another status between planning and
            # label preparation. Only fall back after the pending tab was read
            # successfully but did not contain this exact wave.
            await progress(
                "label_tab_fallback",
                f"波次 {wave_no} 不在待拣货列表，改查“全部”波次列表。",
            )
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
        await progress("label_pdf_captured", f"波次 {wave_no} 面单 PDF 已捕获到内存。")
        for popup in popups:
            await run_cleanup(popup.close, f"关闭波次 {wave_no} 面单页面")
        return content

    async def _fetch_label_pdf_with_context(
        self, context, control, progress: ProgressCallback, wave_no: str
    ) -> Path:
        content = await self._fetch_label_pdf_bytes_with_context(
            context, control, progress, wave_no
        )
        output = self.settings.outputs_dir / f"面单-{wave_no}-{uuid4().hex[:8]}.pdf"
        output.parent.mkdir(parents=True, exist_ok=True)
        output.write_bytes(content)
        await progress("label_pdf_saved", f"波次 {wave_no} 面单 PDF 已保存：{output.name}。")
        return output

    @staticmethod
    def _parse_summary_rows(source: Path | bytes) -> list[tuple[str, str, int]]:
        rows: list[tuple[str, str, int]] = []
        stream = io.BytesIO(source) if isinstance(source, bytes) else source
        with pdfplumber.open(stream) as pdf:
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
        width, height = LABEL_PAGE_WIDTH_PT, LABEL_PAGE_HEIGHT_PT
        info_bytes = await self._render_info_pdf(rows, width, height)
        info_reader = PdfReader(io.BytesIO(info_bytes))
        if len(info_reader.pages) != len(rows):
            raise AutomationError("信息页生成数量与汇总明细组数不一致。")
        for page in info_reader.pages:
            page.mediabox.lower_left = (0, 0)
            page.mediabox.upper_right = (width, height)
            page.cropbox.lower_left = (0, 0)
            page.cropbox.upper_right = (width, height)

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

    async def _insert_info_pages_bytes(
        self, wave_no: str, summary_pdf: bytes, label_pdf: bytes
    ) -> tuple[bytes, int]:
        rows = self._parse_summary_rows(summary_pdf)
        reader = PdfReader(io.BytesIO(label_pdf))
        page_count = len(reader.pages)
        total_qty = sum(row[2] for row in rows)
        if total_qty != page_count:
            raise AutomationError(
                f"汇总数量 {total_qty} 与面单页数 {page_count} 不一致，拒绝插页。"
            )
        width, height = LABEL_PAGE_WIDTH_PT, LABEL_PAGE_HEIGHT_PT
        info_bytes = await self._render_info_pdf(rows, width, height)
        info_reader = PdfReader(io.BytesIO(info_bytes))
        if len(info_reader.pages) != len(rows):
            raise AutomationError("信息页生成数量与汇总明细组数不一致。")
        for page in info_reader.pages:
            page.mediabox.lower_left = (0, 0)
            page.mediabox.upper_right = (width, height)
            page.cropbox.lower_left = (0, 0)
            page.cropbox.upper_right = (width, height)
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
        output = io.BytesIO()
        writer.write(output)
        return output.getvalue(), added

    @staticmethod
    def _add_covers_bytes(content_pdf: bytes, cover_pdf: bytes) -> bytes:
        content_reader = PdfReader(io.BytesIO(content_pdf))
        cover_reader = PdfReader(io.BytesIO(cover_pdf))
        if len(cover_reader.pages) != 2:
            raise AutomationError("波次说明页生成失败：页数不为 2。")
        for page in cover_reader.pages:
            page.mediabox.lower_left = (0, 0)
            page.mediabox.upper_right = (LABEL_PAGE_WIDTH_PT, LABEL_PAGE_HEIGHT_PT)
            page.cropbox.lower_left = (0, 0)
            page.cropbox.upper_right = (LABEL_PAGE_WIDTH_PT, LABEL_PAGE_HEIGHT_PT)
        writer = PdfWriter()
        for page in content_reader.pages:
            writer.add_page(page)
        writer.add_page(cover_reader.pages[0])
        writer.add_page(cover_reader.pages[1])
        output = io.BytesIO()
        writer.write(output)
        return output.getvalue()

    async def render_memory(self, item, *, simple: bool) -> bytes:
        """Compose a final PDF from raw in-memory PDFs at print time."""
        async with self._render_lock:
            return await self._render_memory_locked(item, simple=simple)

    async def _render_memory_locked(self, item, *, simple: bool) -> bytes:
        if simple or item.kind not in {"hot", "paper"}:
            content = item.label_pdf
        else:
            if not item.summary_pdf:
                raise AutomationError("缺少汇总拣货单内存数据。")
            content, _ = await self._insert_info_pages_bytes(
                item.wave_no, item.summary_pdf, item.label_pdf
            )
        cover = await self._render_cover_pdf(
            item.wave_no, item.channel, item.kind,
            item.orders, item.skus, item.picks,
            LABEL_PAGE_WIDTH_PT, LABEL_PAGE_HEIGHT_PT,
        )
        return self._add_covers_bytes(content, cover)

    @staticmethod
    async def _render_cover_pdf(
        wave_no: str, channel: str, kind: str, orders: int, skus: int, picks: int,
        width: float, height: float,
    ) -> bytes:
        suffix = html.escape(wave_no[-3:])
        channel_text = html.escape(channel[:6])
        kind_text = html.escape({'hot':'爆品','paper':'单件','multi':'多件','mix':'混件'}.get(kind, kind))
        qr_uri = _qr_data_uri(wave_no)
        print_date = datetime.now().astimezone().strftime("%Y/%m/%d %H:%M")
        section = f"""<section>
<div class="frame"></div><div class="inner">
<div class="kicker-row"><span class="kicker">WAVE INFO</span><span class="header-sep">·</span><span class="print-date">{print_date}</span><span class="header-sep">·</span><span class="wave-no">{html.escape(wave_no)}</span></div>
<div class="top"><div class="suffix">{suffix}</div><div class="qr-frame"><img class="qr" src="{qr_uri}" alt="{html.escape(wave_no)}"></div></div>
<div class="mid"><span class="channel">{channel_text}</span><span class="kind">{kind_text}</span></div>
<div class="metrics"><div class="metric"><span>ORDERS</span><b>{orders}</b></div><div class="metric"><span>SKUs</span><b>{skus}</b></div><div class="metric"><span>PICKS</span><b>{picks}</b></div></div>
</div></section>"""
        document = f"""<!doctype html><html><head><meta charset="utf-8"><style>
@page{{size:{width}pt {height}pt;margin:0}}
*{{box-sizing:border-box}}html,body{{margin:0;padding:0;background:#fff;color:#111;font-family:"PingFang SC","Hiragino Sans GB","Microsoft YaHei",Arial,sans-serif}}
section{{position:relative;width:{width}pt;height:{height}pt;page-break-after:always;overflow:hidden}}
section:last-child{{page-break-after:auto}}
.frame{{position:absolute;inset:10pt;border:1.5pt solid #111}}
.inner{{position:absolute;inset:20pt;display:flex;flex-direction:column}}
.kicker-row{{display:flex;align-items:baseline;gap:3.5pt;margin-bottom:6pt;white-space:nowrap;line-height:1}}
.kicker{{font-size:6.8pt;font-weight:900;letter-spacing:1.8pt;color:#333}}
.header-sep{{font-size:6.2pt;font-weight:900;color:#999;line-height:1}}
.print-date{{font-size:6.2pt;font-weight:700;color:#555;letter-spacing:.1pt;font-variant-numeric:tabular-nums;line-height:1}}
.wave-no{{font-family:Menlo,Consolas,"Courier New",monospace;font-size:6.2pt;font-weight:800;color:#111;letter-spacing:.05pt;line-height:1}}
.top{{display:flex;align-items:center;justify-content:center;gap:22pt}}
.suffix{{font-size:80pt;font-weight:900;line-height:.82;letter-spacing:-1pt;white-space:nowrap}}
.qr-frame{{height:var(--qr-size,55pt);width:var(--qr-size,55pt);flex:0 0 var(--qr-size,55pt);border:1.5pt solid #111;padding:2.5pt;display:grid;place-items:center}}
.qr{{display:block;width:100%;height:100%;object-fit:contain}}
.mid{{display:flex;align-items:center;justify-content:center;gap:8pt;border-top:1pt solid #111;border-bottom:1pt solid #111;padding:8pt 0;margin-top:5pt}}
.channel{{font-size:30pt;font-weight:900;line-height:1;letter-spacing:.3pt;white-space:nowrap}}
.kind{{font-size:20pt;font-weight:900;line-height:1;border:1pt solid #111;border-radius:3pt;padding:2pt 5pt;white-space:nowrap}}
.metrics{{display:grid;grid-template-columns:repeat(3,1fr);margin-top:auto;border-top:1pt solid #111;padding-top:8pt;text-align:center}}
.metric{{border-right:.6pt solid #999;padding:0 2pt}}.metric:last-child{{border-right:0}}
.metric span{{display:block;font-size:7pt;font-weight:900;letter-spacing:.4pt;color:#444}}
.metric b{{display:block;font-size:22pt;line-height:1.05;font-weight:900;margin-top:3pt;font-variant-numeric:tabular-nums;white-space:nowrap}}
</style></head><body>{section}{section}</body></html>"""
        async with async_playwright() as playwright:
            browser = await playwright.chromium.launch(headless=True, channel="chrome")
            try:
                page = await browser.new_page()
                await page.set_content(document, wait_until="load")
                # Make the QR outer frame exactly as tall as the rendered
                # wave-number glyphs, then print at the fixed physical size.
                await page.evaluate("""() => {
                  const el = document.querySelector('.suffix');
                  if (!el) return;
                  const cs = getComputedStyle(el);
                  const canvas = document.createElement('canvas');
                  const ctx = canvas.getContext('2d');
                  ctx.font = cs.fontWeight + ' ' + cs.fontSize + ' ' + cs.fontFamily;
                  const m = ctx.measureText(el.textContent);
                  const px = m.actualBoundingBoxAscent + m.actualBoundingBoxDescent;
                  document.documentElement.style.setProperty('--qr-size', (px * 0.75) + 'pt');
                }""")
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
        for page in cover_reader.pages:
            page.mediabox.lower_left = (0, 0)
            page.mediabox.upper_right = (LABEL_PAGE_WIDTH_PT, LABEL_PAGE_HEIGHT_PT)
            page.cropbox.lower_left = (0, 0)
            page.cropbox.upper_right = (LABEL_PAGE_WIDTH_PT, LABEL_PAGE_HEIGHT_PT)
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
        # This is deliberately only a separator page. SKU/location belong to
        # the source summary and must not be duplicated on the label PDF.
        sections = "<section>NEXT SKU</section>" * len(rows)
        document = f"""<!doctype html><html><head><meta charset="utf-8"><style>
@page{{size:{width}pt {height}pt;margin:0}}
*{{box-sizing:border-box}}body{{margin:0;color:#111;background:#fff;font-family:"PingFang SC","Hiragino Sans GB","Microsoft YaHei",Arial,sans-serif}}
section{{width:{width}pt;height:{height}pt;display:flex;align-items:center;justify-content:center;padding:12pt;text-align:center;page-break-after:always;overflow:hidden;font-size:52pt;font-weight:900;line-height:1;letter-spacing:1pt;white-space:nowrap}}
section:last-child{{page-break-after:auto}}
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
