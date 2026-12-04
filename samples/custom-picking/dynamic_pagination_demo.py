#!/usr/bin/env python3
"""Sample-only dynamic pagination for the custom picking list.

Measures each rendered table row in Chromium (same Letter width/CSS as the
production sample), then fills pages by actual height. Does not touch the
production custom-pick module.
"""
from __future__ import annotations

import asyncio
import base64
import html
import io
import json
import shutil
import subprocess
from datetime import datetime
from pathlib import Path

import qrcode
from playwright.async_api import async_playwright
from qrcode.constants import ERROR_CORRECT_M

MANIFEST = Path("/tmp/paper-custom-items.json")
OUT_DIR = Path("/tmp/custom-pick-dynamic")
OUT_DIR.mkdir(parents=True, exist_ok=True)
FINAL = Path.home() / "Downloads" / "Paper合并_2026-11-25-自定义拣货单-EN.pdf"

CSS = r"""
*{box-sizing:border-box}
body{margin:0;color:#000;background:#fff;font-family:"PingFang SC","Hiragino Sans GB","Microsoft YaHei",sans-serif;font-size:16px}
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
@page{size:Letter;margin:0}
"""

# Measurement page: same width and styles, auto height so all rows can be measured.
MEASURE_CSS = CSS.replace(".page{width:8.5in;height:11in;padding:.42in .5in .3in;display:flex;flex-direction:column;break-after:page;page-break-after:always;overflow:hidden}",
                          ".page{width:8.5in;height:auto;padding:.42in .5in .3in;display:flex;flex-direction:column;overflow:visible}")


def qr_uri(wave: str) -> str:
    qr = qrcode.QRCode(version=2, error_correction=ERROR_CORRECT_M, box_size=5, border=2)
    qr.add_data(wave)
    qr.make(fit=True)
    image = qr.make_image(fill_color="#111827", back_color="#ffffff")
    buf = io.BytesIO()
    image.save(buf, format="PNG")
    return "data:image/png;base64," + base64.b64encode(buf.getvalue()).decode("ascii")


def kind_label(kind: str) -> str:
    return "Single" if kind == "paper" else "Mix"


def table_html(rows, start=0) -> str:
    return "".join(
        "<tr><td class='seq'>" + str(start + i + 1) + "</td><td class='loc'>" + html.escape(str(r["loc"])) + "</td><td class='sku'>" + html.escape(str(r["sku"])) + "</td><td class='qty'>" + str(int(r["qty"])) + "</td><td class='note'></td></tr>"
        for i, r in enumerate(rows)
    )


def header(item, qr: str, page_no: int = 1, page_count: int = 1, row_start: int = 1, row_end: int = 1) -> str:
    side = (f"<div class='side qr-side'><img class='qr' src='{qr}' alt='{html.escape(item['wave_no'])}'></div>"
            if page_no == 1 else f"<div class='side page-side'><b>PAGE {page_no}</b><small>{row_start}–{row_end}</small></div>")
    return ("<header class='run-head'>" + side +
            "<div class='hero'><div class='hero-main'><div class='hero-title'><small>WAVE NO.</small><b class='hero-wave'>" + html.escape(item["wave_no"]) + "</b></div>" +
            "<div class='hero-title'><small>CHANNEL</small><b class='hero-channel'>" + html.escape(item["channel"]) + "</b></div>" +
            "<div class='hero-title hero-type'><small>TYPE</small><b>" + kind_label(item["kind"]) + "</b></div>" +
            "<div class='hero-stats'><span>ORDERS <b>" + str(item["order_count"]) + "</b></span><span>SKUs <b>" + str(item["sku_count"]) + "</b></span><span>PICKS <b>" + str(item["pick_qty"]) + "</b></span></div></div></div></header>")


def footer(item, date: str, page_no: int = 1, page_count: int = 1) -> str:
    return ("<footer class='foot'><span>WAVE NO.: <b>" + html.escape(item["wave_no"]) + "</b></span><span>CHANNEL: <b>" + html.escape(item["channel"]) + "</b></span>" +
            "<span>PRINT DATE: <b>" + date + "</b></span><span class='pager'>PAGE " + str(page_no) + " / " + str(page_count) + "</span></footer>")


def measure_html(item, qr: str) -> str:
    rows = table_html(item["rows"])
    return ("<!doctype html><html><head><meta charset='utf-8'><style>" + MEASURE_CSS + "</style></head><body><section class='page'>" +
            header(item, qr, 1, 1, 1, len(item["rows"])) +
            "<table><colgroup><col class='seq-col'><col class='loc-col'><col class='sku-col'><col class='qty-col'><col class='note-col'></colgroup><thead><tr><th>NO.</th><th>LOCATION</th><th>SKU</th><th>QTY</th><th>NOTE</th></tr></thead><tbody>" + rows + "</tbody></table>" +
            footer(item, "2026-11-25", 1, 99) + "</section></body></html>")


