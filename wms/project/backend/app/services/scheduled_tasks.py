"""Unified scheduled-task facade for the shared task page.

The page exposes two registered tasks:
- cutoff: wraps the existing CutoffScheduler state machine
- inventory: native inventory-update scheduler

Only presentation/API adaptation lives here; execution stays in each task's
own scheduler/runner.
"""
from __future__ import annotations

from datetime import datetime, timedelta, timezone
from typing import Any
from zoneinfo import ZoneInfo

from app.core.config import Settings
from app.services.cutoff_schedule import CutoffConfig, CutoffScheduler, occurrence as cutoff_occurrence
from app.services.inventory_api import inventory_credentials_status
from app.services.inventory_schedule import (
    InventoryScheduler,
    InventoryTaskConfig,
    format_local,
    next_occurrence as inventory_next_occurrence,
    schedule_rule_text,
)

CUTOFF_STATUS_LABELS = {
    "base": "预导出中",
    "waiting": "等待截单",
    "delta": "增量导出中",
    "merge": "合并校验中",
    "succeeded": "成功",
    "failed": "失败",
    "missed": "已错过",
}
CUTOFF_DISPLAY = {
    "base": "running",
    "waiting": "running",
    "delta": "running",
    "merge": "running",
    "succeeded": "succeeded",
    "failed": "failed",
    "missed": "missed",
}
INVENTORY_STATUS_LABELS = {
    "queued": "排队中",
    "running": "运行中",
    "retrying": "等待重试",
    "succeeded": "成功",
    "failed": "失败",
    "missed": "已错过",
    "waiting_for_human": "待处理",
    "cancelled": "已取消",
}
INVENTORY_DISPLAY = {
    "queued": "running",
    "running": "running",
    "retrying": "retrying",
    "succeeded": "succeeded",
    "failed": "failed",
    "missed": "missed",
    "waiting_for_human": "waiting",
    "cancelled": "failed",
}


def _parse_iso(value: Any) -> datetime | None:
    if not isinstance(value, str) or not value:
        return None
    try:
        parsed = datetime.fromisoformat(value)
    except ValueError:
        return None
    return parsed if parsed.tzinfo else parsed.replace(tzinfo=timezone.utc)


def _duration_ms(events: list[dict], started: str | None = None, finished: str | None = None) -> int | None:
    start = _parse_iso(started)
    end = _parse_iso(finished)
    times = [_parse_iso(event.get("at")) for event in events]
    times = [item for item in times if item is not None]
    if start is None and times:
        start = min(times)
    if end is None and times:
        end = max(times)
    if start and end:
        return max(0, int((end - start).total_seconds() * 1000))
    return None


def _today_counts(runs: list[dict], tz: str) -> tuple[int, int]:
    try:
        zone = ZoneInfo(tz)
        today = datetime.now(zone).date()
    except Exception:
        zone = timezone.utc
        today = datetime.now(zone).date()
    success = failed = 0
    for run in runs:
        stamp = _parse_iso(run.get("occurrence_at"))
        if stamp is None or stamp.astimezone(zone).date() != today:
            continue
        if run.get("display_status") == "succeeded":
            success += 1
        elif run.get("display_status") == "failed":
            failed += 1
    return success, failed


