# 打印流程：按波次定位 → 选择打印模板 → 捕获预览 → 生成单波 PDF → 有序合并。
# 并发发生在同一任务的独立页面；节点 PDF 检查点支持失败续跑，合并须等待全部齐全。
from __future__ import annotations

import asyncio
import io
import os
import re
import shutil
import tempfile
import hashlib
import json
from uuid import uuid4
from pypdf import PdfReader
from dataclasses import dataclass
from datetime import date, datetime
from pathlib import Path
from typing import Literal
from urllib.parse import urlsplit

from playwright.async_api import (
    BrowserContext,
    Dialog,
    Frame,
    Locator,
    Page,
    TimeoutError as PlaywrightTimeoutError,
)

from app.automation.common import (
    AutomationError,
    ProgressCallback,
    WAVE_NO_PATTERN,
    first_page,
    normalize_wave_nos,
    open_browser_context,
    record_cleanup_warning,
    run_cleanup,
    resolve_headless,
    wait_for_input_value,
    wait_for_loading,
)
from app.automation.pdf_centering import PdfCenteringError, center_pdf_visible_content
from app.automation.wave_pending import PendingWaveCatalog, WaveNotFoundError
from app.core.config import AutomationConfig, Settings


MERGED_FILENAME_PREFIX = "Paper合并"
PDF_CSS_DIMENSIONS = {
    "A4": (793.7, 1122.5),
    "Letter": (816.0, 1056.0),
}

_PRINT_INTERCEPT_SCRIPT = r"""
(() => {
  window.__wmsPrintRequested = false;
  const markPrintRequested = () => {
    window.__wmsPrintRequested = true;
  };
  try {
    Object.defineProperty(window, 'print', {
      configurable: true,
      writable: true,
      value: markPrintRequested,
    });
  } catch (_) {
    window.print = markPrintRequested;
  }
})();
"""


@dataclass(slots=True)
class WavePrintResult:
    mode: Literal["print_waves"]
    wave_nos: list[str]
    failed_wave_nos: list[str]
    warnings: list[str]
    printed_files: list[str]
    merged_file: str
    current_url: str
    message: str
    completed_at: str
    merged_single_file: str | None = None
    merged_mixed_file: str | None = None


class QpdfMerger:
    """Merge already-rendered PDFs without loading their contents into Python."""

    def __init__(self, binary: str | None = None) -> None:
        common_locations = (Path("/opt/homebrew/bin/qpdf"), Path("/usr/local/bin/qpdf"))
        self.binary = binary or shutil.which("qpdf") or next(
            (str(path) for path in common_locations if path.is_file()),
            None,
        )

    # 按输入顺序构建 qpdf 参数数组，不通过 shell 解释文件路径。
    def build_command(self, inputs: list[Path], output: Path) -> list[str]:
        if not self.binary:
            raise AutomationError(
                "未找到 qpdf，无法合并波次 PDF。请先安装 qpdf 后重试。"
            )
        return [
            self.binary,
            "--empty",
            "--pages",
            *(str(path) for path in inputs),
            "--",
            str(output),
        ]

    async def merge(self, inputs: list[Path], output: Path) -> None:
        # qpdf 成功退出仍需核对总页数；只有源 PDF 全部存在且页数守恒才发布合并文件。
        if not inputs:
            raise AutomationError("没有可合并的波次 PDF。")
        for path in inputs:
            _validate_pdf(path, label=f"波次文件 {path.name}")
        try:
            page_counts = [len(PdfReader(path).pages) for path in inputs]
            expected_pages = sum(page_counts)
        except Exception as exc:
            raise AutomationError(f"源 PDF 无法完整读取：{exc}") from exc
        if not all(page_counts):
            raise AutomationError("源 PDF 包含空文件，不能合并。")

        output.parent.mkdir(parents=True, exist_ok=True)
        descriptor, temporary_name = tempfile.mkstemp(
            prefix=f".{output.stem}.",
            suffix=".pdf",
            dir=output.parent,
        )
        os.close(descriptor)
        temporary = Path(temporary_name)
        temporary.unlink(missing_ok=True)

        try:
            process = await asyncio.create_subprocess_exec(
                *self.build_command(inputs, temporary),
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.PIPE,
            )
            try:
                _, stderr = await asyncio.wait_for(process.communicate(), timeout=120)
            except TimeoutError as exc:
                process.kill()
                await process.communicate()
                raise AutomationError("qpdf 合并超过 120 秒，已停止等待。") from exc
            if process.returncode != 0:
                detail = stderr.decode("utf-8", errors="replace").strip()
                raise AutomationError(f"qpdf 合并失败：{detail or '未知错误'}")
            _validate_pdf(temporary, label="合并文件")
            if len(PdfReader(temporary).pages) != expected_pages:
                raise AutomationError("合并 PDF 页数与源文件总页数不一致，未发布文件。")
            os.replace(temporary, output)
        finally:
            try:
                temporary.unlink(missing_ok=True)
            except OSError as exc:
                record_cleanup_warning("清理 PDF 合并临时文件", exc)


def browser_label(headless: bool) -> str:
    return "无头" if headless else "有头"


