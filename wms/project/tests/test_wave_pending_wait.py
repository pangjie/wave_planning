import asyncio

import pytest

from app.automation.wave_pending import (
    PendingListEmptyError,
    PendingWaveCatalog,
    WaveListNotReadyError,
)


class FakeFirst:
    async def wait_for(self, **kwargs):
        return None


class FakeRows:
    def __init__(self, counts):
        self.counts = list(counts)
        self.first = FakeFirst()

    async def count(self):
        return self.counts.pop(0) if len(self.counts) > 1 else self.counts[0]


class FakeEmpty:
    def __init__(self, visible):
        self.visible = visible

    async def count(self):
        return 1 if self.visible else 0


class FakePage:
    def __init__(self, empty_visible):
        self.empty_visible = empty_visible

    def locator(self, selector):
        assert "empty" in selector
        return FakeEmpty(self.empty_visible)


def catalog():
    obj = PendingWaveCatalog.__new__(PendingWaveCatalog)
    obj.TABLE_RENDER_GRACE_SECONDS = 1.0
    return obj


def test_rows_that_render_after_first_probe_are_not_empty():
    rows = FakeRows([0, 0, 1])
    page = FakePage(empty_visible=False)
    assert asyncio.run(catalog()._wait_for_wave_rows(page, rows)) is rows


def test_explicit_empty_state_is_reported_as_empty():
    page = FakePage(empty_visible=True)
    with pytest.raises(PendingListEmptyError, match="待拣货列表为空"):
        asyncio.run(catalog()._wait_for_wave_rows(page, FakeRows([0])))


def test_missing_rows_without_empty_state_is_not_reported_as_empty():
    page = FakePage(empty_visible=False)
    with pytest.raises(WaveListNotReadyError, match="10 秒"):
        asyncio.run(catalog()._wait_for_wave_rows(page, FakeRows([0])))