def page_html(item, qr: str, chunks, date: str) -> str:
    pages = []
    for i, chunk in enumerate(chunks):
        start = sum(len(c) for c in chunks[:i])
        pages.append("<section class='page" + (" last" if i == len(chunks)-1 else "") + "'>" +
                     header(item, qr, i+1, len(chunks), start+1, start+len(chunk)) +
                     "<table><colgroup><col class='seq-col'><col class='loc-col'><col class='sku-col'><col class='qty-col'><col class='note-col'></colgroup><thead><tr><th>NO.</th><th>LOCATION</th><th>SKU</th><th>QTY</th><th>NOTE</th></tr></thead><tbody>" + table_html(chunk, start) + "</tbody></table>" +
                     footer(item, date, i+1, len(chunks)) + "</section>")
    return ("<!doctype html><html><head><meta charset='utf-8'><style>" + CSS + "</style></head><body>" + "".join(pages) + "</body></html>")


async def measure(page, item, qr):
    await page.set_content(measure_html(item, qr), wait_until="load")
    return await page.evaluate("""() => {
      const page = document.querySelector('.page');
      const cs = getComputedStyle(page);
      const pr = page.getBoundingClientRect();
      const contentH = 11 * 96 - parseFloat(cs.paddingTop) - parseFloat(cs.paddingBottom);
      const head = document.querySelector('.run-head').getBoundingClientRect();
      const table = document.querySelector('table');
      const thead = table.tHead.getBoundingClientRect();
      const foot = document.querySelector('.foot').getBoundingClientRect();
      const rows = Array.from(table.tBodies[0].rows).map(r => r.getBoundingClientRect().height);
      return {contentH, headerH: head.height, theadH: thead.height, footH: foot.height, rows};
    }""")


def partition(heights, available):
    chunks, current, used = [], [], 0.0
    for h in heights:
        if current and used + h > available:
            chunks.append(current)
            current, used = [], 0.0
        current.append(h)
        used += h
    if current:
        chunks.append(current)
    return chunks


async def main():
    items = json.loads(MANIFEST.read_text("utf-8"))
    date = datetime.now().astimezone().strftime("%Y-%m-%d")
    report = []
    async with async_playwright() as p:
        browser = await p.chromium.launch(headless=True, channel="chrome")
        try:
            page = await browser.new_page()
            for idx, item in enumerate(items, 1):
                qr = qr_uri(item["wave_no"])
                m = await measure(page, item, qr)
                # 6px safety for rounding/browser font differences; header margin 3px.
                available = m["contentH"] - m["headerH"] - 3 - m["theadH"] - m["footH"] - 6
                indexes = partition(m["rows"], available)
                chunks = []
                offset = 0
                for part in indexes:
                    chunks.append(item["rows"][offset:offset + len(part)])
                    offset += len(part)
                if not chunks:
                    chunks = [[]]
                path = OUT_DIR / f"{idx:02d}-{item['wave_no']}.pdf"
                await page.set_content(page_html(item, qr, chunks, date), wait_until="load")
                pdf = await page.pdf(format="Letter", print_background=True, prefer_css_page_size=True,
                                     margin={"top":"0","bottom":"0","left":"0","right":"0"})
                path.write_bytes(pdf)
                report.append({
                    "wave_no": item["wave_no"], "channel": item["channel"], "kind": item["kind"],
                    "rows": len(item["rows"]), "pages": len(chunks),
                    "rows_per_page": [len(c) for c in chunks],
                    "available_px": round(available, 1),
                    "max_row_px": round(max(m["rows"]), 1) if m["rows"] else 0,
                    "header_px": round(m["headerH"], 1), "thead_px": round(m["theadH"], 1), "footer_px": round(m["footH"], 1),
                })
                print(f"{idx:02d} {item['wave_no']} rows={len(item['rows'])} pages={len(chunks)} rows/page={[len(c) for c in chunks]}")
        finally:
            await browser.close()
    pdfs = sorted(OUT_DIR.glob("*.pdf"))
    cmd = ["qpdf", "--empty", "--pages", *[str(p) for p in pdfs], "--", str(FINAL)]
    r = subprocess.run(cmd, capture_output=True, text=True)
    if r.returncode != 0:
        raise RuntimeError(r.stderr)
    shutil.copy2(FINAL, Path.home() / "Library/Application Support/WavePlanning/wms/project/outputs" / FINAL.name)
    meta = {
        "source_manifest": str(MANIFEST), "waves": len(items), "pages": sum(x["pages"] for x in report),
        "rows": sum(x["rows"] for x in report), "pages_fixed_20": sum((x["rows"] + 19)//20 for x in report),
        "report": report, "algorithm": "measure each rendered row in Chromium; pack sequential rows into measured available page height",
    }
    meta_path = FINAL.with_suffix(".meta.json")
    meta_path.write_text(json.dumps(meta, ensure_ascii=False, indent=2), "utf-8")
    print("MERGED", FINAL, "pages", meta["pages"], "fixed20", meta["pages_fixed_20"])
    print("META", meta_path)

asyncio.run(main())
