"""Local custom picking-list PDF generation; never opens or reads WMS."""
from __future__ import annotations

import base64
import html
import io
import json
import re
from dataclasses import dataclass, field
from datetime import datetime
from pathlib import Path
from string import Template

import qrcode
from qrcode.constants import ERROR_CORRECT_M
from playwright.async_api import async_playwright

from app.automation.common import ProgressCallback
from app.automation.wms_wave_print import QpdfMerger, _dated_merge_filename
from uuid import uuid4


_TEMPLATE = Template(r"""<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>$wave_no</title><style>
*{box-sizing:border-box}body{margin:0;color:#000;background:#fff;font-family:"PingFang SC","Hiragino Sans GB","Microsoft YaHei",sans-serif;font-size:16px}
.page{width:8.5in;height:11in;padding:.42in .5in .3in;display:flex;flex-direction:column;break-after:page;page-break-after:always;overflow:hidden}
.page.last{break-after:auto;page-break-after:auto}
.run-head{height:88px;flex:0 0 88px;display:flex;align-items:center;gap:14px;margin-bottom:3px}
.side{flex:0 0 82px;height:82px;display:flex;flex-direction:column;align-items:center;justify-content:center}
.qr{width:82px;height:82px;display:block;image-rendering:pixelated;border:0;padding:0}
.page-side b{font-size:17px;font-weight:900;line-height:1.2}.page-side small{font-size:9px;font-weight:700;margin-top:3px;white-space:nowrap}
.hero{flex:1;min-width:0;height:82px;display:flex;align-items:center}
.hero-main{display:flex;align-items:center;gap:28px;white-space:nowrap}
.hero-title small{display:block;font-size:9px;font-weight:800;line-height:1.2;margin-bottom:2px}
.hero-title b{display:block;font-size:32px;line-height:1;font-weight:900;letter-spacing:.2px}
.hero-wave,.hero-channel,.hero-type b{font-family:Menlo,Consolas,monospace}
.hero-stats{display:flex;flex-direction:column;gap:0;margin-left:4px;line-height:1.05;font-family:"PingFang SC","Hiragino Sans GB","Microsoft YaHei",sans-serif}
.hero-stats span{display:flex;justify-content:space-between;gap:8px;font-size:8px;font-weight:800;white-space:nowrap}
.hero-stats b{font-size:10px;font-weight:900}
table{width:100%;border-collapse:collapse;table-layout:fixed;border:2px solid #000}
col.seq-col{width:8%}col.loc-col{width:33%}col.sku-col{width:29%}col.qty-col{width:15%}col.note-col{width:15%}
th{background:#fff;color:#000;text-align:center;font-size:15px;font-weight:900;padding:6px 7px;border:2px solid #000}
td{padding:5px 7px;border:2px solid #000;background:#fff;color:#000;vertical-align:middle;text-align:center}
.seq{font-size:17px;font-weight:900;text-align:center;font-variant-numeric:tabular-nums}
.loc{font-size:16px;font-weight:800;font-family:Menlo,Consolas,monospace;text-align:left}
.sku{font-size:17px;font-weight:900;text-align:left}
.qty{font-size:20px;font-weight:900;text-align:center;font-variant-numeric:tabular-nums}
.note{text-align:center}
.foot{margin-top:auto;padding-top:3px;display:flex;gap:12px;align-items:baseline;flex-wrap:wrap;font-size:11px;font-weight:700;white-space:nowrap}
.foot b{font-size:12px;font-weight:900}.pager{margin-left:auto}
@page{size:Letter;margin:0}@media print{body{padding:0}tr{break-inside:avoid;page-break-inside:avoid}}
</style></head><body>$pages</body></html>""")

_PAGE_TEMPLATE = Template(r"""<section class="page$last"><header class="run-head">$side<div class="hero"><div class="hero-main"><div class="hero-title"><small>WAVE NO.</small><b class="hero-wave">$wave_no</b></div><div class="hero-title"><small>CHANNEL</small><b class="hero-channel">$channel</b></div><div class="hero-title hero-type"><small>TYPE</small><b>$kind_label</b></div><div class="hero-stats"><span>ORDERS <b>$order_count</b></span><span>SKUs <b>$sku_count</b></span><span>PICKS <b>$pick_qty</b></span></div></div></div></header><table><colgroup><col class="seq-col"><col class="loc-col"><col class="sku-col"><col class="qty-col"><col class="note-col"></colgroup><thead><tr><th>NO.</th><th>LOCATION</th><th>SKU</th><th>QTY</th><th>NOTE</th></tr></thead><tbody>$rows</tbody></table><footer class="foot"><span>WAVE NO.: <b>$wave_no</b></span><span>CHANNEL: <b>$channel</b></span><span>PRINT DATE: <b>$print_date</b></span><span class="pager">PAGE $page_no / $page_count</span></footer></section>""")