def _normalize_cutoff_run(run: dict, timezone_name: str) -> dict:
    events = list(run.get("events") or [])
    for event in run.get("current_events") or []:
        if not any(e.get("at") == event.get("at") and e.get("message") == event.get("message") for e in events):
            events.append(event)
    events.sort(key=lambda e: e.get("at") or "")
    status = str(run.get("status") or "failed")
    display = CUTOFF_DISPLAY.get(status, "failed")
    counts = run.get("counts") or {}
    error = run.get("error")
    status_label = CUTOFF_STATUS_LABELS.get(status, status)
    summary = None
    if status == "succeeded":
        if counts.get("total") is not None:
            summary = f"文件已就绪 · {counts['total']} 单"
        else:
            summary = "文件已就绪"
    elif status == "failed":
        summary = error or "截单失败"
    elif status == "missed":
        summary = "已错过截单时间"
    else:
        summary = status_label
    finished = run.get("completed_at") or (events[-1].get("at") if status in {"failed", "missed"} and events else None)
    started = events[0].get("at") if events else run.get("base_at")
    return {
        "id": run.get("id"),
        "task_key": "cutoff",
        "occurrence_at": run.get("cutoff"),
        "occurrence_text": format_local(run.get("cutoff"), timezone_name),
        "trigger": run.get("trigger") or "schedule",
        "status": status,
        "display_status": display,
        "status_label": status_label,
        "attempt": int(run.get("attempt") or 1),
        "max_attempts": int(run.get("max_attempts") or 1),
        "duration_ms": _duration_ms(events, started, finished),
        "summary": summary,
        "error": error,
        "filename": run.get("filename"),
        "file_name": run.get("filename"),
        "file_url": f"/api/schedule/runs/{run.get('id')}/file" if status == "succeeded" and run.get("filename") else None,
        "can_load": bool(status == "succeeded" and run.get("filename")),
        "can_download": bool(status == "succeeded" and run.get("filename")),
        "can_retry": status == "failed",
        "next_retry_at": run.get("next_retry_at"),
        "cutoff": run.get("cutoff"),
        "base_at": run.get("base_at"),
        "timezone": run.get("timezone") or timezone_name,
        "events": events,
        "result": {"counts": counts, "filename": run.get("filename")},
    }


def _normalize_inventory_run(run: dict, timezone_name: str) -> dict:
    events = list(run.get("events") or [])
    events.sort(key=lambda e: e.get("at") or "")
    status = str(run.get("status") or "failed")
    display = INVENTORY_DISPLAY.get(status, "failed")
    result = run.get("result") or {}
    summary = run.get("summary")
    if not summary:
        if status == "succeeded":
            summary = "内库库存文件更新完成"
        elif status == "missed":
            summary = run.get("error") or "已错过运行时间"
        elif status == "waiting_for_human":
            summary = "等待人工登录 WMS"
        elif status in {"queued", "running", "retrying"}:
            summary = INVENTORY_STATUS_LABELS.get(status, status)
        else:
            summary = run.get("error") or "运行失败"
    return {
        "id": run.get("id"),
        "task_key": "inventory",
        "occurrence_at": run.get("occurrence_at"),
        "occurrence_text": format_local(run.get("occurrence_at"), timezone_name),
        "trigger": run.get("trigger") or "schedule",
        "status": status,
        "display_status": display,
        "status_label": INVENTORY_STATUS_LABELS.get(status, status),
        "attempt": int(run.get("attempt") or 1),
        "max_attempts": int(run.get("max_attempts") or 1),
        "duration_ms": _duration_ms(events, run.get("started_at"), run.get("finished_at")),
        "summary": summary,
        "error": run.get("error"),
        "next_retry_at": run.get("next_attempt_at"),
        "can_retry": status in {"failed", "cancelled", "missed", "waiting_for_human", "retrying"},
        "can_resume": status == "waiting_for_human",
        "can_load": False,
        "can_download": False,
        "events": events,
        "result": result,
    }


def build_cutoff_task(cutoff: CutoffScheduler) -> dict:
    snapshot = cutoff.snapshot()
    config = snapshot["config"]
    timezone_name = config.get("timezone") or "America/New_York"
    runs = [_normalize_cutoff_run(item, timezone_name) for item in snapshot.get("runs") or []]
    next_run = snapshot.get("next_cutoff")
    next_text = format_local(next_run, timezone_name) if next_run else "—"
    next_base_text = format_local(snapshot.get("next_base"), timezone_name) if snapshot.get("next_base") else "—"
    today_success, today_failed = _today_counts(runs, timezone_name)
    return {
        "key": "cutoff",
        "name": "定时截单",
        "type_label": "文件产出",
        "icon": "cutoff",
        "description": "合并截单时刻往前一周的待处理订单；文件就绪后可在运行记录中加载分析。",
        "enabled": bool(config.get("enabled")),
        "running": bool(snapshot.get("browser_busy")),
        "error": snapshot.get("error"),
        "rule_text": f"每天 {config.get('cutoff_time')}（{timezone_name}）",
        "next_run": next_run,
        "next_run_text": next_text,
        "next_run_hint": f"预计 {next_base_text} 开始预导出" if next_run else "启用后计算下一次截单",
        "schedule": {
            "mode": "daily",
            "daily_only": True,
            "time": config.get("cutoff_time") or "07:00",
            "timezone": timezone_name,
        },
        "advanced": {
            "misfire": "skip",
            "overlap": "wait",
            "max_attempts": int(config.get("max_attempts") or 2),
            "timeout_minutes": None,
        },
        "params": {
            "advance_minutes": int(config.get("advance_minutes") or 30),
            "lookback_days": 7,
        },
        "runs": runs,
        "run_count": len(cutoff.runs),
        "last_run": runs[0] if runs else None,
        "today_success": today_success,
        "today_failed": today_failed,
    }