class WmsWavePrintAutomation:
    """Print explicitly supplied pending waves and merge their PDFs in input order."""

    def __init__(
        self,
        settings: Settings,
        config: AutomationConfig,
        merger: QpdfMerger | None = None,
    ) -> None:
        self.settings = settings
        self.config = config
        self.pending_waves = PendingWaveCatalog(config)
        self.merger = merger or QpdfMerger()

    async def run(
        self,
        progress: ProgressCallback,
        *,
        wave_nos: list[str],
        headless: bool | None = None,
        completed_files: dict[str, dict[str, str]] | None = None,
        wave_kinds: dict[str, str] | None = None,
        max_concurrent: int | None = None,
    ) -> WavePrintResult:
        selected = self._validate_request(wave_nos)
        kinds = self._validated_wave_kinds(selected, wave_kinds)
        effective_headless = resolve_headless(self.settings, headless)
        browser_label = "无头" if effective_headless else "有头"
        merged_output_name = Path(_dated_merge_filename()).stem + '-' + uuid4().hex[:12] + '.pdf'
        reusable = self._reusable_files(selected, completed_files or {})
        if completed_files:
            await progress("resume_print", f"已验证可复用 {len(reusable)}/{len(selected)} 个 PDF；其余节点将重新打印，WMS 可能记录为重打。")
        if len(reusable) == len(selected):
            return await self._finish_print(progress, selected, [reusable[w] for w in selected], merged_output_name, "", [], kinds)
        await progress(
            "launching",
            f"正在以{browser_label}模式启动专用浏览器；将使用最多 "
            f"{self.config.wave_printing.max_concurrent_waves} 个独立页面并行打印 "
            f"{len(selected)} 个波次，并按输入顺序合并为 "
            f"{merged_output_name}。",
        )

        cleanup_warnings: list[str] = []
        async with open_browser_context(
            self.settings,
            headless=effective_headless,
            cleanup_warnings=cleanup_warnings,
        ) as context:
            result = await self._run_selected(
                context,
                progress,
                selected,
                merged_output_name,
                reusable,
                kinds,
                max_concurrent,
            )
        result.warnings.extend(cleanup_warnings)
        return result

    async def capture(
        self,
        progress: ProgressCallback,
        *,
        wave_nos: list[str],
        headless: bool | None = None,
        max_concurrent: int | None = None,
    ) -> dict[str, bytes]:
        """Print summaries for a small batch and return PDFs without writing files.

        Label preparation only needs the summary bytes for SKU/location parsing.
        It deliberately skips checkpoints, centering and qpdf merging.
        """
        selected = self._validate_request(wave_nos)
        effective_headless = resolve_headless(self.settings, headless)
        concurrency = min(
            len(selected),
            max(1, min(
                max_concurrent or self.config.wave_printing.max_concurrent_waves,
                self.config.wave_printing.max_concurrent_waves,
            )),
        )
        await progress(
            "summary_capture_start",
            f"正在以{browser_label(effective_headless)}模式并行捕获 {len(selected)} 个汇总拣货单，"
            f"最多 {concurrency} 并发；PDF 只保存在内存中。",
        )
        output: dict[str, bytes] = {}
        cleanup_warnings: list[str] = []
        async with open_browser_context(
            self.settings,
            headless=effective_headless,
            cleanup_warnings=cleanup_warnings,
        ) as context:
            await context.add_init_script(script=_PRINT_INTERCEPT_SCRIPT)
            control_page = await first_page(context)
            pages = [control_page]
            for _ in range(1, concurrency):
                pages.append(await context.new_page())
            for batch_start in range(0, len(selected), concurrency):
                batch = selected[batch_start:batch_start + concurrency]
                async def run_page(index: int, page: Page, wave_no: str):
                    sequence = batch_start + index + 1
                    await progress(
                        "locating_wave",
                        f"第 {sequence}/{len(selected)} 个：正在查找波次 {wave_no} 的汇总拣货单。",
                    )
                    return await self._print_wave(
                        page, progress, wave_no, sequence, len(selected), None
                    )
                batch_pages = pages[:len(batch)]
                results = await asyncio.gather(
                    *(run_page(i, page, wave) for i, (page, wave) in enumerate(zip(batch_pages, batch, strict=True))),
                    return_exceptions=True,
                )
                for wave, result in zip(batch, results, strict=True):
                    if isinstance(result, BaseException):
                        raise AutomationError(
                            f"波次 {wave} 汇总拣货单捕获失败：{result}"
                        ) from result
                    if not isinstance(result, bytes):
                        raise AutomationError(f"波次 {wave} 汇总拣货单没有返回内存 PDF。")
                    output[wave] = result
        for warning in cleanup_warnings:
            await progress("summary_cleanup_warning", warning)
        return output

    def _reusable_files(self, selected: list[str], files: dict[str, dict[str, str]]) -> dict[str, Path]:
        # 重试只复用目录、PDF 结构、页数和 SHA256 都匹配的节点文件；文件名相同
        # 不代表内容仍可靠，缺失或变化的文件必须重新打印而不是从合并结果中省略。
        reusable = {}
        for wave in selected:
            entry = files.get(wave)
            if not entry:
                continue
            try:
                path = Path(entry["path"])
                if path.resolve().parent != self.settings.outputs_dir.resolve():
                    continue
                _validate_pdf(path, label=wave)
                if not len(PdfReader(path).pages):
                    continue
                if hashlib.sha256(path.read_bytes()).hexdigest() == entry["sha256"]:
                    reusable[wave] = path
            except Exception:
                # Missing/corrupt artifacts require a new print, never a silent omission.
                continue
        return reusable

    async def _finish_print(self, progress, wave_nos, files, name, url, warnings, wave_kinds=None):
        merged_file = self.settings.outputs_dir / name
        await progress("merging_pdfs", f"全部 {len(files)} 个波次 PDF 已就绪，正在按原顺序合并。")
        await self.merger.merge(files, merged_file)
        await progress("merged_pdf_saved", f"合并完成：{merged_file}")
        single_file, mixed_file = await self._merge_variants(
            progress, wave_nos, files, merged_file, wave_kinds or {}, warnings
        )
        variant_note = ""
        if single_file or mixed_file:
            variant_note = "；已生成" + ("单件" if single_file else "") + (
                "/" if single_file and mixed_file else ""
            ) + ("混件" if mixed_file else "") + "合并版本"
        return WavePrintResult(mode="print_waves", wave_nos=wave_nos, failed_wave_nos=[],
                               warnings=warnings, printed_files=[str(p) for p in files],
                               merged_file=str(merged_file), current_url=url,
                               merged_single_file=single_file, merged_mixed_file=mixed_file,
                               message=f"已完成 {len(files)}/{len(wave_nos)} 个波次并合并为 {name}{variant_note}。",
                               completed_at=datetime.now().astimezone().isoformat())

    async def _merge_variants(self, progress, wave_nos, files, merged_file, wave_kinds, warnings):
        """按打印前确认的 paper/mix 分类生成额外合并版本；未知分类不拆。"""
        if not wave_kinds:
            return None, None
        variants: dict[str, str] = {}
        for kind, label in (("paper", "单件"), ("mix", "混件")):
            inputs = [
                path for wave, path in zip(wave_nos, files, strict=True)
                if wave_kinds.get(wave) == kind
            ]
            if not inputs:
                continue
            output = merged_file.with_name(f"{merged_file.stem}-{label}.pdf")
            try:
                await progress("merging_variants", f"正在生成{label}合并版本：{output.name}。")
                await self.merger.merge(inputs, output)
                variants[kind] = str(output)
                await progress("variant_merged", f"{label}合并版本已保存：{output.name}。")
            except Exception as exc:
                warnings.append(f"{label}合并版本生成失败：{exc}。已保留全量合并文件，可重试任务。")
                await progress("variant_merge_failed", f"{label}合并版本生成失败：{exc}")
        return variants.get("paper"), variants.get("mix")

    # 归一化并校验波次清单，保留首次出现顺序供最终 PDF 合并。
    def _validate_request(
        self,
        wave_nos: list[str],
    ) -> list[str]:
        printing = self.config.wave_printing
        selected = normalize_wave_nos(wave_nos)
        for wave_no in selected:
            if not WAVE_NO_PATTERN.fullmatch(wave_no):
                raise AutomationError(f"波次号格式异常：{wave_no}")
        if not selected:
            raise AutomationError("请至少输入一个波次号。")
        if len(selected) > printing.max_selected_waves:
            raise AutomationError(
                f"一次最多打印 {printing.max_selected_waves} 个不同波次。"
            )
        return selected

    def _validated_wave_kinds(
        self, selected: list[str], wave_kinds: dict[str, str] | None
    ) -> dict[str, str]:
        if not wave_kinds:
            return {}
        kinds = dict(wave_kinds)
        if set(kinds) != set(selected):
            raise AutomationError("波次分类必须覆盖本次打印的全部波次。")
        if any(kind not in {"paper", "mix"} for kind in kinds.values()):
            raise AutomationError("波次分类只能为单件或混件。")
        return kinds

    async def _run_selected(
        self,
        context: BrowserContext,
        progress: ProgressCallback,
        wave_nos: list[str],
        merged_output_name: str,
        reusable: dict[str, Path] | None = None,
        wave_kinds: dict[str, str] | None = None,
        max_concurrent: int | None = None,
    ) -> WavePrintResult:
        # WMS may capture window.print while its own scripts initialize. Install
        # the interceptor before opening print-center pages, then verify it again
        # immediately before clicking Print in _trigger_print_request().
        await context.add_init_script(script=_PRINT_INTERCEPT_SCRIPT)
        control_page = await first_page(context)
        output_dir = self.settings.outputs_dir  # 打印 PDF 保存在项目内部 outputs/
        output_dir.mkdir(parents=True, exist_ok=True)
        total = len(wave_nos)
        concurrency = min(
            total,
            max(1, min(max_concurrent or self.config.wave_printing.max_concurrent_waves,
                       self.config.wave_printing.max_concurrent_waves)),
        )
        pages = [control_page]
        for _ in range(1, concurrency):
            pages.append(await context.new_page())

        await progress(
            "parallel_start",
            f"已锁定 {total} 个待打印波次，将使用最多 "
            f"{concurrency} 个独立页面分批并行处理；"
            "合并顺序仍与输入顺序一致。",
        )

        printed_by_index: list[Path | None] = [(reusable or {}).get(w) for w in wave_nos]
        # 结果按输入索引存放，不按并行完成先后追加；合并 PDF 必须保持波次表顺序。
        failed_wave_nos: list[str] = []
        warnings: list[str] = []

        for batch_start in range(0, total, concurrency):
            batch = wave_nos[batch_start:batch_start + concurrency]
            batch_number = batch_start // concurrency + 1
            batch_count = (total + concurrency - 1) // concurrency
            await progress(
                "print_batch_start",
                f"正在打印第 {batch_number}/{batch_count} 批，共 {len(batch)} 个波次："
                + "、".join(batch),
            )

            async def run_page(
                slot_index: int,
                page: Page,
                wave_no: str,
            ) -> Path:
                sequence = batch_start + slot_index + 1
                if printed_by_index[sequence - 1] is not None:
                    return printed_by_index[sequence - 1]
                await progress(
                    "locating_wave",
                    f"第 {sequence}/{total} 个：正在“"
                    f"{self.config.wave_printing.wave_tab_text}”列表中查找波次 "
                    f"{wave_no}。",
                )
                printed_file = await self._print_wave(
                    page,
                    progress,
                    wave_no,
                    sequence,
                    total,
                    output_dir,
                )
                # Save an immutable validated artifact before this page completes,
                # so another failing page cannot lose the successful checkpoint.
                _validate_pdf(printed_file, label=wave_no)
                if not len(PdfReader(printed_file).pages):
                    raise AutomationError(f"波次 {wave_no} PDF 没有页面")
                checkpoint = output_dir / f"打印节点-{wave_no}-{uuid4().hex}.pdf"
                content = printed_file.read_bytes()
                checkpoint.write_bytes(content)
                await progress("print_checkpoint", json.dumps({"wave_no": wave_no, "path": str(checkpoint),
                               "sha256": hashlib.sha256(content).hexdigest()}))
                await progress(
                    "wave_pdf_saved",
                    f"第 {sequence}/{total} 个：波次 {wave_no} "
                    f"已保存为 {printed_file.name}。",
                )
                return printed_file

            results = await asyncio.gather(
                # 收齐本批所有页面的结果后再判断错误，保住其他已成功页面的检查点。
                *(
                    run_page(index, page, wave_no)
                    for index, (page, wave_no) in enumerate(
                        zip(pages[:len(batch)], batch, strict=True)
                    )
                ),
                return_exceptions=True,
            )
            fatal_failures: list[tuple[str, BaseException]] = []
            for slot_index, (wave_no, result) in enumerate(
                zip(batch, results, strict=True)
            ):
                if isinstance(result, Path):
                    printed_by_index[batch_start + slot_index] = result
                    continue
                if isinstance(result, WaveNotFoundError):
                    failed_wave_nos.append(wave_no)
                    warnings.append(str(result))
                    await progress(
                        "wave_not_found",
                        f"波次 {wave_no} 在当前“"
                        f"{self.config.wave_printing.wave_tab_text}”列表中不可见，"
                        "已跳过并继续下一批指定波次。",
                    )
                    continue
                if isinstance(result, BaseException):
                    fatal_failures.append((wave_no, result))
                else:
                    fatal_failures.append(
                        (wave_no, RuntimeError(f"未知打印结果：{result!r}"))
                    )

            if fatal_failures:
                failure_text = "；".join(
                    f"{wave_no}：{error}" for wave_no, error in fatal_failures
                )
                completed_count = sum(path is not None for path in printed_by_index)
                raise AutomationError(
                    f"已完成 {completed_count}/{total} 个波次 PDF；"
                    "当前并行批次出现非“波次未找到”错误，"
                    f"后续批次已停止。失败：{failure_text}"
                ) from fatal_failures[0][1]

        printed_files = [path for path in printed_by_index if path is not None]
        printed_wave_nos = [
            wave_no
            for wave_no, path in zip(wave_nos, printed_by_index, strict=True)
            if path is not None
        ]

        if len(printed_files) != total:
            raise AutomationError(
                f"仅完成 {len(printed_files)}/{total} 个波次 PDF；缺少：{'、'.join(failed_wave_nos)}。已保留完成节点，请重试任务。"
            )

        merged_file = output_dir / merged_output_name
        await progress(
            "merging_pdfs",
            f"全部 {len(printed_files)} 个波次 PDF 已生成，正在按输入顺序合并。",
        )
        await self.merger.merge(printed_files, merged_file)
        await progress(
            "merged_pdf_saved",
            f"合并完成：{merged_file}",
        )
        single_file, mixed_file = await self._merge_variants(
            progress, printed_wave_nos, printed_files, merged_file, wave_kinds or {}, warnings
        )
        variant_note = ""
        if single_file or mixed_file:
            variant_note = "；并生成" + ("单件" if single_file else "") + (
                "/" if single_file and mixed_file else ""
            ) + ("混件" if mixed_file else "") + "合并版本"
        return WavePrintResult(
            mode="print_waves",
            wave_nos=printed_wave_nos,
            failed_wave_nos=failed_wave_nos,
            warnings=warnings,
            printed_files=[str(path) for path in printed_files],
            merged_file=str(merged_file),
            current_url=control_page.url,
            merged_single_file=single_file,
            merged_mixed_file=mixed_file,
            message=(
                f"已保存 {len(printed_files)}/{len(wave_nos)} 个波次的"
                f"“一件代发汇总拣货单”，并合并为 {merged_file.name}{variant_note}。"
                + (
                    " 未找到：" + "、".join(failed_wave_nos)
                    if failed_wave_nos
                    else ""
                )
            ),
            completed_at=datetime.now().astimezone().isoformat(),
        )

    async def _print_wave(
        self,
        control_page: Page,
        progress: ProgressCallback,
        wave_no: str,
        sequence: int,
        total: int,
        output_dir: Path | None,
    ) -> Path | bytes:
        selected_rows = await self.pending_waves.locate_wave(
            control_page,
            wave_no,
            progress,
            label=f"打印波次 {sequence}/{total}",
            tab_text=self.config.wave_printing.wave_tab_text,
        )
        selectors = self.config.wave_printing.selectors
        timeout = self.config.wave_printing.timeouts_ms.action

        more_button = _exact_text_locator(
            selected_rows.locator(selectors.more_button),
            "更多",
        )
        if await more_button.count() != 1 or not await more_button.is_enabled():
            raise AutomationError(f"波次 {wave_no} 的“更多”按钮无法唯一定位或不可用。")
        await more_button.click(timeout=timeout)

        menu_item = _exact_text_locator(
            control_page.locator(selectors.print_summary_item),
            "打印汇总拣货单",
        )
        try:
            await menu_item.wait_for(state="visible", timeout=timeout)
        except PlaywrightTimeoutError as exc:
            raise AutomationError(
                f"波次 {wave_no} 的“更多”菜单中未出现“打印汇总拣货单”。"
            ) from exc
        if await menu_item.count() != 1:
            raise AutomationError(
                f"波次 {wave_no} 出现多个“打印汇总拣货单”选项，已停止操作。"
            )

        await progress(
            "opening_print_center",
            f"第 {sequence}/{total} 个：正在打开波次 {wave_no} 的打印中心。",
        )
        observed_pages: list[Page] = []
        request_diagnostics: list[dict[str, object]] = []

        def remember_page(page: Page) -> None:
            observed_pages.append(page)

        def remember_response(response) -> None:
            parts = urlsplit(response.url)
            if parts.hostname == "wms.xlwms.com" and len(request_diagnostics) < 30:
                request_diagnostics.append(
                    {
                        "kind": "response",
                        "status": response.status,
                        "method": response.request.method,
                        "path": parts.path,
                        "resourceType": response.request.resource_type,
                    }
                )

        def remember_request_failure(request) -> None:
            parts = urlsplit(request.url)
            if parts.hostname == "wms.xlwms.com" and len(request_diagnostics) < 30:
                request_diagnostics.append(
                    {
                        "kind": "requestFailed",
                        "method": request.method,
                        "path": parts.path,
                        "resourceType": request.resource_type,
                        "failure": request.failure,
                    }
                )

        # 只监听当前工作页打开的 popup。并行打印时若监听
        # BrowserContext.page，一路任务可能会误拿另一路的打印中心。
        control_page.on("popup", remember_page)
        control_page.on("response", remember_response)
        control_page.on("requestfailed", remember_request_failure)
        native_dialogs: list[tuple[str, bool]] = []

        async def handle_native_dialog(dialog: Dialog) -> None:
            accepted = _is_reprint_prompt(dialog.message, wave_no)
            native_dialogs.append((dialog.message, accepted))
            if accepted:
                await dialog.accept()
            else:
                await dialog.dismiss()

        control_page.on("dialog", handle_native_dialog)
        previous_url = control_page.url
        try:
            await menu_item.click(timeout=timeout)
            await asyncio.sleep(0.1)
            unexpected_dialogs = [
                message for message, accepted in native_dialogs if not accepted
            ]
            if unexpected_dialogs:
                raise AutomationError(
                    "打开打印中心时出现了非预期浏览器提示，已取消该提示并停止操作："
                    + "；".join(unexpected_dialogs)
                )
            reprint_confirmed = any(accepted for _, accepted in native_dialogs)
            if not reprint_confirmed:
                reprint_confirmed = await self._confirm_dom_reprint_prompt(
                    control_page,
                    wave_no,
                )
            if reprint_confirmed:
                await progress(
                    "reprint_confirmed",
                    f"波次 {wave_no} 已打印过拣货单；已按指引确认再次打印。",
                )
            print_page, print_surface = await self._wait_for_print_center(
                control_page,
                observed_pages,
                previous_url,
                request_diagnostics,
            )
        finally:
            control_page.remove_listener("popup", remember_page)
            control_page.remove_listener("response", remember_response)
            control_page.remove_listener("requestfailed", remember_request_failure)
            control_page.remove_listener("dialog", handle_native_dialog)

        try:
            template_input = await self._select_template(
                print_surface,
                progress,
                wave_no,
            )
            await self._trigger_print_request(
                print_page,
                print_surface,
                template_input,
                progress,
                wave_no,
            )
            if output_dir is None:
                return await self._render_pdf_bytes(print_page, wave_no, progress)
            output = output_dir / f"{wave_no}.pdf"
            await self._save_pdf(print_page, wave_no, output)
            return output
        finally:
            if print_page is not control_page:
                await run_cleanup(print_page.close, f"关闭波次 {wave_no} 打印页面")

    async def _confirm_dom_reprint_prompt(self, page: Page, wave_no: str) -> bool:
        selectors = self.config.wave_printing.selectors
        dialogs = page.locator(selectors.reprint_dialog)
        try:
            await dialogs.first.wait_for(state="visible", timeout=1200)
        except PlaywrightTimeoutError:
            return False

        matching: list[Locator] = []
        unexpected_reprint_prompts: list[str] = []
        for index in range(await dialogs.count()):
            dialog = dialogs.nth(index)
            if not await dialog.is_visible():
                continue
            message = (await dialog.inner_text()).strip()
            if _is_reprint_prompt(message, wave_no):
                matching.append(dialog)
            elif "已打印过拣货单" in message:
                unexpected_reprint_prompts.append(message)

        if unexpected_reprint_prompts:
            raise AutomationError(
                "出现了与当前波次不匹配的重复打印提示，已停止操作。"
            )
        if not matching:
            return False
        if len(matching) != 1:
            raise AutomationError("重复打印确认框不唯一，已停止操作。")

        confirm_button = _exact_text_locator(
            matching[0].locator(selectors.reprint_confirm_buttons),
            "确定",
        )
        if await confirm_button.count() != 1 or not await confirm_button.is_enabled():
            raise AutomationError("重复打印确认框的“确定”按钮无法唯一定位或不可用。")
        await confirm_button.click(timeout=self.config.wave_printing.timeouts_ms.action)
        return True

    async def _wait_for_print_center(
        self,
        control_page: Page,
        observed_pages: list[Page],
        previous_url: str,
        request_diagnostics: list[dict[str, object]],
    ) -> tuple[Page, Page | Frame]:
        cfg = self.config.wave_printing
        loop = asyncio.get_running_loop()
        deadline = loop.time() + cfg.timeouts_ms.print_center / 1000

        while loop.time() < deadline:
            candidates = _print_candidate_pages(
                control_page,
                observed_pages,
            )
            for candidate in reversed(candidates):
                if candidate.is_closed():
                    continue
                for surface in [candidate, *candidate.frames]:
                    container = surface.locator(
                        cfg.selectors.print_template_container
                    )
                    if await container.count() == 1 and await container.is_visible():
                        await wait_for_loading(
                            surface,
                            cfg.selectors.loading_mask,
                            cfg.timeouts_ms.render,
                            "打印中心加载超时，仍检测到处理遮罩。",
                        )
                        return candidate, surface
            await asyncio.sleep(0.15)

        current_url = control_page.url
        detail = (
            f"当前页面仍为 {current_url}"
            if current_url == previous_url
            else f"已跳转到 {current_url}，但未找到打印模板控件"
        )
        diagnostics = await self._describe_print_candidates(
            _print_candidate_pages(
                control_page,
                observed_pages,
            )
        )
        raise AutomationError(
            f"打开打印中心超时：{detail}。受限结构诊断：{diagnostics}；"
            f"点击后请求诊断：{request_diagnostics}"
        )

    @staticmethod
    async def _describe_print_candidates(pages: list[Page]) -> list[dict[str, object]]:
        diagnostics: list[dict[str, object]] = []
        for page in pages:
            if page.is_closed():
                continue
            try:
                frame_details: list[dict[str, object]] = []
                for frame in page.frames:
                    details = await frame.evaluate(
                        r"""
                    () => {
                      const compact = value => (value || '').replace(/\s+/g, ' ').trim();
                      const nodes = Array.from(document.querySelectorAll('body *'));
                      return {
                        url: location.href,
                        title: document.title,
                        templateNodes: nodes
                          .filter(node => compact(node.textContent) === '打印模板')
                          .slice(0, 8)
                          .map(node => ({
                            tag: node.tagName,
                            className: String(node.className || ''),
                            parentClass: String(node.parentElement?.className || ''),
                          })),
                        readonlyInputs: Array.from(document.querySelectorAll('input[readonly]'))
                          .slice(0, 12)
                          .map(input => ({
                            value: input.value,
                            className: input.className,
                            parentText: compact(input.parentElement?.parentElement?.textContent).slice(0, 80),
                          })),
                        printButtons: Array.from(document.querySelectorAll('button'))
                          .filter(button => compact(button.textContent) === '打印')
                          .slice(0, 8)
                          .map(button => ({
                            className: button.className,
                            parentClass: String(button.parentElement?.className || ''),
                          })),
                        relevantMessages: nodes
                          .filter(node => node.children.length === 0)
                          .map(node => ({
                            text: compact(node.textContent),
                            className: String(node.className || ''),
                          }))
                          .filter(item => item.text && /(打印|失败|错误|异常|权限|请选择|error)/i.test(item.text))
                          .slice(0, 20),
                      };
                    }
                    """
                    )
                    frame_details.append(details)
                diagnostics.append(
                    {
                        "closed": False,
                        "pageUrl": page.url,
                        "frames": frame_details,
                    }
                )
            except Exception as exc:
                diagnostics.append({"error": str(exc)})
        return diagnostics

    async def _select_template(
        self,
        page: Page | Frame,
        progress: ProgressCallback,
        wave_no: str,
    ) -> Locator:
        cfg = self.config.wave_printing
        selectors = cfg.selectors
        container = page.locator(selectors.print_template_container)
        if await container.count() != 1:
            raise AutomationError("打印中心的“打印模板”区域不唯一，已停止操作。")
        template_input = container.locator(selectors.print_template_input)
        if await template_input.count() != 1:
            raise AutomationError("无法唯一定位打印模板下拉框，已停止操作。")

        expected = cfg.template_name
        current = (await template_input.input_value()).strip()
        if current != expected:
            await template_input.click(timeout=cfg.timeouts_ms.action)
            dropdown = page.locator(selectors.template_dropdown)
            try:
                await dropdown.wait_for(
                    state="visible",
                    timeout=cfg.timeouts_ms.action,
                )
            except PlaywrightTimeoutError as exc:
                raise AutomationError("点击打印模板后未出现下拉选项。") from exc
            option = _exact_text_locator(
                dropdown.locator(selectors.template_option),
                expected,
            )
            if await option.count() != 1:
                raise AutomationError(
                    f"无法唯一选择打印模板“{expected}”，已停止操作。"
                )
            await option.click(timeout=cfg.timeouts_ms.action)
            current = await wait_for_input_value(
                template_input, expected, cfg.timeouts_ms.action
            )
        if current != expected:
            raise AutomationError(
                f"打印模板校验失败：当前为“{current or '空'}”，要求“{expected}”。"
            )
        await progress(
            "print_template_verified",
            f"波次 {wave_no} 已确认打印模板：{expected}。",
        )
        return template_input

    async def _trigger_print_request(
        self,
        page: Page,
        surface: Page | Frame,
        template_input: Locator,
        progress: ProgressCallback,
        wave_no: str,
    ) -> None:
        cfg = self.config.wave_printing
        intercepted_frames = 0
        for frame in page.frames:
            try:
                await frame.evaluate(_PRINT_INTERCEPT_SCRIPT)
                intercepted_frames += 1
            except Exception:
                continue
        if not intercepted_frames:
            raise AutomationError("无法安全拦截浏览器打印请求，未点击“打印”。")

        print_candidates = _exact_text_locator(
            surface.locator(cfg.selectors.print_button),
            "打印",
        )
        print_button = await self._locate_template_print_button(
            template_input,
            print_candidates,
            cfg.timeouts_ms.render,
        )
        await progress(
            "triggering_print",
            f"波次 {wave_no}：模板已确认，正在触发打印。",
        )
        await print_button.click(timeout=cfg.timeouts_ms.action)
        await wait_for_loading(
            surface,
            cfg.selectors.loading_mask,
            cfg.timeouts_ms.render,
            "打印中心加载超时，仍检测到处理遮罩。",
        )

        loop = asyncio.get_running_loop()
        deadline = loop.time() + min(cfg.timeouts_ms.render / 1000, 2)
        while loop.time() < deadline:
            for frame in page.frames:
                try:
                    if await frame.evaluate("Boolean(window.__wmsPrintRequested)"):
                        return
                except Exception:
                    continue
            await asyncio.sleep(0.1)
        raise AutomationError(
            "点击“打印”后未捕获到页面的打印请求，未生成 PDF。"
        )

    @staticmethod
    async def _locate_template_print_button(
        template_input: Locator,
        candidates: Locator,
        timeout_ms: int,
    ) -> Locator:
        candidate_count = await candidates.count()
        if candidate_count == 1:
            candidate = candidates.first
            loop = asyncio.get_running_loop()
            deadline = loop.time() + timeout_ms / 1000
            while loop.time() < deadline:
                if await candidate.is_visible() and await candidate.is_enabled():
                    return candidate
                await asyncio.sleep(0.15)
            raise AutomationError(
                "打印中心唯一的“打印”按钮在等待数据渲染后仍不可用，已停止操作。"
            )

        input_box = await template_input.bounding_box()
        if input_box is None:
            raise AutomationError("无法读取打印模板下拉框的位置，已停止操作。")

        input_right = input_box["x"] + input_box["width"]
        input_center_y = input_box["y"] + input_box["height"] / 2
        vertical_tolerance = max(40, input_box["height"] * 2.5)
        matching_indexes: list[int] = []
        for index in range(candidate_count):
            candidate = candidates.nth(index)
            if not await candidate.is_visible() or not await candidate.is_enabled():
                continue
            box = await candidate.bounding_box()
            if box is None:
                continue
            center_y = box["y"] + box["height"] / 2
            if (
                box["x"] >= input_right
                and abs(center_y - input_center_y) <= vertical_tolerance
            ):
                matching_indexes.append(index)

        if len(matching_indexes) != 1:
            raise AutomationError(
                "无法唯一定位打印模板下拉框右侧的“打印”按钮，已停止操作。"
                f"（页面同名按钮 {candidate_count} 个，同区域候选 "
                f"{len(matching_indexes)} 个）。"
            )
        return candidates.nth(matching_indexes[0])

    async def _render_pdf_bytes(self, page: Page, wave_no: str, progress: ProgressCallback) -> bytes:
        # Same preview verification as _save_pdf, but no temp file/centering.
        print_snapshot = await self._capture_print_preview(page)
        snapshot_html = str(print_snapshot.get("html") or "")
        snapshot_text = str(print_snapshot.get("text") or "")
        if len(snapshot_html) < 200 or not print_snapshot.get("previewVerified"):
            raise AutomationError(f"未能唯一提取波次 {wave_no} 的打印预览，未生成 PDF。")
        if wave_no not in snapshot_text:
            raise AutomationError(f"打印预览不包含当前波次号 {wave_no}，未生成 PDF。")
        try:
            content_width = float(print_snapshot["logicalPageWidth"])
            content_height = float(print_snapshot["logicalPageHeight"])
        except (KeyError, TypeError, ValueError) as exc:
            raise AutomationError("打印预览缺少有效的逻辑页面尺寸。") from exc
        if content_width <= 0 or content_height <= 0:
            raise AutomationError("打印预览的逻辑页面尺寸无效。")
        scale, pdf_margins = _fit_content_to_paper(
            content_width, content_height, self.config.wave_printing.pdf_format
        )
        render_page = await page.context.new_page()
        try:
            await render_page.set_content(
                snapshot_html,
                wait_until="networkidle",
                timeout=self.config.wave_printing.timeouts_ms.render,
            )
            await render_page.emulate_media(media="print")
            content = await render_page.pdf(
                format=self.config.wave_printing.pdf_format,
                scale=scale,
                print_background=True,
                prefer_css_page_size=False,
                margin=pdf_margins,
            )
        finally:
            await run_cleanup(render_page.close, f"关闭波次 {wave_no} 汇总 PDF 渲染页面")
        if len(content) < 5_000 or not content.startswith(b"%PDF"):
            raise AutomationError(f"波次 {wave_no} 汇总 PDF 内容无效。")
        if len(PdfReader(io.BytesIO(content)).pages) == 0:
            raise AutomationError(f"波次 {wave_no} 汇总 PDF 没有页面。")
        await progress("summary_captured", f"波次 {wave_no} 汇总 PDF 已捕获到内存。")
        return content

    async def _save_pdf(
        self,
        page: Page,
        wave_no: str,
        output: Path,
    ) -> None:
        # 验证预览属于当前波次后，在独立页面渲染 PDF，不操作系统打印对话框。
        # 临时 PDF 完成结构校验和内容居中后才替换输出文件；finally 只负责资源清理。
        output.parent.mkdir(parents=True, exist_ok=True)
        descriptor, temporary_name = tempfile.mkstemp(
            prefix=f".{output.stem}.",
            suffix=".pdf",
            dir=output.parent,
        )
        os.close(descriptor)
        temporary = Path(temporary_name)
        render_page: Page | None = None
        try:
            print_snapshot = await self._capture_print_preview(page)
            snapshot_html = str(print_snapshot.get("html") or "")
            snapshot_text = str(print_snapshot.get("text") or "")
            preview_verified = bool(print_snapshot.get("previewVerified"))
            if len(snapshot_html) < 200 or not preview_verified:
                raise AutomationError(
                    f"未能唯一提取波次 {wave_no} 的打印预览，未生成 PDF。"
                )
            if wave_no not in snapshot_text:
                raise AutomationError(
                    f"打印预览不包含当前波次号 {wave_no}，未生成 PDF。"
                )

            render_page = await page.context.new_page()
            await render_page.set_content(
                snapshot_html,
                wait_until="networkidle",
                timeout=self.config.wave_printing.timeouts_ms.render,
            )
            await render_page.emulate_media(media="print")
            try:
                content_width = float(print_snapshot["logicalPageWidth"])
                content_height = float(print_snapshot["logicalPageHeight"])
            except (KeyError, TypeError, ValueError) as exc:
                raise AutomationError("打印预览缺少有效的逻辑页面尺寸。") from exc
            if content_width <= 0 or content_height <= 0:
                raise AutomationError("打印预览的逻辑页面尺寸无效。")
            scale, pdf_margins = _fit_content_to_paper(
                content_width,
                content_height,
                self.config.wave_printing.pdf_format,
            )
            await render_page.pdf(
                path=str(temporary),
                format=self.config.wave_printing.pdf_format,
                scale=scale,
                print_background=True,
                prefer_css_page_size=False,
                margin=pdf_margins,
            )
            _validate_pdf(
                temporary,
                label=f"波次文件 {output.name}",
                minimum_size=5_000,
            )
            try:
                await asyncio.to_thread(center_pdf_visible_content, temporary)
            except PdfCenteringError as exc:
                raise AutomationError(
                    f"波次 {wave_no} 的 PDF 实际内容居中失败，未保存该文件。"
                ) from exc
            _validate_pdf(
                temporary,
                label=f"居中后的波次文件 {output.name}",
                minimum_size=5_000,
            )
            os.replace(temporary, output)
        except AutomationError:
            raise
        except Exception as exc:
            raise AutomationError(
                "浏览器未能直接生成 PDF。未操作系统打印弹窗；"
                "可改用无头模式重试，或检查打印中心页面结构。"
            ) from exc
        finally:
            if render_page is not None:
                await run_cleanup(render_page.close, f"关闭波次 {wave_no} PDF 渲染页面")
            try:
                temporary.unlink(missing_ok=True)
            except OSError as exc:
                record_cleanup_warning(f"清理波次 {wave_no} PDF 临时文件", exc)

    @staticmethod
    # 提取可验证的预览 HTML 和逻辑纸张尺寸，供独立渲染页面使用。
    async def _capture_print_preview(page: Page) -> dict[str, object]:
        snapshot = await page.evaluate(
            r"""
            () => {
              const compact = value => (value || '').replace(/\s+/g, ' ').trim();
              const anchorNodes = Array.from(document.querySelectorAll('body *'))
                .filter(node => (
                  node.children.length === 0 &&
                  /Pick List/i.test(compact(node.textContent))
                ));
              const candidates = [];
              for (const anchorNode of anchorNodes) {
                let current = anchorNode;
                while (current && current !== document.body) {
                  const text = compact(current.innerText);
                  const rect = current.getBoundingClientRect();
                  if (
                    /(Pick List|汇总拣货单)/i.test(text) &&
                    /\bSKU\b/i.test(text) &&
                    rect.width >= 400 &&
                    Math.max(current.scrollHeight, rect.height) >= 300
                  ) {
                    candidates.push(current);
                    break;
                  }
                  current = current.parentElement;
                }
              }
              const uniqueCandidates = [...new Set(candidates)];
              if (uniqueCandidates.length !== 1) {
                return {
                  html: '', text: '',
                  logicalPageWidth: 0, logicalPageHeight: 0,
                  previewVerified: false,
                };
              }

              let target = uniqueCandidates[0];
              const logicalPageRect = target.getBoundingClientRect();
              const logicalPageWidth = Math.max(
                target.scrollWidth,
                logicalPageRect.width
              );
              const logicalPageHeight = Math.max(
                target.scrollHeight,
                logicalPageRect.height
              );
              const firstPageMarker = compact(target.innerText).match(/\b1\/(\d+)\b/);
              const totalPages = firstPageMarker ? Number(firstPageMarker[1]) : 1;
              if (totalPages > 1) {
                let current = target.parentElement;
                let multiPageRoot = null;
                while (current && current !== document.body) {
                  const pageMarkers = Array.from(current.querySelectorAll('*'))
                    .filter(node => node.children.length === 0)
                    .map(node => compact(node.textContent))
                    .filter(text => /^\d+\/\d+$/.test(text));
                  const distinctMarkers = new Set(pageMarkers);
                  if (
                    distinctMarkers.size >= totalPages &&
                    distinctMarkers.has(`${totalPages}/${totalPages}`)
                  ) {
                    multiPageRoot = current;
                    break;
                  }
                  current = current.parentElement;
                }
                if (!multiPageRoot) {
                  return {
                    html: '', text: '',
                    logicalPageWidth: 0, logicalPageHeight: 0,
                    previewVerified: false,
                  };
                }
                target = multiPageRoot;
              }
              const clone = target.cloneNode(true);
              const sourceCanvases = Array.from(target.querySelectorAll('canvas'));
              const clonedCanvases = Array.from(clone.querySelectorAll('canvas'));
              sourceCanvases.forEach((canvas, index) => {
                const clonedCanvas = clonedCanvases[index];
                if (!clonedCanvas) return;
                try {
                  const image = document.createElement('img');
                  for (const attribute of canvas.attributes) {
                    image.setAttribute(attribute.name, attribute.value);
                  }
                  image.src = canvas.toDataURL('image/png');
                  image.width = canvas.width;
                  image.height = canvas.height;
                  clonedCanvas.replaceWith(image);
                } catch (_) {}
              });
              clone.setAttribute('data-wms-print-root', 'true');

              const head = document.head.cloneNode(true);
              head.querySelectorAll('script').forEach(script => script.remove());
              const base = document.createElement('base');
              base.href = document.baseURI;
              head.prepend(base);
              const reset = document.createElement('style');
              reset.textContent = `
                html, body {
                  margin: 0 !important;
                  padding: 0 !important;
                  overflow: visible !important;
                  background: #fff !important;
                }
                [data-wms-print-root="true"] {
                  display: block !important;
                  position: static !important;
                  inset: auto !important;
                  margin: 0 !important;
                  width: ${logicalPageWidth}px !important;
                  transform: none !important;
                  max-width: none !important;
                  max-height: none !important;
                  overflow: visible !important;
                  background: #fff !important;
                  box-shadow: none !important;
                }
                [data-wms-print-root="true"] * {
                  box-shadow: none !important;
                }
              `;
              head.appendChild(reset);
              return {
                html: '<!doctype html><html>' + head.outerHTML +
                  '<body>' + clone.outerHTML + '</body></html>',
                text: compact(target.innerText),
                logicalPageWidth,
                logicalPageHeight,
                previewVerified: true,
              };
            }
            """
        )
        if not isinstance(snapshot, dict):
            return {
                "html": "",
                "text": "",
                "logicalPageWidth": 0,
                "logicalPageHeight": 0,
                "previewVerified": False,
            }
        return snapshot


