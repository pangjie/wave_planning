import pytest

import app.services.label_memory as memory_mod
from app.services.label_memory import LabelMemoryLimitError, LabelMemoryStore


def put(store, wave, payload=b"x" * 10, job="job", printed=False):
    store.put(
        job_id=job, wave_no=wave, channel="UPS", kind="mix",
        orders=1, skus=1, picks=1,
        summary_pdf=payload, label_pdf=payload, label_pages=1,
    )
    if printed:
        store.mark_printed(wave)


def test_max_five_waves_and_lru_eviction():
    store = LabelMemoryStore()
    for i in range(5):
        put(store, f"W{i}")
    assert len(store.status()["items"]) == 5
    put(store, "W5")
    waves = {item["wave_no"] for item in store.status()["items"]}
    assert "W0" not in waves
    assert "W5" in waves
    assert len(waves) == 5


def test_printed_waves_are_evicted_before_unprinted():
    store = LabelMemoryStore()
    for i in range(5):
        put(store, f"W{i}", printed=(i == 0))
    item = store.acquire("W0")
    assert item.printed
    store.release(item)
    put(store, "W5")
    waves = {item["wave_no"] for item in store.status()["items"]}
    assert "W0" not in waves
    assert "W1" in waves
    assert "W0" in store.status()["printed"]


def test_wave_and_total_limits(monkeypatch):
    monkeypatch.setattr(memory_mod, "MAX_WAVE_BYTES", 20)
    monkeypatch.setattr(memory_mod, "MAX_TOTAL_BYTES", 25)
    store = LabelMemoryStore()
    with pytest.raises(LabelMemoryLimitError):
        put(store, "BIG", b"x" * 11)  # summary + label = 22 > 20
    put(store, "A", b"x" * 5)   # 10
    put(store, "B", b"x" * 5)   # total 20
    put(store, "C", b"x" * 5)   # total 20, evicts A
    assert len(store.status()["items"]) == 2
    assert store.status()["used_bytes"] <= 25


def test_pinned_item_is_not_evicted(monkeypatch):
    monkeypatch.setattr(memory_mod, "MAX_TOTAL_BYTES", 20)
    store = LabelMemoryStore()
    put(store, "PIN", b"x" * 10)
    item = store.acquire("PIN")
    with pytest.raises(LabelMemoryLimitError):
        put(store, "NEW", b"x" * 15)
    store.release(item)


def test_two_printed_releases_oldest_pdf(monkeypatch):
    store = LabelMemoryStore()
    for wave in ("W1", "W2", "W3"):
        put(store, wave)
    for wave in ("W1", "W2"):
        store.mark_printed(wave)
        store.release_old_printed(keep=1)
    remaining = {item["wave_no"] for item in store.status()["items"]}
    assert remaining == {"W2", "W3"}
    assert store.status()["printed"] == ["W1", "W2"]