def build_inventory_task(inventory: InventoryScheduler, settings: Settings) -> dict:
    snapshot = inventory.snapshot()
    config = snapshot["config"]
    timezone_name = config.get("timezone") or "America/New_York"
    runs = [_normalize_inventory_run(item, timezone_name) for item in snapshot.get("runs") or []]
    next_run = snapshot.get("next_run")
    secret = inventory_credentials_status(settings, config.get("inventory_url"))
    today_success, today_failed = _today_counts(runs, timezone_name)
    return {
        "key": "inventory",
        "name": "内库库存文件更新",
        "type_label": "外部同步",
        "icon": "inventory",
        "description": "从 WMS 导出「按库位查询」库存，校验后上传内库；上传成功后自动删除本地临时文件。",
        "enabled": bool(config.get("enabled")),
        "running": bool(snapshot.get("browser_busy")),
        "error": snapshot.get("error"),
        "rule_text": snapshot.get("rule_text") or schedule_rule_text(InventoryTaskConfig.model_validate(config)),
        "next_run": next_run,
        "next_run_text": snapshot.get("next_run_text") or "—",
        "next_run_hint": "无文件留存 · 结果写入回执",
        "schedule": {
            "mode": config.get("mode") or "daily",
            "daily_only": False,
            "time": config.get("time") or "08:00",
            "weekday": int(config.get("weekday") or 1),
            "day": int(config.get("day") or 1),
            "interval_value": int(config.get("interval_value") or 1),
            "interval_unit": config.get("interval_unit") or "hour",
            "timezone": timezone_name,
        },
        "advanced": {
            "misfire": config.get("misfire") or "run_once",
            "catchup_minutes": int(config.get("catchup_minutes") or 360),
            "overlap": config.get("overlap") or "skip",
            "max_attempts": int(config.get("max_attempts") or 2),
            "timeout_minutes": int(config.get("timeout_minutes") or 30),
        },
        "params": {
            "wms_url": config.get("wms_url"),
            "inventory_url": config.get("inventory_url"),
            "secret_configured": bool(secret.get("configured")),
            "secret_error": secret.get("error"),
        },
        "runs": runs,
        "run_count": len(inventory.runs),
        "last_run": runs[0] if runs else None,
        "today_success": today_success,
        "today_failed": today_failed,
    }


def build_task_page(cutoff: CutoffScheduler, inventory: InventoryScheduler, settings: Settings) -> dict:
    tasks = [build_cutoff_task(cutoff), build_inventory_task(inventory, settings)]
    enabled = [task for task in tasks if task["enabled"]]
    running = sum(1 for task in tasks if task["running"])
    upcoming = [task for task in enabled if task["next_run"]]
    next_task = min(upcoming, key=lambda task: _parse_iso(task["next_run"])) if upcoming else None
    return {
        "tasks": tasks,
        "summary": {
            "total": len(tasks),
            "enabled": len(enabled),
            "running": running,
            "next_task": next_task["name"] if next_task else None,
            "next_run_text": next_task["next_run_text"] if next_task else "—",
            "today_success": sum(task["today_success"] for task in tasks),
            "today_failed": sum(task["today_failed"] for task in tasks),
        },
    }


