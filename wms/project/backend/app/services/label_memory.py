"""In-memory PDF cache for small label-print batches.

The cache owns only immutable WMS/summary PDF bytes. Final label PDFs are
composed on demand and returned straight to the browser.
"""
from __future__ import annotations

import threading
import time
from dataclasses import dataclass, field
from typing import Iterable

MAX_WAVES = 5
MAX_TOTAL_BYTES = 1024 * 1024 * 1024
MAX_WAVE_BYTES = 256 * 1024 * 1024
TTL_SECONDS = 2 * 60 * 60


class LabelMemoryError(RuntimeError):
    pass


class LabelMemoryLimitError(LabelMemoryError):
    pass


@dataclass
class LabelMemoryItem:
    job_id: str
    wave_no: str
    channel: str
    kind: str
    orders: int
    skus: int
    picks: int
    summary_pdf: bytes
    label_pdf: bytes
    label_pages: int
    printed: bool = False
    printed_at: float = 0.0
    pinned: int = 0
    created_at: float = field(default_factory=time.time)
    last_access_at: float = field(default_factory=time.time)

    @property
    def bytes_used(self) -> int:
        return len(self.summary_pdf) + len(self.label_pdf)


class LabelMemoryStore:
    def __init__(self) -> None:
        self._items: dict[str, LabelMemoryItem] = {}
        self._printed: set[str] = set()
        self._lock = threading.RLock()

    @property
    def total_bytes(self) -> int:
        with self._lock:
            return sum(item.bytes_used for item in self._items.values())

    def _purge_expired(self) -> None:
        cutoff = time.time() - TTL_SECONDS
        for wave, item in list(self._items.items()):
            if item.pinned == 0 and item.last_access_at < cutoff:
                self._remove(wave)

    def _remove(self, wave: str) -> None:
        item = self._items.pop(wave, None)
        if item and item.printed:
            self._printed.add(wave)

    def _eviction_candidates(self) -> list[LabelMemoryItem]:
        candidates = [item for item in self._items.values() if item.pinned == 0]
        # Printed first (oldest access first), then unprinted LRU.
        candidates.sort(key=lambda item: (not item.printed, item.last_access_at))
        return candidates

    def put(
        self,
        *,
        job_id: str,
        wave_no: str,
        channel: str,
        kind: str,
        orders: int,
        skus: int,
        picks: int,
        summary_pdf: bytes,
        label_pdf: bytes,
        label_pages: int,
        evict: bool = True,
    ) -> list[str]:
        size = len(summary_pdf) + len(label_pdf)
        if size > MAX_WAVE_BYTES:
            raise LabelMemoryLimitError(
                f"波次 {wave_no} PDF 占用 {size / 1024 / 1024:.1f} MB，"
                f"超过单波次 {MAX_WAVE_BYTES // 1024 // 1024} MB 上限。"
            )
        with self._lock:
            self._purge_expired()
            existing = self._items.get(wave_no)
            if existing is not None:
                if existing.pinned:
                    raise LabelMemoryLimitError(f"波次 {wave_no} 正在打印，不能替换内存。")
                size -= existing.bytes_used
                self._remove(wave_no)
            evicted: list[str] = []
            while self._items and (
                len(self._items) >= MAX_WAVES
                or sum(i.bytes_used for i in self._items.values()) + size > MAX_TOTAL_BYTES
            ):
                if not evict:
                    raise LabelMemoryLimitError("内存已满，等待打印释放后再准备下一个波次。")
                candidates = self._eviction_candidates()
                if not candidates:
                    raise LabelMemoryLimitError("内存中的波次都在使用中，无法腾出空间。")
                victim = candidates[0]
                self._remove(victim.wave_no)
                evicted.append(victim.wave_no)
            if len(self._items) >= MAX_WAVES:
                raise LabelMemoryLimitError(f"最多保留 {MAX_WAVES} 个波次。")
            if sum(i.bytes_used for i in self._items.values()) + size > MAX_TOTAL_BYTES:
                raise LabelMemoryLimitError("内存已达到 1 GB 上限，无法加入新波次。")
            item = LabelMemoryItem(
                job_id=job_id, wave_no=wave_no, channel=channel, kind=kind,
                orders=orders, skus=skus, picks=picks,
                summary_pdf=summary_pdf, label_pdf=label_pdf,
                label_pages=label_pages, printed=wave_no in self._printed,
            )
            self._items[wave_no] = item
            return evicted

    def mark_printed(self, wave_no: str) -> None:
        with self._lock:
            item = self._items.get(wave_no)
            if item:
                item.printed = True
                item.printed_at = time.time()
                item.last_access_at = time.time()
            self._printed.add(wave_no)

    def acquire(self, wave_no: str) -> LabelMemoryItem:
        with self._lock:
            self._purge_expired()
            item = self._items.get(wave_no)
            if item is None:
                raise LabelMemoryError(f"波次 {wave_no} 的面单已不在内存中，请重新准备。")
            item.pinned += 1
            item.last_access_at = time.time()
            return item

    def release(self, item: LabelMemoryItem) -> None:
        with self._lock:
            item.pinned = max(0, item.pinned - 1)
            item.last_access_at = time.time()

    def release_old_printed(self, keep: int = 1) -> list[str]:
        """Drop older printed PDFs, retaining the newest printed item(s)."""
        released: list[str] = []
        with self._lock:
            printed = sorted(
                (item for item in self._items.values() if item.printed and item.pinned == 0),
                key=lambda item: item.printed_at,
            )
            while len(printed) > keep:
                victim = printed.pop(0)
                self._remove(victim.wave_no)
                released.append(victim.wave_no)
        return released

    def status(self) -> dict:
        with self._lock:
            self._purge_expired()
            items = [
                {
                    "wave_no": item.wave_no,
                    "job_id": item.job_id,
                    "channel": item.channel,
                    "kind": item.kind,
                    "printed": item.printed,
                    "bytes": item.bytes_used,
                    "label_pages": item.label_pages,
                }
                for item in self._items.values()
            ]
            return {
                "items": items,
                "printed": sorted(self._printed),
                "used_bytes": sum(item.bytes_used for item in self._items.values()),
                "limit_bytes": MAX_TOTAL_BYTES,
                "max_waves": MAX_WAVES,
                "max_wave_bytes": MAX_WAVE_BYTES,
            }

    def clear(self) -> None:
        with self._lock:
            self._items.clear()
            self._printed.clear()
