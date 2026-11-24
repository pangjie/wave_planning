# 生成波次按提交分段顺序执行；搜索、取消数量、实际勾选数都需在提交前核对。
# segment_wave 表示已确认业务结果；关闭弹窗等收尾失败不得让同一分段再次生成。
from __future__ import annotations

import json
import re
import time
from dataclasses import dataclass, field
from datetime import datetime
from typing import Literal

from playwright.async_api import Locator, Page, TimeoutError as PlaywrightTimeoutError

from app.automation.common import (
    AutomationError,
    CheckpointError,
    ProgressCallback,
    SearchResultNotAppliedError,
    first_page,
    open_browser_context,
    resolve_headless,
    run_cleanup,
    wait_for_loading,
    wait_for_input_value,
)
from app.core.config import (
    Settings,
    WaveGenerationConfig,
    WaveGenerationSelectorConfig,
    WaveGenerationTimeoutConfig,
)


@dataclass
class SegmentWaveOutcome:
    """One segment's wave-generation outcome inside a generate_waves job."""

    channel: str
    seg_name: str
    order_count: int
    wave_no: str | None = None
    note: str | None = None


@dataclass
class WaveGenerateResult:
    mode: Literal["generate_waves"]
    current_url: str
    message: str
    completed_at: str
    segments: list[SegmentWaveOutcome]
    generated_count: int
    failed_count: int
    warnings: list[str] = field(default_factory=list)
    merged_file: str | None = None


def chunk_list(items: list[str], size: int) -> list[list[str]]:
    """按固定大小切分出库单号（多项搜索单次上限 700 行；超过上限的分段已在 run() 中拦截）。"""
    if size < 1:
        raise ValueError("chunk size must be positive")
    return [items[start:start + size] for start in range(0, len(items), size)]