@dataclass(slots=True)
class CustomPickResult:
    mode: str
    custom_pick: bool
    files: list[dict[str, object]]
    message: str
    completed_at: str
    elapsed_ms: int
    merged_file: str | None = None
    merged_single_file: str | None = None
    merged_mixed_file: str | None = None
    warnings: list[str] = field(default_factory=list)


def _qr_data_uri(wave_no: str) -> str:
    qr = qrcode.QRCode(version=2, error_correction=ERROR_CORRECT_M, box_size=5, border=2)
    qr.add_data(wave_no)
    qr.make(fit=True)
    image = qr.make_image(fill_color="#111827", back_color="#ffffff")
    buf = io.BytesIO()
    image.save(buf, format="PNG")
    return "data:image/png;base64," + base64.b64encode(buf.getvalue()).decode("ascii")


def _rows_html(rows: list[dict[str, object]], start: int = 0) -> str:
    return "".join(
        "<tr><td class='seq'>" + str(start + i + 1) + "</td><td class='loc'>" + html.escape(str(r.get("loc") or "")) + "</td><td class='sku'>" + html.escape(str(r.get("sku") or "")) + "</td><td class='qty'>" + str(int(r.get("qty") or 0)) + "</td><td class='note'></td></tr>"
        for i, r in enumerate(rows)
    )


def _document_html(item: dict[str, object], print_date: str, qr_uri: str, chunks: list[list[dict[str, object]]], measure: bool = False) -> str:
    wave_no = str(item["wave_no"])
    channel = html.escape(str(item.get("channel") or ""))
    kind = str(item.get("kind") or "mix")
    kind_label = {"paper": "Single", "mix": "Mix", "hot": "Hot", "multi": "Multi"}.get(kind, "Wave")
    order_count = int(item.get("order_count") or 0)
    sku_count = int(item.get("sku_count") or 0)
    pick_qty = int(item.get("pick_qty") or 0)
    if not chunks:
        chunks = [[]]
    page_count = 99 if measure else len(chunks)
    pages = []
    offset = 0
    for pi, chunk in enumerate(chunks):
        body = _rows_html(chunk, offset)
        offset += len(chunk)
        side = ("<div class='side qr-side'><img class='qr' src='" + qr_uri + "' alt='" + html.escape(wave_no) + "'></div>"
                if pi == 0 else "<div class='side page-side'><b>PAGE " + str(pi + 1) + "</b><small>" + str(offset - len(chunk) + 1) + "–" + str(offset) + "</small></div>")
        pages.append(_PAGE_TEMPLATE.substitute(
            last=" last" if pi == len(chunks) - 1 else "",
            side=side, wave_no=html.escape(wave_no), channel=channel,
            kind_label=kind_label, order_count=order_count, sku_count=sku_count,
            pick_qty=pick_qty, rows=body, print_date=print_date,
            page_no=pi + 1, page_count=page_count,
        ))
    template = _TEMPLATE.template
    if measure:
        template = template.replace(
            ".page{width:8.5in;height:11in;padding:.42in .5in .3in;display:flex;flex-direction:column;break-after:page;page-break-after:always;overflow:hidden}",
            ".page{width:8.5in;height:auto;padding:.42in .5in .3in;display:flex;flex-direction:column;overflow:visible}",
        )
    return Template(template).substitute(wave_no=html.escape(wave_no), pages="".join(pages))


def _partition_rows(heights: list[float], available: float) -> list[list[int]]:
    """Greedy sequential pagination by measured row heights."""
    chunks: list[list[int]] = []
    current: list[int] = []
    used = 0.0
    for index, height in enumerate(heights):
        if current and used + height > available:
            chunks.append(current)
            current = []
            used = 0.0
        current.append(index)
        used += height
    if current:
        chunks.append(current)
    return chunks


async def _measure_item(page, item: dict[str, object], print_date: str, qr_uri: str) -> dict[str, object]:
    rows = item.get("rows") or []
    await page.set_content(_document_html(item, print_date, qr_uri, [rows], measure=True), wait_until="load")
    return await page.evaluate("""() => {
      const page = document.querySelector('.page');
      const cs = getComputedStyle(page);
      const contentH = 11 * 96 - parseFloat(cs.paddingTop) - parseFloat(cs.paddingBottom);
      const head = document.querySelector('.run-head').getBoundingClientRect();
      const table = document.querySelector('table');
      const thead = table.tHead.getBoundingClientRect();
      const foot = document.querySelector('.foot').getBoundingClientRect();
      const rows = Array.from(table.tBodies[0].rows).map(r => r.getBoundingClientRect().height);
      return {contentH, headerH: head.height, theadH: thead.height, footH: foot.height, rows};
    }""")