def update_cutoff_config(cutoff: CutoffScheduler, payload: dict) -> None:
    schedule = payload.get("schedule") or {}
    advanced = payload.get("advanced") or {}
    params = payload.get("params") or {}
    mode = schedule.get("mode") or "daily"
    if mode != "daily":
        raise ValueError("定时截单当前只支持每天执行")
    current = cutoff.config
    config = CutoffConfig(
        enabled=current.enabled,
        cutoff_time=str(schedule.get("time") or current.cutoff_time),
        timezone=str(schedule.get("timezone") or current.timezone),
        advance_minutes=int(params.get("advance_minutes", current.advance_minutes)),
        max_attempts=int(advanced.get("max_attempts", current.max_attempts)),
    )
    cutoff.configure(config)


def update_inventory_config(inventory: InventoryScheduler, payload: dict) -> None:
    schedule = payload.get("schedule") or {}
    advanced = payload.get("advanced") or {}
    params = payload.get("params") or {}
    current = inventory.config
    config = InventoryTaskConfig(
        enabled=current.enabled,
        mode=schedule.get("mode", current.mode),
        time=schedule.get("time", current.time),
        weekday=int(schedule.get("weekday", current.weekday)),
        day=int(schedule.get("day", current.day)),
        interval_value=int(schedule.get("interval_value", current.interval_value)),
        interval_unit=schedule.get("interval_unit", current.interval_unit),
        timezone=schedule.get("timezone", current.timezone),
        misfire=advanced.get("misfire", current.misfire),
        catchup_minutes=int(advanced.get("catchup_minutes", current.catchup_minutes)),
        overlap=advanced.get("overlap", current.overlap),
        max_attempts=int(advanced.get("max_attempts", current.max_attempts)),
        timeout_minutes=int(advanced.get("timeout_minutes", current.timeout_minutes)),
        wms_url=params.get("wms_url", current.wms_url),
        inventory_url=params.get("inventory_url", current.inventory_url),
    )
    inventory.configure(config)


def preview_cutoff(payload: dict, current: CutoffConfig) -> dict:
    schedule = payload.get("schedule") or {}
    params = payload.get("params") or {}
    config = CutoffConfig(
        enabled=True,
        cutoff_time=str(schedule.get("time") or current.cutoff_time),
        timezone=str(schedule.get("timezone") or current.timezone),
        advance_minutes=int(params.get("advance_minutes", current.advance_minutes)),
        max_attempts=int((payload.get("advanced") or {}).get("max_attempts", current.max_attempts)),
    )
    next_run = cutoff_occurrence(config, datetime.now(timezone.utc))
    base_at = next_run - timedelta(minutes=config.advance_minutes)
    return {
        "rule_text": f"每天 {config.cutoff_time}（{config.timezone}）",
        "next_run": next_run.isoformat(),
        "next_run_text": format_local(next_run, config.timezone),
        "next_run_hint": f"预计 {format_local(base_at, config.timezone)} 开始预导出",
    }


def preview_inventory(payload: dict, current: InventoryTaskConfig) -> dict:
    schedule = payload.get("schedule") or {}
    config = InventoryTaskConfig(
        enabled=True,
        mode=schedule.get("mode", current.mode),
        time=schedule.get("time", current.time),
        weekday=int(schedule.get("weekday", current.weekday)),
        day=int(schedule.get("day", current.day)),
        interval_value=int(schedule.get("interval_value", current.interval_value)),
        interval_unit=schedule.get("interval_unit", current.interval_unit),
        timezone=schedule.get("timezone", current.timezone),
        misfire=current.misfire,
        catchup_minutes=current.catchup_minutes,
        overlap=current.overlap,
        max_attempts=current.max_attempts,
        timeout_minutes=current.timeout_minutes,
        wms_url=current.wms_url,
        inventory_url=current.inventory_url,
    )
    now = datetime.now(timezone.utc)
    anchor = now if config.mode == "interval" else None
    next_run = inventory_next_occurrence(config, now, anchor=anchor)
    return {
        "rule_text": schedule_rule_text(config),
        "next_run": next_run.isoformat(),
        "next_run_text": format_local(next_run, config.timezone),
        "next_run_hint": "无文件留存 · 结果写入回执",
    }
