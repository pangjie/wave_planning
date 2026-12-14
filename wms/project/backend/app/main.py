# 服务入口：启动时读取配置并取得本机运行锁，创建任务管理器和截单调度器。
# 关闭时先停止截单调度并禁止派发跟随打印，再等待现有任务取消与浏览器清理完成。
from __future__ import annotations

import asyncio
from contextlib import asynccontextmanager
import logging
import os
from pathlib import Path

from fastapi import FastAPI, HTTPException
from fastapi.responses import FileResponse

from app.api.routes import router
from app.automation import (
    WmsExportAutomation,
    WmsWaveGenerateAutomation,
    WmsWavePickAutomation,
    WmsWavePrintAutomation,
    WmsWaveLabelAutomation,
    WmsInventoryExportAutomation,
)
from app.core.config import LabelPrintingConfig, get_settings
from app.core.runtime_lock import exclusive_runtime
from app.services.job_manager import JobManager
from app.services.cutoff_schedule import CutoffScheduler
from app.services.inventory_schedule import InventoryScheduler
from app.services.file_cleanup import CleanupScheduler, FileCleanupService
from app.services.label_memory import LabelMemoryStore
from app.services.cups_printing import CupsPrinting
from app.services.label_print_jobs import LabelPrintJobs


async def _stop_jobs(
    manager: JobManager,
    scheduler: CutoffScheduler | None = None,
    cleanup_scheduler: CleanupScheduler | None = None,
    inventory_scheduler: InventoryScheduler | None = None,
) -> None:
    manager.closing = True
    if inventory_scheduler:
        await inventory_scheduler.stop()
    if scheduler:
        await scheduler.stop()
    if cleanup_scheduler:
        await cleanup_scheduler.stop()
    # cancel() also saves jobs cancelled before their executor's first turn.
    results = await asyncio.gather(
        *(manager.cancel(job_id) for job_id, task in list(manager.tasks.items()) if not task.done()),
        return_exceptions=True,
    )
    for result in results:
        if isinstance(result, BaseException):
            logging.getLogger(__name__).error("停止后台任务时发生异常：%s", result)


def _load_label_printing_config(settings, automation_config):
    """Host-local printer override; never overwrite automation.json for a host."""
    local_path = Path(
        os.getenv(
            "WMS_LABEL_PRINTERS_CONFIG",
            settings.automation_config_path.parent / "label-printers.local.json",
        )
    ).expanduser()
    if not local_path.is_file():
        return automation_config.label_printing, None
    try:
        return LabelPrintingConfig.model_validate_json(local_path.read_text("utf-8")), local_path
    except Exception as exc:
        raise RuntimeError(f"面单打印机本地配置无效：{local_path}: {exc}") from exc


@asynccontextmanager
async def lifespan(app: FastAPI):
    settings = get_settings()
    automation_config = settings.load_automation()
    label_printing_config, label_local_path = _load_label_printing_config(settings, automation_config)
    # Ownership must precede JobManager's restart recovery and remain held
    # through browser teardown and final persistence, regardless of the port.
    with exclusive_runtime(settings):
        app.state.settings = settings
        app.state.automation_config = automation_config
        print_automation = WmsWavePrintAutomation(settings, automation_config)
        label_memory = LabelMemoryStore()
        label_print_jobs = LabelPrintJobs(
            label_memory, CupsPrinting(label_printing_config, local_config_path=label_local_path)
        )
        app.state.label_memory_store = label_memory
        app.state.label_print_jobs = label_print_jobs
        inventory_automation = WmsInventoryExportAutomation(settings, automation_config)
        manager = JobManager(
            export_automation=WmsExportAutomation(settings, automation_config),
            wave_pick_automation=WmsWavePickAutomation(settings, automation_config),
            wave_print_automation=print_automation,
            wave_generate_automation=WmsWaveGenerateAutomation(
                settings, automation_config.wave_generation
            ),
            label_print_automation=WmsWaveLabelAutomation(
                settings, automation_config, print_automation, label_memory
            ),
            inventory_automation=inventory_automation,
            settings=settings,
        )
        app.state.job_manager = manager
        label_print_jobs.automation = manager.label_print_automation
        manager.dispatch_follow_print()
        scheduler = CutoffScheduler(manager, settings.downloads_dir)
        app.state.cutoff_scheduler = scheduler
        inventory_scheduler = InventoryScheduler(manager, manager.wave_records_dir)
        app.state.inventory_scheduler = inventory_scheduler
        scheduler.start()
        inventory_scheduler.start()
        cleanup_service = FileCleanupService(
            manager, settings.downloads_dir, settings.outputs_dir,
            data_dir=manager.wave_records_dir,
            logs_dir=manager.wave_records_dir.parent / "logs",
        )
        cleanup_scheduler = CleanupScheduler(
            manager, cleanup_service, manager.wave_records_dir
        )
        app.state.cleanup_service = cleanup_service
        app.state.cleanup_scheduler = cleanup_scheduler
        cleanup_scheduler.start()
        try:
            yield
        finally:
            shutdown = asyncio.create_task(
                _stop_jobs(manager, scheduler, cleanup_scheduler, inventory_scheduler)
            )
            interrupted = False
            while not shutdown.done():
                try:
                    await asyncio.shield(shutdown)
                except asyncio.CancelledError:
                    # Do not release the profile while a cancelled executor
                    # is still saving results or closing its browser.
                    interrupted = True
            shutdown.result()
            if interrupted:
                raise asyncio.CancelledError


app = FastAPI(
    title="WMS 网页自动化工具",
    version="0.1.0",
    lifespan=lifespan,
)
app.include_router(router)


frontend_dist = Path(
    os.getenv(
        "WMS_FRONTEND_DIST",
        Path(__file__).resolve().parents[2] / "frontend" / "dist",
    )
).expanduser().resolve()
index_html = frontend_dist / "index.html"


@app.get("/{full_path:path}", include_in_schema=False)
async def frontend(full_path: str) -> FileResponse:
    if full_path == "api" or full_path.startswith("api/"):
        # A typo/mismatched API must not look like a successful HTML page.
        raise HTTPException(status_code=404, detail="API endpoint not found")
    candidate = (frontend_dist / full_path).resolve()
    # 路径穿越防护：仅允许返回 frontend_dist 内的静态文件
    if full_path and candidate.is_file() and candidate.is_relative_to(frontend_dist):
        return FileResponse(candidate)
    if index_html.is_file():
        return FileResponse(index_html)
    raise HTTPException(status_code=404, detail="Frontend not built")
