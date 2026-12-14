import asyncio
import io
from types import SimpleNamespace

from pypdf import PdfReader, PdfWriter

from app.automation.wms_wave_label import WmsWaveLabelAutomation
from app.core.config import Settings


def pdf_with_pages(count: int) -> bytes:
    writer = PdfWriter()
    for _ in range(count):
        writer.add_blank_page(width=283.46, height=425.2)
    out = io.BytesIO()
    writer.write(out)
    return out.getvalue()


def test_simple_skips_info_pages_but_keeps_wave_explanation_pages(monkeypatch):
    settings = Settings.from_environment()
    automation = WmsWaveLabelAutomation(settings, settings.load_automation())
    inserted = []

    async def fake_covers(*args, **kwargs):
        return pdf_with_pages(2)

    async def fake_insert(wave_no, summary_pdf, label_pdf):
        inserted.append(wave_no)
        return pdf_with_pages(1), 1

    monkeypatch.setattr(automation, "_render_cover_pdf", fake_covers)
    monkeypatch.setattr(automation, "_insert_info_pages_bytes", fake_insert)
    item = SimpleNamespace(
        wave_no="W0092612140001", channel="CBT", kind="paper",
        orders=1, skus=1, picks=1,
        summary_pdf=pdf_with_pages(1), label_pdf=pdf_with_pages(3),
    )

    simple_pdf = asyncio.run(automation.render_memory(item, simple=True))
    processed_pdf = asyncio.run(automation.render_memory(item, simple=False))

    # simple: 3 label pages + 2 wave explanation pages, no info page.
    assert len(PdfReader(io.BytesIO(simple_pdf)).pages) == 5
    # processed: 1 info page + 2 wave explanation pages.
    assert len(PdfReader(io.BytesIO(processed_pdf)).pages) == 3
    assert inserted == ["W0092612140001"]