class WmsWaveGenerateAutomation:
    """“生成波次”工作流：按分段逐段搜索出库单号 → 全选 → 生成波次 → 提取波次号。

    生产安全约束：
    - 只处理请求中显式给出的分段与出库单号；
    - 每一步目标必须唯一且可见，歧义立即停止；
    - 网络错误不重试生产提交；
    - 每个分段只允许点击一次“确定”提交生成波次。
    """

    def __init__(self, settings: Settings, config: WaveGenerationConfig) -> None:
        self.settings = settings
        self.config = config

    async def run(
        self,
        progress: ProgressCallback,
        *,
        headless: bool | None = None,
        segments: list[dict[str, object]],
        reckless: bool = False,
    ) -> WaveGenerateResult:
        cfg = self.config
        from app.services.job_plans import validate_generation_segments
        validate_generation_segments(segments, cfg.multi_search_max_lines)
        effective_headless = resolve_headless(self.settings, headless)
        warnings: list[str] = []
        browser_label = "无头" if effective_headless else "有头"
        await progress(
            "launching",
            f"正在以{browser_label}模式启动专用浏览器；将按顺序为 {len(segments)} 个分段生成波次，"
            "每个分段只提交一次生成操作。",
        )
        async with open_browser_context(
            self.settings, headless=effective_headless, cleanup_warnings=warnings
        ) as context:
            page = await first_page(context)
            await page.goto(cfg.target_url, timeout=cfg.timeouts_ms.navigation)
            await self._wait_for_page_ready(page, progress)
            await self._ensure_no_blocking_dialog(page)
            await self._select_pending_tab(page)
            await self._set_page_size(page)
            if reckless:
                await progress(
                    "segment_warning",
                    "莽撞模式已开启：跳过搜索结果总数、待处理/取消数量对账；"
                    "仅核对全选后的已选条数，与计划相差 1–9 单只 warning，"
                    "相差 10 单及以上停止。",
                )

            outcomes: list[SegmentWaveOutcome] = []
            total = len(segments)
            prev_count: int | None = None  # 上一次实际执行搜索的分段数量（用于识别残留结果）
            for index, seg in enumerate(segments, start=1):
                channel = str(seg.get("channel", ""))
                seg_name = str(seg.get("seg_name", ""))
                order_nos = [
                    no for no in (str(x).strip() for x in (seg.get("order_nos") or [])) if no
                ]
                label = f"{channel} {seg_name}"
                note: str | None = None
                submitted = False

                async def segment_progress(stage: str, message: str) -> None:
                    nonlocal submitted
                    if stage == "wave_submitting":
                        submitted = True
                    await progress(stage, message)
                await progress(
                    "searching",
                    f"第 {index}/{total} 个分段：{label}，准备粘贴 {len(order_nos)} 个出库单号。",
                )
                try:
                    await progress("segment_start", json.dumps({"channel": channel, "seg_name": seg_name}))
                    wave_no = await self._generate_one(
                        page, order_nos, label, segment_progress,
                        prev_expected=prev_count, reckless=reckless,
                    )
                except CheckpointError:
                    raise
                except AutomationError as exc:
                    note = str(exc)
                except Exception as exc:
                    note = f"未预期错误：{exc}"
                else:
                    if not wave_no:
                        await progress("wave_submitting", label)
                        raise AutomationError(f"分段 {label} 未取得确认波次号，请人工核对；已停止后续分段。")
                    outcomes.append(SegmentWaveOutcome(
                        channel=channel, seg_name=seg_name,
                        order_count=len(order_nos), wave_no=wave_no,
                        note=None if wave_no else "未能提取波次号",
                    ))
                    if wave_no:
                        # 已确认生成；保存失败必须向外传播，不能误记为生成失败并继续下一段。
                        await progress(
                            "segment_wave",
                            json.dumps(
                                {
                                    "channel": channel,
                                    "seg_name": seg_name,
                                    "wave_no": wave_no,
                                    "order_count": len(order_nos),
                                },
                                ensure_ascii=False,
                            ),
                        )
                    # 先确认并保存波次号，再收尾；弹窗关闭失败不是生成失败。
                    cleaned = await run_cleanup(
                        lambda: self._close_visible_dialogs(page),
                        f"分段 {label} 的结果弹窗关闭",
                        warnings,
                    )
                    if not cleaned and index < total:
                        stop_note = (
                            f"前一分段 {label} 的结果弹窗未能关闭，页面状态无法确认；"
                            "本分段未执行，未提交生成波次，不自动重跑。"
                        )
                        warnings.append(
                            f"已停止剩余 {total - index} 个分段，已确认的波次仍保留；"
                            "请检查页面和结果后仅处理未执行分段。"
                        )
                        for remaining in segments[index:]:
                            outcomes.append(SegmentWaveOutcome(
                                channel=str(remaining.get("channel", "")),
                                seg_name=str(remaining.get("seg_name", "")),
                                order_count=sum(
                                    bool(str(no).strip())
                                    for no in (remaining.get("order_nos") or [])
                                ),
                                note=stop_note,
                            ))
                        break
                if note:
                    outcomes.append(SegmentWaveOutcome(
                        channel=channel, seg_name=seg_name,
                        order_count=len(order_nos), wave_no=None, note=note,
                    ))
                    if submitted:
                        raise AutomationError(f"分段 {label} 已尝试提交但结果未确认：{note}。已停止后续分段，请人工核对；不会直接重试提交。")
                    await progress(
                        "segment_failed",
                        f"分段 {label} 失败：{note}。本轮不重试该分段，恢复页面后继续；任务结束后可手动重试未完成节点。",
                    )
                    try:
                        await page.goto(cfg.target_url, timeout=cfg.timeouts_ms.navigation)
                        await self._wait_for_page_ready(page, progress)
                        await self._select_pending_tab(page)
                        # 整页重新加载可能重置条/页；这里是新页面状态，需重新确认一次。
                        await self._set_page_size(page)
                    except Exception as recover_exc:
                        raise AutomationError(
                            f"分段 {label} 失败，且页面恢复失败：{recover_exc}"
                        )
                # 已实际执行过搜索的分段才更新对照值（跳过分段未动页面，结果仍是更早的查询）
                prev_count = len(order_nos)

            generated = sum(1 for o in outcomes if o.wave_no)
            failed = len(outcomes) - generated
            message = (
                f"生成波次完成：{generated}/{len(outcomes)} 个分段成功。"
                if not failed
                else f"生成波次部分完成：{generated}/{len(outcomes)} 个分段成功，{failed} 个分段失败（详见结果明细）。"
            )
            return WaveGenerateResult(
                mode="generate_waves",
                current_url=page.url,
                message=message,
                completed_at=datetime.now().astimezone().isoformat(),
                segments=outcomes,
                generated_count=generated,
                failed_count=failed,
                warnings=warnings,
            )

    async def _wait_for_page_ready(self, page: Page, progress: ProgressCallback) -> None:
        """等待业务页面可用（页签/搜索栏出现）；超时提示可能需要在弹出浏览器中登录。"""
        cfg = self.config
        await progress(
            "waiting_login",
            "正在等待订单页面就绪。若自动打开的浏览器停在登录页，请登录后保持窗口开启。",
        )
        anchor = page.locator('[role="tab"], .ak-advanced-input__multi')
        try:
            await anchor.first.wait_for(state="visible", timeout=cfg.timeouts_ms.login)
        except PlaywrightTimeoutError as exc:
            raise AutomationError("等待登录/页面就绪超时，未找到业务页面元素。") from exc
        await wait_for_loading(
            page, cfg.selectors.loading_mask, cfg.timeouts_ms.navigation,
            "订单页面加载超时，仍检测到加载遮罩。",
        )

    async def _ensure_no_blocking_dialog(self, page: Page) -> None:
        """开工前检查是否存在非流程内的系统弹窗（如初始化引导），有则快速停止。"""
        dialog = page.locator('.el-dialog:visible, .vxe-modal--wrapper:visible, .el-message-box:visible')
        try:
            if await dialog.count() == 0:
                return
            text = " ".join((await dialog.first.inner_text(timeout=2000)).split())[:200]
        except Exception:
            return
        if text:
            raise AutomationError(
                f"页面存在未处理的系统弹窗，已停止（请先在 WMS 中处理）：{text}"
            )

    # 只在待处理列表生成；已取消数量用于解释计划数与待处理数的差额。
    async def _select_pending_tab(self, page: Page) -> None:
        cfg = self.config
        tab = page.locator('[role="tab"]', has_text=cfg.pending_tab_text)
        try:
            await tab.first.wait_for(state="visible", timeout=cfg.timeouts_ms.action)
        except PlaywrightTimeoutError as exc:
            raise AutomationError(f"“{cfg.pending_tab_text}”页签不可见，已停止。") from exc
        if await tab.count() != 1:
            raise AutomationError(f"“{cfg.pending_tab_text}”页签不唯一或不存在，已停止。")
        await tab.click(timeout=cfg.timeouts_ms.action)
        await wait_for_loading(
            page, cfg.selectors.loading_mask, cfg.timeouts_ms.navigation,
            "切换页签后页面加载超时。",
        )

    async def _set_page_size(self, page: Page) -> None:
        # 同一页面内搜索/分段会继承“条/页”设置；仅在新页面加载后设置一次。
        # 全选只作用于当前页；必须设置并读回真实页容量，否则默认 20 条会生成短波次。
        cfg = self.config
        sel = cfg.selectors
        size_containers = page.locator(sel.pagination_size)
        if await size_containers.count() != 1:
            raise AutomationError("无法唯一定位右下角每页条数控件，已停止。")
        size_container = size_containers.first
        size_select = size_container.locator(sel.pagination_size_select)
        size_input = size_container.locator(sel.pagination_size_input)
        if await size_select.count() != 1 or await size_input.count() != 1:
            raise AutomationError("右下角每页条数控件结构异常，已停止。")

        # 必须读取输入框的真实 value；容器 textContent 同时包含隐藏的
        # 所有下拉选项，用 has_text 会把“20条/页”误判成“1000条/页”。
        try:
            current = (await size_input.input_value(timeout=cfg.timeouts_ms.action)).strip()
        except PlaywrightTimeoutError as exc:
            raise AutomationError("无法读取右下角当前每页条数，已停止。") from exc
        if current == cfg.page_size_option:
            return

        exact_option = re.compile(rf"^\s*{re.escape(cfg.page_size_option)}\s*$")
        # 展开后 WMS 会把选项容器移到页面根部，必须全局定位。
        option = page.locator(sel.pagination_size_options).filter(
            has_text=exact_option
        ).first
        applied = False
        for _attempt in range(3):
            await size_input.click(timeout=cfg.timeouts_ms.action)
            try:
                await option.wait_for(state="visible", timeout=3000)
                await option.click(timeout=cfg.timeouts_ms.action)
                applied = True
                break
            except PlaywrightTimeoutError:
                await page.keyboard.press("Escape")
                await page.wait_for_timeout(600)
        if not applied:
            raise AutomationError(f"无法设置每页显示“{cfg.page_size_option}”。")

        current = await wait_for_input_value(
            size_input, cfg.page_size_option, cfg.timeouts_ms.search_result
        )
        if current != cfg.page_size_option:
            raise AutomationError(
                f"每页显示“{cfg.page_size_option}”未生效（当前为“{current or '未读取'}”）。"
            )
        await wait_for_loading(
            page, cfg.selectors.loading_mask, cfg.timeouts_ms.search_result,
            "调整每页条数后页面加载超时。",
        )

    # 单分段：搜索 → 待处理数量核对 → 全选及已选数核对 → 提交和确认波次。
    # 提交前的查询故障与提交后结果未知必须分开处理，后者不能自动重做。
    async def _generate_one(
        self,
        page: Page,
        order_nos: list[str],
        label: str,
        progress: ProgressCallback,
        *,
        prev_expected: int | None = None,
        reckless: bool = False,
    ) -> str | None:
        cfg = self.config
        sel = cfg.selectors
        timeouts = cfg.timeouts_ms

        # 1) 定位出库单号搜索栏（页面存在多个高级搜索栏，需按标签精确定位）
        component = page.locator(sel.outbound_search_component)
        if await component.count() != 1:
            raise AutomationError("出库单号搜索栏不唯一或不存在（可能存在多个高级搜索栏）。")
        search_input = component.locator(sel.search_input).first
        if await search_input.count() == 0:
            raise AutomationError("出库单号搜索输入框未找到。")
        try:
            await search_input.wait_for(state="visible", timeout=timeouts.action)
        except PlaywrightTimeoutError as exc:
            raise AutomationError("出库单号搜索输入框不可见，已停止。") from exc
        if await search_input.is_disabled():
            raise AutomationError("出库单号搜索输入框处于禁用状态（可能有弹窗遮挡或页面未就绪）。")
        await search_input.click(timeout=timeouts.action)

        # 2) 打开“多项精确搜索”弹层并粘贴（一行一项，单次上限 700 行 → 分块累计）
        filter_icon = component.locator(sel.advanced_filter_icon).first
        if await filter_icon.count() != 1:
            raise AutomationError("多项搜索按钮不唯一或不存在。")
        textarea = page.locator(sel.multi_search_textarea).first

        planned_expected = len(order_nos)
        search_total = 0
        for chunk in chunk_list(order_nos, cfg.multi_search_max_lines):
            if reckless:
                # 莽撞模式只依赖全选后的“已选 X 条”，不读取“共 X 条”。
                await self._search_chunk(
                    page, textarea, filter_icon, chunk, label,
                    prev_expected=prev_expected, progress=progress, reckless=True,
                )
            else:
                search_total = await self._search_chunk(
                    page, textarea, filter_icon, chunk, label,
                    prev_expected=prev_expected, progress=progress,
                )

        # 3) 同一页面内搜索不会重置“条/页”，启动时已设置并读回 1000 条/页；
        # 这里不再每段重复设置。只有整页重新加载后才需要重新确认。
        if not reckless:
            current_total = await self._read_search_total(page, sel, timeouts)
            if current_total is None:
                raise AutomationError(f"分段 {label}：搜索后无法读取搜索结果总数，已停止。")
            if current_total == 0:
                raise AutomationError(f"分段 {label}：搜索后搜索结果为 0 条，已停止。")
            if current_total != search_total:
                raise AutomationError(
                    f"分段 {label}：搜索后搜索结果数发生变化"
                    f"（待处理应为 {search_total}，当前为 {current_total}），已停止。"
                )
            search_total = current_total
        if reckless:
            await progress(
                "searching",
                f"莽撞模式：分段 {label} 已跳过搜索结果总数读取，准备全选。",
            )
        select_all = await self._unique_visible_target(
            page.locator(sel.select_all_checkbox), "表头全选框", timeouts.action,
        )
        await select_all.click(timeout=timeouts.action)
        await self._verify_selected_total(
            page, label, planned_expected if reckless else search_total,
            progress=progress, reckless=reckless,
            planned_expected=planned_expected if reckless else None,
            search_total=None if reckless else search_total,
        )

        # 4) 生成波次 → 按勾选数据
        gen_btn = page.locator(sel.generate_wave_button)
        if await gen_btn.count() != 1:
            raise AutomationError("“生成波次”按钮不唯一或不存在。")
        await gen_btn.click(timeout=timeouts.action)
        by_selection = page.locator(sel.generate_by_selection_item)
        if await by_selection.count() != 1:
            raise AutomationError("“按勾选数据”选项不唯一或不存在。")
        await by_selection.click(timeout=timeouts.action)

        # 5) 只在唯一、含排序规则的生成配置框内调整规则。
        dialog_candidates = page.locator(sel.wave_dialog).filter(
            has=page.locator(sel.sort_rule_rows).or_(page.locator(sel.sort_rule_add_btn)),
        )
        dialog = await self._unique_visible_target(
            dialog_candidates, "生成波次配置框", timeouts.dialog,
        )
        await self._ensure_sort_rules(page, label, dialog=dialog)

        # 6) 确定生成（生产提交点，唯一一次）
        # 规则调整期间若出现多个配置框，同样不能选择第一个继续提交。
        dialog = await self._unique_visible_target(dialog_candidates, "生成波次配置框", timeouts.dialog)
        confirm = await self._unique_visible_target(
            page.locator(sel.wave_confirm_button).and_(dialog.locator("button")).filter(
                has_text=re.compile(r"^\s*确定\s*$"),
            ),
            "生成波次“确定”按钮", timeouts.dialog,
        )
        # Persist the uncertainty boundary BEFORE the production click. A timeout
        # or lost response after this point must never permit a blind resubmit.
        await progress("wave_submitting", label)
        await confirm.click(timeout=timeouts.action)

        # 7) 提取后立即交回 run 保存；页面收尾必须在确认记录之后。
        return await self._extract_wave_no(page, label)

    @staticmethod
    async def _unique_visible_target(candidates: Locator, label: str, timeout_ms: int) -> Locator:
        """等待候选出现后检查完整集合，返回未切片定位器以保留点击时严格校验。"""
        visible = candidates.filter(visible=True)
        try:
            # first 仅用于等待至少一个出现，绝不将它用于 count 或点击。
            await visible.first.wait_for(state="visible", timeout=timeout_ms)
        except PlaywrightTimeoutError as exc:
            raise AutomationError(f"{label}不可见或不存在，未提交生成波次。") from exc
        count = await visible.count()
        if count != 1:
            raise AutomationError(f"{label}不唯一或不存在（{count} 个候选），未提交生成波次。")
        if await visible.is_disabled():
            raise AutomationError(f"{label}不可用，未提交生成波次。")
        return visible

    async def _close_visible_dialogs(self, page: Page) -> None:
        """关闭当前可见的系统弹窗（点关闭按钮，失败则按 Escape），最多尝试 3 轮。"""
        dialogs = page.locator(
            '.el-dialog:visible, .vxe-modal--wrapper:visible, '
            '.el-message-box:visible, .el-message:visible'
        )
        for _round in range(3):
            count = await dialogs.count()
            if count == 0:
                return
            closed = False
            for index in range(count):
                dlg = dialogs.nth(index)
                close_btn = dlg.locator(
                    '.el-dialog__headerbtn, .el-message-box__headerbtn, '
                    'button.el-message__closeBtn, .vxe-modal--header-right'
                )
                if await close_btn.count() == 0:
                    continue
                try:
                    await close_btn.first.click(timeout=2000)
                    closed = True
                except Exception:
                    continue
            if not closed:
                try:
                    await page.keyboard.press("Escape")
                except Exception:
                    pass
            await page.wait_for_timeout(600)
        if await dialogs.count():
            raise AutomationError("结果弹窗在 3 次关闭尝试后仍可见。")

    async def _search_chunk(
        self,
        page: Page,
        textarea: Locator,
        filter_icon: Locator,
        chunk: list[str],
        label: str,
        *,
        prev_expected: int | None,
        progress: ProgressCallback,
        reckless: bool = False,
    ) -> int:
        """粘贴一批出库单号并查询，核对结果数量；疑似读到上一次查询的残留时重查一次。

        安全边界：重查只重新粘贴同一批单号并再次点击“搜索”，绝不重复提交生成波次；
        单块最多执行 2 次查询，仍未生效则停止。
        """
        cfg = self.config
        sel = cfg.selectors
        timeouts = cfg.timeouts_ms
        for attempt in range(2):
            # 弹层已打开则不再点击（按钮是开合切换，重复点击会关闭弹层）
            try:
                await textarea.wait_for(state="visible", timeout=1500)
            except PlaywrightTimeoutError:
                await filter_icon.click(timeout=timeouts.action)
                await textarea.wait_for(state="visible", timeout=timeouts.dialog)
            if await textarea.is_disabled():
                raise AutomationError("多项搜索输入框处于禁用状态，请检查页面状态。")
            await textarea.fill("\n".join(chunk))
            search_btn = page.locator(sel.multi_search_button).first
            if await search_btn.count() != 1 or await search_btn.is_disabled():
                raise AutomationError("多项搜索的“搜索”按钮不可用。")
            await search_btn.click(timeout=timeouts.action)
            await wait_for_loading(
                page, sel.loading_mask, timeouts.search_result,
                f"分段 {label} 搜索后页面加载超时。",
            )
            if reckless:
                # 不读取“共 X 条”，搜索加载结束后直接进入全选和“已选”校验。
                return len(chunk)
            try:
                return await self._verify_search_total(
                    page, progress, label, len(chunk), prev_expected=prev_expected,
                )
            except SearchResultNotAppliedError as exc:
                if attempt == 1:
                    raise AutomationError(
                        f"{exc} 已自动重查一次仍未生效，已停止。"
                    ) from exc
                await progress(
                    "searching",
                    f"分段 {label}：搜索结果疑似残留上一次查询（总数 {prev_expected}），"
                    "重新粘贴查询并复核（不重复生成波次）。",
                )
        raise AutomationError(f"分段 {label}：搜索校验未完成，已停止。")

    async def _verify_search_total(
        self,
        page: Page,
        progress: ProgressCallback,
        label: str,
        expected: int,
        *,
        prev_expected: int | None = None,
    ) -> int:
        """搜索后核对结果数量。

        以右下角“共 X 条”为准（它与结果表同步刷新）：
        - X == 目标数 → 直接继续；
        - X != 目标数 → 短暂轮询等待结果加载完成（总数稳定或达到目标为止）：
          · 若仍不符，按页签（待处理/已取消）判定“部分订单已取消”情形。
            页签数字是异步刷新的，可能残留全局旧值，因此必须等到
            “待处理数 == 共 X 条”（说明页签已随本次搜索刷新）才可信，
            再按 待处理 + 已取消 == 目标数 判定取消情形；
          · 若总数恰等于上一分段数量，疑似读到上一次搜索的残留结果
            （查询未触发或未生效），抛 SearchResultNotAppliedError，
            由上层重新粘贴查询复核；
          · 其余情况立即停止。
        """
        sel = self.config.selectors
        timeouts = self.config.timeouts_ms

        total = await self._read_search_total(page, sel, timeouts)
        if total is None:
            raise AutomationError(
                f"分段 {label}：无法读取搜索结果总数（共 X 条），已停止。"
            )
        if total == expected:
            return total

        # 结果可能在加载中：轮询至总数稳定或达到目标（时长有上限）
        deadline = time.monotonic() + self.config.search_verify_wait_ms / 1000.0
        while time.monotonic() < deadline:
            await page.wait_for_timeout(500)
            cur = await self._read_search_total(page, sel, timeouts)
            if cur is None:
                continue
            if cur == expected:
                return cur
            if cur == total:
                break  # 连续两次读数相同 → 已稳定
            total = cur

        # 数量不符：等待页签数字与搜索结果一致（防读到全局残留值）
        pending: int | None = None
        cancelled: int | None = None
        for _ in range(30):
            pending = await self._tab_badge_count(page, self.config.pending_tab_text)
            cancelled = await self._tab_badge_count(page, "已取消")
            if pending == total:
                break
            await page.wait_for_timeout(300)

        if pending == total and cancelled is not None and pending + cancelled == expected:
            if cancelled > 0:
                await progress(
                    "segment_warning",
                    f"分段 {label}：有 {cancelled} 个订单已取消"
                    f"（共 {expected} 单，待处理 {pending} 单），继续生成波次。",
                )
            return pending

        if prev_expected is not None and total == prev_expected:
            raise SearchResultNotAppliedError(
                f"分段 {label}：搜索结果总数 {total} 与目标 {expected} 不一致"
                f"（待处理 {pending}、已取消 {cancelled}，"
                f"与上一分段数量 {prev_expected} 相同，疑似残留上一次搜索结果）。"
            )
        raise AutomationError(
            f"分段 {label}：搜索结果总数 {total} 与目标 {expected} 不一致"
            f"（待处理 {pending}、已取消 {cancelled}），"
            "搜索结果可能未正确生效或被清空，已停止。"
        )

    async def _verify_selected_total(
        self,
        page: Page,
        label: str,
        expected: int,
        *,
        progress: ProgressCallback | None = None,
        reckless: bool = False,
        planned_expected: int | None = None,
        search_total: int | None = None,
    ) -> None:
        """读取 WMS 显示的“已选 X 条”，在生产提交前核对实际勾选数。

        普通模式必须与传入的 expected（搜索确认后的待处理数）精确一致。
        莽撞模式跳过待处理/取消对账，只与计划单数比较：差 1–9 单记 warning
        后继续，差 10 单及以上停止；0 条和无法读取仍然停止。
        """
        target = planned_expected if reckless and planned_expected is not None else expected
        selected = page.locator(self.config.selectors.selected_total)
        if await selected.count() != 1:
            raise AutomationError(
                f"分段 {label}：无法唯一读取“已选 X 条”，未提交生成波次。"
            )

        deadline = time.monotonic() + self.config.search_verify_wait_ms / 1000.0
        actual: int | None = None
        while True:
            try:
                text = await selected.first.inner_text(timeout=self.config.timeouts_ms.action)
            except PlaywrightTimeoutError:
                text = ""
            match = re.search(r"已选\s*(\d+)\s*条", text or "")
            actual = int(match.group(1)) if match else None
            if actual == target:
                if (reckless and progress is not None and search_total is not None
                        and actual != search_total):
                    await progress(
                        "segment_warning",
                        f"莽撞模式：{label} 搜索结果 {search_total} 条，"
                        f"但 WMS 实际选中 {actual} 条；继续生成波次。",
                    )
                return
            if time.monotonic() >= deadline:
                break
            await page.wait_for_timeout(250)

        actual_text = str(actual) if actual is not None else "无法读取"
        if reckless:
            diff = abs(actual - target) if actual is not None else None
            if actual is not None and actual > 0 and diff is not None and diff <= 9:
                if progress is not None:
                    await progress(
                        "segment_warning",
                        f"莽撞模式：{label} 计划 {target} 单，"
                        f"已选 {actual} 单，差 {diff} 单；未提交前继续生成波次。",
                    )
                return
            raise AutomationError(
                f"莽撞模式：{label} 计划 {target} 单，"
                f"WMS 实际选中 {actual_text} 条，差 {diff if diff is not None else '未知'} 单；"
                "超过个位数容差或无法读取，未提交生成波次。"
            )

        raise AutomationError(
            f"分段 {label}：待处理应选中 {expected} 条，WMS 实际选中 {actual_text} 条，"
            "未提交生成波次。"
        )

    async def _read_search_total(
        self,
        page: Page,
        sel: WaveGenerationSelectorConfig,
        timeouts: WaveGenerationTimeoutConfig,
    ) -> int | None:
        """读取右下角“共 X 条”；解析失败短重试后返回 None。"""
        for _ in range(30):
            try:
                text = await page.locator(sel.pagination_total).first.inner_text(
                    timeout=timeouts.action
                )
                m = re.search(r"共\s*(\d+)\s*条", text or "")
                if m:
                    return int(m.group(1))
            except PlaywrightTimeoutError:
                pass
            await page.wait_for_timeout(300)
        return None

    async def _tab_badge_count(self, page: Page, tab_text: str) -> int | None:
        """读取页签文字旁括号内的数量（如“待处理 (123)”→123）；读不到返回 None。"""
        tabs = page.locator('[role="tab"]')
        try:
            count = await tabs.count()
        except Exception:
            return None
        for index in range(count):
            try:
                text = await tabs.nth(index).inner_text(timeout=1000)
            except Exception:
                continue
            if tab_text in text:
                m = re.search(r"\((\d+)\)", text)
                return int(m.group(1)) if m else None
        return None

    async def _ensure_sort_rules(self, page: Page, label: str, *, dialog: Locator | None = None) -> None:
        """确保配置框内两条排序规则生效：第一条库位、第二条 SKU*数量。

        实测该配置框默认已含两条规则；本方法读取现有标签并仅在缺失/不一致时修正。
        """
        cfg = self.config
        sel = cfg.selectors
        timeouts = cfg.timeouts_ms
        targets = ["库位", "SKU*数量"]
        scope = dialog if dialog is not None else page

        async def _current_labels() -> list[str]:
            rows = scope.locator(sel.sort_rule_rows)
            labels: list[str] = []
            for i in range(await rows.count()):
                lb = rows.nth(i).locator(sel.sort_rule_label).first
                try:
                    labels.append((await lb.inner_text(timeout=timeouts.action)).strip())
                except PlaywrightTimeoutError:
                    labels.append("")
            return labels

        for idx, target in enumerate(targets):
            labels = await _current_labels()
            current = labels[idx] if idx < len(labels) else ""
            if current == target:
                continue
            if idx >= len(labels):
                add_btn = await self._unique_visible_target(
                    scope.locator(sel.sort_rule_add_btn), "添加排序规则入口", timeouts.action,
                )
                await add_btn.click(timeout=timeouts.action)
                await page.wait_for_timeout(500)
            rows = scope.locator(sel.sort_rule_rows)
            if await rows.count() <= idx:
                raise AutomationError(f"分段 {label}：无法添加第 {idx + 1} 条排序规则。")
            await rows.nth(idx).locator(sel.sort_rule_select).first.click(timeout=timeouts.action)
            # 下拉层挂在页面根部；仅接受唯一且全文匹配的可见选项。
            visible = await self._unique_visible_target(
                page.locator('.el-select-dropdown .el-select-dropdown__item').filter(
                    has_text=re.compile(rf"^\s*{re.escape(target)}\s*$"),
                ), f"排序规则选项“{target}”", timeouts.action,
            )
            await visible.click(timeout=timeouts.action)
            await page.wait_for_timeout(400)
        if await _current_labels() != targets:
            raise AutomationError(f"分段 {label}：排序规则未确认为库位、SKU*数量，未提交生成波次。")

    async def _extract_wave_no(self, page: Page, label: str) -> str | None:
        """等待波次生成结果弹窗并提取 W+13 位波次号。"""
        cfg = self.config
        sel = cfg.selectors
        timeouts = cfg.timeouts_ms
        pattern = re.compile(cfg.wave_no_pattern)
        deadline = time.monotonic() + timeouts.wave_generation / 1000
        last_text = ""
        while time.monotonic() < deadline:
            container = page.locator(sel.result_text).first
            try:
                text = await container.inner_text(timeout=timeouts.action)
            except PlaywrightTimeoutError:
                text = ""
            if text:
                last_text = text
                match = pattern.search(text)
                if match:
                    return match.group(0)
            await page.wait_for_timeout(1000)
        # 结果弹窗文本里没有波次号：保留现场信息，安全停止
        snippet = last_text.replace("\n", " ")[:200]
        raise AutomationError(
            f"分段 {label}：生成波次后未在结果弹窗中找到波次号（W+13位数字）。"
            f"弹窗内容片段：{snippet}"
        )