def _print_candidate_pages(
    control_page: Page,
    observed_pages: list[Page],
) -> list[Page]:
    """Return only this worker's page and popups, preserving page isolation."""
    candidates: list[Page] = []
    for page in [control_page, *observed_pages]:
        if page not in candidates:
            candidates.append(page)
    return candidates


def _exact_text_locator(locator: Locator, text: str) -> Locator:
    return locator.filter(has_text=re.compile(rf"^\s*{re.escape(text)}\s*$"))


def _dated_merge_filename(run_date: date | None = None) -> str:
    effective_date = run_date or datetime.now().astimezone().date()
    return f"{MERGED_FILENAME_PREFIX}_{effective_date.isoformat()}.pdf"


def _fit_content_to_paper(
    content_width: float,
    content_height: float,
    paper_format: Literal["A4", "Letter"],
    *,
    safety_ratio: float = 0.95,
) -> tuple[float, dict[str, str]]:
    """Scale one logical page to fit and center it within the selected paper."""
    paper_width, paper_height = PDF_CSS_DIMENSIONS[paper_format]
    fitted_scale = min(
        2.0,
        paper_width / max(content_width, 1),
        paper_height / max(content_height, 1),
    )
    scale = max(0.1, fitted_scale * safety_ratio)
    horizontal_margin = max(0.0, (paper_width - content_width * scale) / 2)
    vertical_margin = max(0.0, (paper_height - content_height * scale) / 2)
    return scale, {
        "top": f"{vertical_margin:.2f}px",
        "right": f"{horizontal_margin:.2f}px",
        "bottom": f"{vertical_margin:.2f}px",
        "left": f"{horizontal_margin:.2f}px",
    }


def _is_reprint_prompt(message: str, wave_no: str) -> bool:
    compact = re.sub(r"\s+", "", message)
    return bool(
        re.search(
            rf"波次号{re.escape(wave_no)}已打印过拣货单[，,]?是否确认打印[？?]?",
            compact,
        )
    )


# 文件存在、大小和 PDF 标记是基础检查；调用方还会按流程校验页数。
def _validate_pdf(path: Path, *, label: str, minimum_size: int = 100) -> None:
    if not path.is_file() or path.stat().st_size < minimum_size:
        raise AutomationError(f"{label}不存在或内容为空。")
    with path.open("rb") as handle:
        if handle.read(5) != b"%PDF-":
            raise AutomationError(f"{label}不是有效的 PDF 文件。")