async def generate_custom_pick_pdfs(
    progress: ProgressCallback,
    *,
    items: list[dict[str, object]],
    output_dir: Path,
    job_id: str,
    browser_channel: str | None = None,
    merge_variants: bool = True,
) -> CustomPickResult:
    """Generate one local PDF per wave. No WMS browser/context/URL is used."""
    started = datetime.now()
    output_dir.mkdir(parents=True, exist_ok=True)
    print_date = started.astimezone().strftime("%Y-%m-%d")
    await progress("custom_pick_start", f"自定义拣货单：读取规划数据，本地生成 {len(items)} 份 PDF；不访问 WMS。")
    files: list[dict[str, object]] = []

    async with async_playwright() as playwright:
        launch_options = {"headless": True}
        if browser_channel:
            launch_options["channel"] = browser_channel
        browser = await playwright.chromium.launch(**launch_options)
        try:
            page = await browser.new_page()
            for index, item in enumerate(items, 1):
                wave_no = str(item["wave_no"])
                await progress("custom_pick_wave", f"自定义拣货单 {index}/{len(items)}：波次 {wave_no}，本地测量行高并渲染中。")
                qr_uri = _qr_data_uri(wave_no)
                measurement = await _measure_item(page, item, print_date, qr_uri)
                available = (
                    float(measurement["contentH"])
                    - float(measurement["headerH"])
                    - 3
                    - float(measurement["theadH"])
                    - float(measurement["footH"])
                    - 6
                )
                row_heights = [float(h) for h in measurement["rows"]]
                row_indexes = _partition_rows(row_heights, available)
                source_rows = item.get("rows") or []
                chunks = [[source_rows[i] for i in part] for part in row_indexes]
                document = _document_html(item, print_date, qr_uri, chunks)
                await page.set_content(document, wait_until="load")
                pdf_bytes = await page.pdf(
                    format="Letter", print_background=True,
                    prefer_css_page_size=True,
                    margin={"top": "0", "bottom": "0", "left": "0", "right": "0"},
                )
                safe_wave = re.sub(r"[^A-Za-z0-9_-]", "_", wave_no)
                filename = f"自定义拣货单-{safe_wave}-{job_id[:8]}.pdf"
                target = output_dir / filename
                tmp = target.with_suffix(".tmp")
                tmp.write_bytes(pdf_bytes)
                tmp.replace(target)
                files.append({
                    "wave_no": wave_no,
                    "filename": filename,
                    "channel": str(item.get("channel") or ""),
                    "kind": str(item.get("kind") or ""),
                    "rows": len(source_rows),
                    "pages": len(chunks),
                })
                await progress(
                    "custom_pick_saved",
                    f"波次 {wave_no} 自定义拣货单已生成：{filename}（{len(chunks)} 页，{len(source_rows)} 行，动态分页）",
                )
        finally:
            await browser.close()

    # 复用 WMS 打印的后处理：QpdfMerger、Paper合并_日期-随机后缀命名、单件/混件拆版命名。
    merger = QpdfMerger()
    merged_name = Path(_dated_merge_filename()).stem + '-' + uuid4().hex[:12] + '.pdf'
    merged_path = output_dir / merged_name
    source_paths = [output_dir / str(f["filename"]) for f in files]
    warnings: list[str] = []
    await progress("merging_pdfs", f"自定义拣货单全部 {len(source_paths)} 份已生成，正在按波次顺序合并。")
    await merger.merge(source_paths, merged_path)
    await progress("merged_pdf_saved", f"自定义拣货单合并完成：{merged_path.name}")

    by_wave = {str(item["wave_no"]): str(item.get("kind") or "") for item in items}
    variants: dict[str, str] = {}
    for kind, label in (("paper", "单件"), ("mix", "混件")) if merge_variants else ():
        variant_inputs = [
            path for item, path in zip(items, source_paths, strict=True)
            if by_wave.get(str(item["wave_no"])) == kind
        ]
        if not variant_inputs:
            continue
        variant_path = merged_path.with_name(f"{merged_path.stem}-{label}.pdf")
        try:
            await progress("merging_variants", f"正在生成自定义{label}合并版本：{variant_path.name}。")
            await merger.merge(variant_inputs, variant_path)
            variants[kind] = str(variant_path)
            await progress("variant_merged", f"自定义{label}合并版本已保存：{variant_path.name}。")
        except Exception as exc:
            warnings.append(f"自定义{label}合并版本生成失败：{exc}。已保留全量合并文件，可重试任务。")
            await progress("variant_merge_failed", f"自定义{label}合并版本生成失败：{exc}")

    elapsed_ms = int((datetime.now() - started).total_seconds() * 1000)
    await progress("custom_pick_done", f"自定义拣货单完成：{len(files)} 份 PDF，合并为 {merged_path.name}，本地耗时 {elapsed_ms} ms，全程未访问 WMS。")
    return CustomPickResult(
        mode="print_waves", custom_pick=True, files=files,
        message=f"自定义拣货单完成：{len(files)} 份 PDF，已合并为 {merged_path.name}，本地耗时 {elapsed_ms} ms。",
        completed_at=datetime.now().astimezone().isoformat(), elapsed_ms=elapsed_ms,
        merged_file=str(merged_path),
        merged_single_file=variants.get("paper"),
        merged_mixed_file=variants.get("mix"),
        warnings=warnings,
    )
