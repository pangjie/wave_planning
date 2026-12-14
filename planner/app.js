/* =============================================================
 * 波次规划工具界面
 * 业务逻辑（core.js）与桌面版完全一致；概览、矩阵与任务状态实时联动，
 * 高频交互优先就地更新，避免扰动页面结构。
 * ============================================================= */
(function () {
  'use strict';

  var $ = function (id) { return document.getElementById(id); };
  var THEME_STORAGE_KEY = 'wave-planner-theme';
  var THEME_IDS = ['dracula', 'yellow', 'jade', 'reddust', 'seaclear'];
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  /* 渠道终端文本色 */
  var CH_TEXT_COLOR = {
    'CBT': '#c4b5fd', 'CBS': '#86efac', 'SwiftX': '#93c5fd', 'SpeedX': '#fdba74',
    'YanWen': '#5eead4', 'Gofo': '#67e8f9', 'UPS': '#a5b4fc', 'USPS': '#6ee7b7',
    'USPS-H': '#fdba74', 'USPS-G': '#6ee7b7',
    'Fedex': '#fda4af', '0024': '#f9a8d4', 'UniUni': '#7dd3fc', 'BFE': '#fde68a', '未识别': '#9ca3af', '普通': '#cbd5e1'
  };
  function chColor(id) { return CH_TEXT_COLOR[id] || '#c9d1d9'; }

  /* ---------- 状态 ---------- */
  // records/qtyMap 是导入底稿；modes 是两种渠道模式各自的参数、排序和勾选状态。
  // analysis 是可丢弃的派生缓存。改参数需 invalidate，改源勾选需 invalidateOrdinary。
  // waveNos 仅属于当前 batch_id + plan_id，不能跨导入或跨规划复用。
  function makeModeState() {
    return {
      unified: Object.assign({},DEFAULT_UNIFIED),
      per: new Map(),
      order: { sortMode: 'fixed', custom: false, list: [] },
      sel: { channels: new Set(), segs: new Set(), seenChannels: new Set(), seenSegs: new Set() }
    };
  }
  var uspsSplitDefault = true;
  try { uspsSplitDefault = localStorage.getItem('wave-usps-split') !== 'off'; } catch (e) { }
  var PAPER_SEGMENT_LIMIT = 700; // WMS 多项搜索单次上限，站点强制设定
  var paperStrategyRequested = 'sku';
  try { paperStrategyRequested = localStorage.getItem('wave-paper-strategy') === 'location' ? 'location' : 'sku'; } catch (e) { }
  var recklessDefault = false;
  try { recklessDefault = localStorage.getItem('wave-reckless') === 'on'; } catch (e) { }
  var state = {
    uspsSplit: uspsSplitDefault,
    generationMode: 'channel',
    reckless: recklessDefault,
    waveNos: new Map(),  // 分段键(chId|segName) -> 波次号（生成波次后回填）
    records: [],
    qtyMap: {},
    merged: false,
    ordinaryEvolved: true,
    paperStrategy: 'sku',
    locationData: null,
    locationReady: false,
    locationError: null,
    lastPaperWarningSig: null,
    modes: { normal: makeModeState(), merged: makeModeState() },
    analysis: { normal: null, merged: null, ordinary: null }
  };

  function modeKey() { return state.merged ? 'merged' : 'normal'; }
  // 每次导入都有独立身份；计划改动产生新身份，不用名称猜测旧波次归属。
  function newPlanId() {
    return Date.now().toString(36) + '-' + Math.random().toString(36).slice(2) + '-' + Math.random().toString(36).slice(2);
  }
  function planIdentity() {
    // 签名描述“当前规划”，不是订单内容的永久哈希。签名变化就换身份并清波次标记，
    // 防止同名分段重新分配订单后，把旧任务的波次号误填到新分段。
    if (!state.batchId) state.batchId = newPlanId();
    var m = ms();
    var signature = JSON.stringify([state.batchId, state.merged, state.ordinaryEvolved, state.uspsSplit,
      state.paperStrategy,
      state.generationMode,
      state.paperStrategy === 'location' && state.locationData ? state.locationData.version : null,
      m.unified, Array.from(m.per), m.order, Array.from(m.sel.channels).sort(), Array.from(m.sel.segs).sort()]);
    if (state.planSignature !== signature) {
      state.planSignature = signature;
      state.planId = newPlanId();
      state.waveNos = new Map();
      document.querySelectorAll('.seg-line.waved').forEach(function (el) { el.classList.remove('waved'); });
      if (wms) wmsInvalidateHistoryReads(false);
    }
    return { batch_id: state.batchId, plan_id: state.planId };
  }
  function planQuery(identity) {
    return '?batch_id=' + encodeURIComponent(identity.batch_id) + '&plan_id=' + encodeURIComponent(identity.plan_id);
  }
  function sameOrders(left, right) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false;
    var orders = new Set(left);
    return orders.size === left.length && new Set(right).size === right.length && right.every(function (no) { return orders.has(no); });
  }
  function matchesCurrentSegment(identity, segment) {
    var current = planIdentity();
    if (!identity || identity.batch_id !== current.batch_id || identity.plan_id !== current.plan_id) return false;
    return wmsEffectiveSegments().some(function (s) {
      return s.channel === segment.channel && s.seg_name === segment.seg_name && sameOrders(s.order_nos, segment.order_nos);
    });
  }
  function jobSegmentMatches(job, outcome) {
    var segment = (job.segments || []).find(function (s) { return s.channel === outcome.channel && s.seg_name === outcome.seg_name; });
    return !!segment && matchesCurrentSegment(job, segment);
  }
  function ms() { return state.modes[modeKey()]; }
  function paramsResolver(key) {
    var m = state.modes[key];
    return function (id) { return m.per.get(id) || m.unified; };
  }
  function getAnalysis(key) {
    // 普通渠道依赖源分段最终勾选状态：先初始化源选择，再计算关闭订单集合。
    // 若顺序颠倒，新分段会暂时被当成关闭，造成普通数量直到下一次点击才恢复。
    key = key === 'merged' ? 'merged' : 'normal';
    if (!state.analysis[key]) {
      state.analysis[key] = analyze(state.records, state.qtyMap, key, paramsResolver(key), state.uspsSplit,
        state.paperStrategy, state.locationData);
    }
    if (key === 'normal' && state.ordinaryEvolved) {
      if (!state.analysis.ordinary) {
        var normalMode = state.modes.normal;
        // Source segments must receive their default selection before deciding
        // which orders are disabled and therefore absorbed by Ordinary.
        syncSelection(state.analysis.normal, normalMode);
        state.analysis.ordinary = buildOrdinaryEvolvedAnalysis(
          state.analysis.normal, state.records, state.qtyMap, paramsResolver('normal'),
          normalMode.sel.channels, normalMode.sel.segs,
          state.paperStrategy, state.locationData
        );
      }
      return state.analysis.ordinary;
    }
    return state.analysis[key];
  }
  function curAnalysis() { return getAnalysis(modeKey()); }
  function invalidate(key) {
    state.analysis[key] = null;
    if (key === 'normal') state.analysis.ordinary = null;
  }
  function invalidateOrdinary() { state.analysis.ordinary = null; }

  /* ---------- 单件库位优先：本地库位表 ---------- */
  function applyLocationData(data) {
    if (!data || typeof data.version !== 'string') {
      throw new Error('库位表格式无效');
    }
    // priority 字段缺失时按空优先级处理：B 仍应可用，所有分量排最顶部。
    state.locationData = {
      version: data.version,
      source: data.source || '',
      count: data.count || 0,
      priority: data.priority && typeof data.priority === 'object' ? data.priority : {},
      nonPicking: Array.isArray(data.nonPicking) ? data.nonPicking : []
    };
    state.locationReady = true;
    state.locationError = null;
    var wantLocation = paperStrategyRequested === 'location';
    // 缺推荐库位/缺优先级的分量由 paperLocationSegments 排到最顶部；
    // 只要库位表可用，就不能因为订单没有库位而禁用库位优先模式。
    state.paperStrategy = wantLocation ? 'location' : 'sku';
    invalidate('normal'); invalidate('merged');
    render();
    if (state.paperStrategy === 'location') status('库位表已加载，已使用库位优先策略。', 'ok');
  }
  function loadLocationTable() {
    // 库位表是内部数据：同源 fetch 本地 JSON，不嵌入 HTML、不写 localStorage。
    if (typeof window !== 'undefined' && window.LOCATION_PRIORITY_DATA) {
      try { applyLocationData(window.LOCATION_PRIORITY_DATA); } catch (e) {
        state.locationError = e.message;
        render();
      }
      return;
    }
    if (typeof location === 'undefined' || typeof fetch !== 'function' ||
        location.protocol === 'file:') {
      state.locationError = '离线单文件不支持库位优先';
      render();
      return;
    }
    fetch('location-priority.json', { cache: 'no-store' }).then(function (r) {
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return r.json();
    }).then(function (data) {
      applyLocationData(data);
    }).catch(function (e) {
      state.locationReady = false;
      state.locationData = null;
      state.locationError = e.message;
      if (state.paperStrategy === 'location') state.paperStrategy = 'sku';
      invalidate('normal'); invalidate('merged');
      render();
      status('库位表未加载，库位优先不可用：' + e.message, 'warn');
    });
  }
  function setPaperStrategy(next) {
    next = next === 'location' ? 'location' : 'sku';
    if (next === state.paperStrategy) return;
    if (next === 'location') {
      if (!state.locationReady) { status('库位表未加载，不能使用库位优先。', 'err'); return; }
    }
    var oldOrdinary = state.ordinaryEvolved
      ? curAnalysis().channels.filter(function (c) { return c.id === '普通'; })[0]
      : null;
    wmsClearWaveHistory();
    state.paperStrategy = next;
    try { localStorage.setItem('wave-paper-strategy', next); } catch (e) { }
    invalidate('normal'); invalidate('merged');
    resetPaperSelection(null, oldOrdinary);
    render();
    status(next === 'location' ? '单件已切换为库位优先。' : '单件已切换为 SKU 均衡。', 'ok');
  }

  /* ---------- 渠道顺序 ---------- */
  function orderedChannels(a, orderState) {
    var sortMode = orderState.sortMode === 'desc' ? 'desc' : 'fixed';
    if (!orderState.custom || !orderState.list.length) {
      return sortChannelsForDisplay(a.channels.slice(), a.mode, sortMode);
    }
    var byId = new Map(a.channels.map(function (c) { return [c.id, c]; }));
    var out = [], used = new Set();
    orderState.list.forEach(function (id) {
      var c = byId.get(id);
      if (c) { out.push(c); used.add(id); }
    });
    var news = a.channels.filter(function (c) { return !used.has(c.id); });
    sortChannelsForDisplay(news, a.mode, 'fixed');
    /* 新增渠道按固定业务位置插入现有手动顺序；不能简单追加到末尾，
       否则新渠道会排到 SpeedX 后面，破坏固定业务顺序。 */
    var fixedRank = new Map(sortChannelsForDisplay(a.channels.slice(), a.mode, 'fixed').map(function (c, i) { return [c.id, i]; }));
    news.forEach(function (ch) {
      var rank = fixedRank.get(ch.id);
      var at = out.length;
      if (rank !== undefined) {
        for (var i = 0; i < out.length; i++) {
          var existing = fixedRank.get(out[i].id);
          if (existing !== undefined && existing > rank) { at = i; break; }
        }
      }
      out.splice(at, 0, ch);
    });
    /* 手动排序也不能改变「未识别」绝对置底的规则。 */
    var unknown = out.filter(function (c) { return c.id === '未识别'; });
    return out.filter(function (c) { return c.id !== '未识别'; }).concat(unknown);
  }

  /* ---------- 参数读写 ---------- */
  function parseParam(p, v, unified) {
    if (p === 'absorb') {
      var a = Math.round(Number(v));
      if (!isFinite(a) || a < 1 || a > 4) return unified.absorb;
      return a;
    }
    var n = Math.floor(Number(v));
    if (!isFinite(n) || n < minOf(p)) return unified[p];
    return n;
  }
  function setUnified(p, v) {
    var key = modeKey();
    var m = ms();
    var val = parseParam(p, v, m.unified);
    var oldOrdinary=p==='paperSegs' && state.ordinaryEvolved ? curAnalysis().channels.find(function(c){return c.id==='普通';}) : null;
    wmsClearWaveHistory();  // 重新分段后旧波次号不再对应新分段
    m.unified[p] = val;
    getAnalysis(key).channels.forEach(function (ch) {
      var pp = m.per.get(ch.id);
      if (!pp) { pp = Object.assign({}, m.unified); m.per.set(ch.id, pp); }
      pp[p] = val;
    });
    invalidate(key);
    if(p==='paperSegs') resetPaperSelection(null,oldOrdinary);
    render();
  }
  function setChannelParam(chId, p, v) {
    var key = modeKey();
    var m = ms();
    var oldOrdinary=p==='paperSegs' && state.ordinaryEvolved ? curAnalysis().channels.find(function(c){return c.id==='普通';}) : null;
    var pp = m.per.get(chId);
    if (!pp) { pp = Object.assign({}, m.unified); m.per.set(chId, pp); }
    wmsClearWaveHistory();  // 重新分段后旧波次号不再对应新分段
    pp[p] = parseParam(p, v, m.unified);
    invalidate(key);
    if(p==='paperSegs') resetPaperSelection(chId,oldOrdinary);
    render();
  }
  function resetPaperSelection(chId,oldOrdinary) {
    // 单件段数改变后，旧的“paper-N”名称可能对应完全不同的订单。
    // 删除这些名称的已见/勾选记忆，让新段重新默认激活；渠道总开关保持不变。
    // 普通中同名但订单集合变化的段也需重新激活，不能沿用旧段的关闭状态。
    var m=ms();
    [m.sel.segs,m.sel.seenSegs].forEach(function(set){
      Array.from(set).forEach(function(key){
        var parts=key.split('|');
        if((!chId||parts[0]===chId)&&parts[1].indexOf('单件paper-')===0) set.delete(key);
      });
    });
    // Source selections must be rebuilt before Ordinary collects disabled orders.
    invalidate(modeKey());
    var next=curAnalysis();syncSelection(next,m);
    if(oldOrdinary && !state.merged) {
      var ordinary=next.channels.find(function(c){return c.id==='普通';});
      if(ordinary) ordinary.segments.forEach(function(seg){
        var old=oldOrdinary.segByName.get(seg.name);
        if(!old||!sameOrders(old.orderNos,seg.orderNos)) m.sel.segs.add('普通|'+seg.name);
      });
    }
    status('单件已重新分段，受影响分段已勾选；渠道开关保持原状。','ok');
  }
  function stepOf(p) { return p === 'capacity' ? 100 : 1; }
  function minOf(p) { return stepOf(p); }
  function currentParam(chId, p) {
    var m = ms();
    return (chId ? (m.per.get(chId) || m.unified) : m.unified)[p];
  }
  function stepParam(chId, p, dir) {
    var next = currentParam(chId, p) + dir * stepOf(p);
    if (next < minOf(p)) next = minOf(p);
    if (chId) setChannelParam(chId, p, next);
    else setUnified(p, next);
  }
  function cycleAbsorb(chId) {
    var cur = currentParam(chId, 'absorb');
    var next = (cur % 4) + 1;
    if (chId) setChannelParam(chId, 'absorb', next);
    else setUnified('absorb', next);
  }

  /* ---------- 操作提示：只写日志；#status 仅保留隐藏兼容 ---------- */
  var statusTimer = null;
  var engineErrorLogged = false;
  function status(msg, kind) {
    var el = $('status');
    if (el) {
      el.textContent = msg || '';
      el.className = 'status' + (kind ? ' ' + kind : '');
    }
    clearTimeout(statusTimer);
    if (!msg) return;
    // 静态成功状态（库位表已加载、策略已切换、已导出等）不再提示、不写日志；
    // 只有问题/警告进入日志窗口，避免正常状态污染任务记录。
    if (kind === 'warn' || kind === 'err') {
      wmsLogLine(msg, kind === 'err' ? 'failed' : 'warn');
    }
    statusTimer = setTimeout(function () {
      if (el) { el.textContent = ''; el.className = 'status'; }
    }, 5000);
  }

  /* ---------- 纯视觉反馈（不参与订单、渠道与分段计算） ---------- */
  var reduceMotion = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  function metricMarkup(id, value, suffix) {
    return '<strong id="' + id + '" data-roll-value="' + value + '"><span class="metric-number">' + value +
      '</span><span class="metric-unit">' + suffix + '</span></strong>';
  }
  function collectMetricValues() {
    var values = {};
    Array.prototype.forEach.call(document.querySelectorAll('#dash [data-roll-value]'), function (el) {
      values[el.id] = Number(el.dataset.rollValue) || 0;
    });
    return values;
  }
  function animateMetric(el, target, fromValue) {
    if (!el) return;
    target = Math.max(0, Math.round(Number(target) || 0));
    var numberEl = el.querySelector('.metric-number');
    if (!numberEl) return;
    var current = fromValue == null ? Number(numberEl.textContent) : Number(fromValue);
    if (!isFinite(current)) current = target;
    current = Math.max(0, Math.round(current));
    el.dataset.rollValue = String(target);
    if (el._metricFrame) cancelAnimationFrame(el._metricFrame);
    if (reduceMotion || current === target) {
      numberEl.textContent = String(target);
      return;
    }
    var started = performance.now();
    var duration = 460;
    el.classList.remove('metric-rolling');
    void el.offsetWidth;
    el.classList.add('metric-rolling');
    function frame(now) {
      if (!el.isConnected) return;
      var p = Math.min(1, (now - started) / duration);
      var eased = 1 - Math.pow(1 - p, 3);
      numberEl.textContent = String(Math.round(current + (target - current) * eased));
      if (p < 1) el._metricFrame = requestAnimationFrame(frame);
      else {
        el._metricFrame = null;
        numberEl.textContent = String(target);
        setTimeout(function () { if (el.isConnected) el.classList.remove('metric-rolling'); }, 60);
      }
    }
    el._metricFrame = requestAnimationFrame(frame);
  }
  function animateRenderedMetrics(previous) {
    Array.prototype.forEach.call(document.querySelectorAll('#dash [data-roll-value]'), function (el) {
      var target = Number(el.dataset.rollValue) || 0;
      animateMetric(el, target, Object.prototype.hasOwnProperty.call(previous, el.id) ? previous[el.id] : 0);
    });
  }
  /* ---------- 导入 ---------- */
  function clearData() {
    wmsInvalidateHistoryReads();
    var keepN = state.modes.normal.unified;
    var keepM = state.modes.merged.unified;
    state.waveNos = new Map();
    state.batchId = newPlanId();
    state.planSignature = null;
    state.records = [];
    state.qtyMap = {};
    state.ordinaryEvolved = true;
    state.analysis = { normal: null, merged: null, ordinary: null };
    state.modes.normal = makeModeState();
    state.modes.merged = makeModeState();
    state.modes.normal.unified = keepN;
    state.modes.merged.unified = keepM;
  }
  function syncSelection(a, m) {
    // seen 集合区分“新出现，尚未设置默认值”和“用户主动关闭”。仅看 sel 会
    // 把主动关闭的分段在每次重绘时重新打开。
    m = m || ms();
    a.channels.forEach(function (ch) {
      if (!m.sel.seenChannels.has(ch.id)) {
        m.sel.seenChannels.add(ch.id);
        if (channelEnabledByDefault(ch)) m.sel.channels.add(ch.id);
      }
      ch.segments.forEach(function (s) {
        var k = ch.id + '|' + s.name;
        if (!m.sel.seenSegs.has(k)) { m.sel.seenSegs.add(k); m.sel.segs.add(k); }
      });
    });
  }
  function handleFile(file, onDone) {
    // 本地文件与截单下载共用此入口；只有成功解析后才建立新的导入批次。
    var reader = new FileReader();
    reader.onerror = function () { status('文件读取失败，请重试', 'err'); if(onDone) onDone(false); };
    reader.onload = function () {
      var loaded = false;
      try {
        var wb = XLSX.read(new Uint8Array(reader.result), { type: 'array' });
        var loc = locateSheet(wb);
        var hm = mapHeaders(loc.rows[0]);
        var br = buildRecords(loc.rows.slice(1), hm);
        if (!br.records.length) throw new Error('「出库单」工作表中没有有效订单数据');
        applyLocationDetails(wb, br.records);
        clearData();
        state.records = br.records;
        applyUspsSubdivision(state.records, state.uspsSplit);
        state.qtyMap = br.qtyMap;
        var a = getAnalysis(modeKey());
        syncSelection(a);
        /* 导入新订单文件即视为新一批：清理既往波次生成历史（本地状态 + 后端记录） */
        wmsClearWaveHistory();
        /* 导入成功仅记入日志（左上角不再显示文件名栏） */
        wmsLogLine('已导入 ' + file.name + '（' + br.records.length + ' 单）。', 'imported');
        loaded = true;
      } catch (e) {
        clearData();
        status('导入失败：' + (e && e.message ? e.message : '文件解析失败'), 'err');
      }
      render();
      if(onDone) onDone(loaded);
    };
    reader.readAsArrayBuffer(file);
  }

  /* =============================================================
   * 合并表：参数（左） + 渠道分段总览（右），按渠道对齐
   * ============================================================= */
  /* 渠道标签：开启=渠道配色，否掉=灰色（一致变色） */
  var OFF_TAG_COLOR = '#8b949e';
  function tagColor(id) {
    return ms().sel.channels.has(id) ? chColor(id) : OFF_TAG_COLOR;
  }
  function togHtml(state, dataAttr, title) {
    var glyph = state === 'on' ? '[x]' : (state === 'some' ? '[~]' : '[ ]');
    var checked = state === 'some' ? 'mixed' : (state === 'on' ? 'true' : 'false');
    return '<span class="tog ' + state + '" ' + dataAttr + ' role="checkbox" tabindex="0" aria-checked="' + checked +
      '" title="' + esc(title) + '">' + glyph + '</span>';
  }
  /* 页面显示名（仅影响显示，不影响逻辑与导出） */
  var UI_ABSORB_NAMES = { 1: '关闭', 2: '吸收', 3: '多件', 4: '全量' };
  var UI_TYPE_LABEL = { hot: '爆品', paper: '单件', multi: '多件', mix: '混件' };
  function uiSegName(name) { return String(name).replace('单件paper', '单件').replace(/-?\d+$/, ''); }

  /* ---------- 有效导出状态（渠道优先） ---------- */
  function segEffectiveOn(chId, segName) {
    var m = ms();
    return m.sel.channels.has(chId) && m.sel.segs.has(chId + '|' + segName);
  }
  function chMasterState() {
    var a = curAnalysis(), m = ms();
    var ids = a.channels.map(function (c) { return c.id; });
    if (!ids.length) return 'off';
    var on = ids.filter(function (id) { return m.sel.channels.has(id); }).length;
    return on === ids.length ? 'on' : (on > 0 ? 'some' : 'off');
  }
  function typeMasterState(t) {
    var a = curAnalysis(), m = ms();
    var total = 0, on = 0;
    a.channels.forEach(function (ch) {
      var chOn = m.sel.channels.has(ch.id);
      ch.byType[t].forEach(function (s) {
        total++;
        if (chOn && m.sel.segs.has(ch.id + '|' + s.name)) on++;
      });
    });
    if (!total) return 'off';
    return on === total ? 'on' : (on > 0 ? 'some' : 'off');
  }
  /* 仅统计有绿X（实际会导出）的分段 */
  function effectiveSegStats() {
    var m = ms();
    var a = curAnalysis();
    var st = { hot: { waves: 0, orders: 0 }, paper: { waves: 0, orders: 0 }, multi: { waves: 0, orders: 0 }, mix: { waves: 0, orders: 0 } };
    a.channels.forEach(function (ch) {
      var chOn = m.sel.channels.has(ch.id);
      TYPE_ORDER.forEach(function (t) {
        ch.byType[t].forEach(function (s) {
          if (chOn && m.sel.segs.has(ch.id + '|' + s.name)) { st[t].waves++; st[t].orders += s.orderCount; }
        });
      });
    });
    return st;
  }
  function paramCell(chId, p, val) {
    var atMin = val <= minOf(p);
    var shown = p === 'capacity' ? (val / 100) + 'H' : val;
    return '<span class="stepper">' +
      '<span class="arr arr-l' + (atMin ? ' limit' : '') + '" data-ch="' + esc(chId || '') + '" data-p="' + p +
      '" data-dir="-1" role="button" tabindex="0" title="减少 ' + stepOf(p) + '">◀</span>' +
      '<span class="pval">' + shown + '</span>' +
      '<span class="arr arr-r" data-ch="' + esc(chId || '') + '" data-p="' + p +
      '" data-dir="1" role="button" tabindex="0" title="增加 ' + stepOf(p) + '">▶</span></span>';
  }
  function absorbCell(chId, val) {
    return '<span class="aval" data-ch="' + esc(chId || '') + '" role="button" tabindex="0" title="单击切换档位（关闭 → 吸收 → 多件 → 全量）">' +
      UI_ABSORB_NAMES[val] + '</span>';
  }
  function segLineHtml(ch, s) {
    var key = ch.id + '|' + s.name;
    var effOn = segEffectiveOn(ch.id, s.name);
    var label = uiSegName(s.name) + '·' + s.orderCount + '·' + s.skuCount;
    return '<div class="seg-line ' + (effOn ? 'on' : 'off') + (state.waveNos.has(key) && effOn ? ' waved' : '') + '" data-seg="' + esc(key) +
      '" role="checkbox" tabindex="0" aria-checked="' + (effOn ? 'true' : 'false') + '" title="' + esc(s.name) +
      '（点击切换导出勾选）"><span class="seg-name">' + esc(label) + '</span></div>';
  }
  function typeHeadHtml(t) {
    var state = typeMasterState(t);
    return togHtml(state, 'data-master="t:' + t + '"', '点击全选/取消「' + UI_TYPE_LABEL[t] + '」类型全部分段') +
      '<span class="type-tog" data-master="t:' + t + '">' + UI_TYPE_LABEL[t] + '</span>';
  }
  function paperStrategyButtonHtml() {
    var location = state.paperStrategy === 'location';
    var disabled = !state.locationReady;
    var title = disabled
      ? '库位表未加载，暂只能使用 SKU 均衡'
      : (location ? '当前：库位优先；点击切换为 SKU 均衡' : '当前：SKU 均衡；点击切换为库位优先');
    return '<button type="button" class="paper-strategy-btn" data-strategy="' +
      (location ? 'location' : 'sku') + '"' + (disabled ? ' disabled' : '') +
      ' aria-label="单件分段策略" title="' + esc(title) + '">单件</button>';
  }
  function headerModeButtonHtml() {
    var merged = !!state.merged;
    return '<button type="button" class="header-toggle" id="headerModeToggle" data-mode-toggle aria-pressed="' +
      (merged ? 'true' : 'false') + '" title="当前：' + (merged ? '归并' : '拆分') +
      '；点击切换渠道模式">渠道<span class="header-state">·' + (merged ? '归并' : '拆分') + '</span></button>';
  }
  function headerSortButtonHtml() {
    var desc = ms().order.sortMode === 'desc';
    return '<button type="button" class="header-toggle" id="headerSortToggle" data-sort-toggle aria-pressed="' +
      (desc ? 'true' : 'false') + '" title="当前：' + (desc ? '降序' : '固定') +
      '；点击切换；手动拖动后再次点击可恢复规则排序">激活<span class="header-state">·' +
      (desc ? '降序' : '固定') + '</span></button>';
  }
  function effectiveOrderSum() {
    var m = ms();
    return selectedOrderCount(curAnalysis(), m.sel.channels, m.sel.segs);
  }
  function effectiveChannelOrderSum(ch) {
    var m = ms();
    return selectedOrderCountForChannel(ch, m.sel.channels, m.sel.segs);
  }
  function segTdHtml(ch, t) {
    var html = '';
    ch.byType[t].forEach(function (s) { html += segLineHtml(ch, s); });
    return html || '<span class="cell-dim">—</span>';
  }

  function dashHtml() {
    var a = curAnalysis();
    var m = ms();
    var chans = orderedChannels(a, m.order);
    var u = m.unified;
    var st = effectiveSegStats();

    var activeChans = residentChannels(Object.assign({}, a, { channels: chans }));
    var selectedChans = activeChans.filter(function (ch) { return m.sel.channels.has(ch.id); }).length;
    var selectedWaves = TYPE_ORDER.reduce(function (n, t) { return n + st[t].waves; }, 0);
    var selectedOrders = effectiveOrderSum();
    var selectedSkus = selectedSkuCount(a, state.records, m.sel.channels, m.sel.segs);
    var rows = '';
    /* 统一行 */
    rows += '<tr class="urowe">' +
      '<td><span class="dim">统一调整</span></td>' +
      '<td class="num" data-order-total>' + selectedOrders + '</td>' +
      '<td>' + paramCell('', 'capacity', u.capacity) + '</td>' +
      '<td>' + paramCell('', 'hotLine', u.hotLine) + '</td>' +
      '<td>' + paramCell('', 'paperSegs', u.paperSegs) + '</td>' +
      '<td>' + paramCell('', 'multiSegs', u.multiSegs) + '</td>' +
      '<td>' + paramCell('', 'mixSegs', u.mixSegs) + '</td>' +
      '<td>' + absorbCell('', u.absorb) + '</td>';
    TYPE_ORDER.forEach(function (t) {
      rows += '<td class="segtd"><span class="cell-dim type-count" data-t="' + t + '">' +
        '<span class="wc">' + st[t].waves + '波</span>/<span class="oc">' + st[t].orders + '单</span></span></td>';
    });
    rows += '</tr>';

    chans.forEach(function (ch) {
      var p = m.per.get(ch.id) || m.unified;
      var holdHint = !state.merged && ((!state.ordinaryEvolved && ch.id === '未识别') || (state.ordinaryEvolved && ch.id === '普通'))
        ? (state.ordinaryEvolved ? ' · 按住3秒退化为未识别' : ' · 按住3秒进化为普通') : '';
      if (!state.merged && /^USPS(?:-[HG])?$/.test(ch.id)) holdHint = ' · 按住3秒' + (state.uspsSplit ? '关闭' : '开启') + 'USPS细分';
      rows += '<tr class="prow' + (m.sel.channels.has(ch.id) ? '' : ' off') + '" data-ch="' + esc(ch.id) + '">' +
        '<td class="left"><div class="ch-cell">' +
        '<span class="chn" role="button" aria-pressed="' + (m.sel.channels.has(ch.id) ? 'true' : 'false') +
        '" tabindex="0" draggable="true" data-ch="' + esc(ch.id) + '" style="--chc:' + tagColor(ch.id) +
        '" title="点击切换渠道勾选 · 拖动排序 · 聚焦后 Alt+↑↓' + holdHint + '">' + esc(ch.id) + '</span></div></td>' +
        '<td class="num" data-channel-orders>' + effectiveChannelOrderSum(ch) + '</td>' +
        '<td>' + paramCell(ch.id, 'capacity', p.capacity) + '</td>' +
        '<td>' + paramCell(ch.id, 'hotLine', p.hotLine) + '</td>' +
        '<td title="按订单数均衡分段，同一 SKU 不拆散；全量吸收时单件并入混件">' + paramCell(ch.id, 'paperSegs', p.paperSegs) + '</td>' +
        '<td>' + paramCell(ch.id, 'multiSegs', p.multiSegs) + '</td>' +
        '<td>' + paramCell(ch.id, 'mixSegs', p.mixSegs) + '</td>' +
        '<td>' + absorbCell(ch.id, p.absorb) + '</td>';
      TYPE_ORDER.forEach(function (t) {
        rows += '<td class="segtd">' + segTdHtml(ch, t) + '</td>';
      });
      rows += '</tr>';
    });

    var head = '<tr>' +
      '<th class="left">' + togHtml(chMasterState(), 'data-master="ch"', '点击全选/取消全部渠道') +
      headerModeButtonHtml() + '</th>' +
      '<th>' + headerSortButtonHtml() + '</th>' +
      '<th title="仅限制爆品分段；单 SKU 超容量规则保持不变">容量</th>' +
      '<th>爆品</th>' +
      '<th class="paper-th">' + paperStrategyButtonHtml() + '</th>' +
      '<th>多件</th>' +
      '<th>混件</th>' +
      '<th>吸收</th>' +
      TYPE_ORDER.map(function (t) { return '<th class="type-head">' + typeHeadHtml(t) + '</th>'; }).join('') +
      '</tr>';

    return '<section class="dash-summary"><div class="summary-title"><strong>规划概览</strong><span>' +
      (state.merged ? '渠道归并' : '渠道拆分') + '</span></div>' +
      '<div class="metric-grid">' +
        '<div class="metric"><small>导入订单</small>' + metricMarkup('totalOrderMetric', state.records.length, '单') + '</div>' +
        '<div class="metric"><small>激活订单</small>' + metricMarkup('selectedOrderMetric', selectedOrders, '单') + '</div>' +
        '<div class="metric"><small>激活波次</small>' + metricMarkup('selectedWaveMetric', selectedWaves, '波') + '</div>' +
        '<div class="metric"><small>活跃SKU</small>' + metricMarkup('selectedSkuMetric', selectedSkus, '个') + '</div>' +
        '<div class="metric"><small>活跃渠道</small>' + metricMarkup('selectedChannelMetric', selectedChans, '/' + activeChans.length) + '</div>' +
      '</div></section>' +
      '<section class="matrix-panel"><div class="twrap"><table class="pt">' +
      '<colgroup><col style="width:9%"><col style="width:6%"><col style="width:6%">' +
      '<col style="width:6%"><col style="width:6%"><col style="width:6%"><col style="width:6%">' +
      '<col style="width:6%"><col style="width:12.25%"><col style="width:12.25%"><col style="width:12.25%"><col style="width:12.25%"></colgroup>' +
      '<thead>' + head + '</thead><tbody>' + rows + '</tbody></table></div></section>';
  }

  /* ---------- 渲染（保持滚动位置，结构稳定；空数据也显示表格骨架） ---------- */
  function renderDash() {
    var previousMetrics = collectMetricValues();
    $('dash').innerHTML = dashHtml();
    animateRenderedMetrics(previousMetrics);
  }
  function renderBar() {
    // 解析引擎异常属于问题，写入日志；不再占用侧栏底部固定状态区。
    if (typeof XLSX === 'undefined' && !engineErrorLogged) {
      engineErrorLogged = true;
      wmsLogLine('解析引擎未加载（XLSX 不可用），无法导入或导出订单。', 'failed');
    }
    var modeBtn = $('headerModeToggle');
    if (modeBtn) {
      var modeState = modeBtn.querySelector('.header-state');
      if (modeState) modeState.textContent = state.merged ? '·归并' : '·拆分';
      modeBtn.setAttribute('aria-pressed', state.merged ? 'true' : 'false');
      modeBtn.title = '当前：' + (state.merged ? '归并' : '拆分') + '；点击切换渠道模式';
    }
    var sortBtn = $('headerSortToggle');
    if (sortBtn) {
      var sortMode = ms().order.sortMode === 'desc' ? 'desc' : 'fixed';
      var sortState = sortBtn.querySelector('.header-state');
      if (sortState) sortState.textContent = sortMode === 'desc' ? '·降序' : '·固定';
      sortBtn.setAttribute('aria-pressed', sortMode === 'desc' ? 'true' : 'false');
      sortBtn.title = '当前：' + (sortMode === 'desc' ? '降序' : '固定') + '；点击切换；手动拖动后再次点击可恢复规则排序';
    }
    if (typeof wms !== 'undefined' && wms) updateHeaderModeLock();
    $('btnExport').disabled = !state.records.length;
  }
  function render() {
    var out = $('out');
    var oldTable = out.querySelector('.twrap');
    var tableTop = oldTable ? oldTable.scrollTop : 0;
    var tableLeft = oldTable ? oldTable.scrollLeft : 0;
    /* 调整参数产生的新分段/新渠道默认选中 */
    if (state.records.length) syncSelection(curAnalysis());
    planIdentity();
    renderDash();
    renderBar();
    var newTable = out.querySelector('.twrap');
    if (newTable) {
      newTable.scrollTop = tableTop;
      newTable.scrollLeft = tableLeft;
    }
    if (typeof wms !== 'undefined' && wms) wmsUpdateRunButton();
    logPaperWarnings(curAnalysis());
  }
  function logPaperWarnings(analysis) {
    // 库位异常只告警，不阻断；同一计划签名只写一次日志。
    if (typeof wms === 'undefined' || !wms) return;
    var warnings = (analysis && analysis.warnings) || [];
    if (!warnings.length) { state.lastPaperWarningSig = null; return; }
    var sig = (state.planSignature || '') + '|' + warnings.join('|');
    if (state.lastPaperWarningSig === sig) return;
    state.lastPaperWarningSig = sig;
    var shown = warnings.slice(0, 20).join('、');
    if (warnings.length > 20) shown += ' 等 ' + warnings.length + ' 个库位';
    wmsLogLine('单件库位告警：以下库位缺少优先级或无需拣货，库位优先仍已生效，相关订单已排在最顶部：' + shown + '。请检查订单推荐库位或更新库位表。', 'completed_with_warnings');
  }

  /* ---------- 导出 ---------- */
  function currentExportState() {
    var m = ms();
    return { channelSelected: m.sel.channels, segSelected: m.sel.segs, waveNos: state.waveNos,
      generationMode: state.generationMode };
  }
  function currentExportData() {
    planIdentity();
    var m = ms();
    var a = curAnalysis();
    /* 渠道顺序与网页显示一致（手动拖动后的顺序） */
    return buildExport(Object.assign({}, a, { channels: orderedChannels(a, m.order) }),
      currentExportState());
  }
  function doExport() {
    if (!state.records.length) { status('尚未导入订单文件', 'err'); return; }
    var data = currentExportData();
    if (!data) {
      status('没有可导出的分段：请先勾选渠道与分段', 'err');
      return;
    }
    try {
      downloadWorkbook(data);
      status('已导出 ' + data.filename, 'ok');
    } catch (err) {
      status('导出失败：' + (err && err.message ? err.message : err), 'err');
    }
  }

  /* =============================================================
   * 交互（就地更新优先，不重渲染）
   * ============================================================= */
  function updateMarksInPlace() {
    planIdentity();
    var oc = document.querySelector('#dash [data-order-total]');
    if (oc) oc.textContent = effectiveOrderSum();
    Array.prototype.forEach.call(document.querySelectorAll('#dash .prow[data-ch]'), function (row) {
      var ch = channelById(row.dataset.ch);
      var count = row.querySelector('[data-channel-orders]');
      if (ch && count) count.textContent = effectiveChannelOrderSum(ch);
    });
    var chEl = document.querySelector('#dash .tog[data-master="ch"]');
    if (chEl) setGlyphState(chEl, chMasterState());
    var st = effectiveSegStats();
    TYPE_ORDER.forEach(function (t) {
      var el = document.querySelector('#dash .tog[data-master="t:' + t + '"]');
      if (el) setGlyphState(el, typeMasterState(t));
      var c = document.querySelector('#dash .type-count[data-t="' + t + '"]');
      if (c) c.innerHTML = '<span class="wc">' + st[t].waves + '波</span>/<span class="oc">' + st[t].orders + '单</span>';
    });
    var selectedOrderMetric = $('selectedOrderMetric');
    if (selectedOrderMetric) animateMetric(selectedOrderMetric, effectiveOrderSum());
    var selectedWaveMetric = $('selectedWaveMetric');
    if (selectedWaveMetric) {
      var waves = TYPE_ORDER.reduce(function (n, t) { return n + st[t].waves; }, 0);
      animateMetric(selectedWaveMetric, waves);
    }
    var selectedSkuMetric = $('selectedSkuMetric');
    if (selectedSkuMetric) {
      var m = ms();
      animateMetric(selectedSkuMetric, selectedSkuCount(curAnalysis(), state.records, m.sel.channels, m.sel.segs));
    }
    var selectedChannelMetric = $('selectedChannelMetric');
    if (selectedChannelMetric) {
      var active = residentChannels(curAnalysis());
      var selected = active.filter(function (ch) { return ms().sel.channels.has(ch.id); }).length;
      var unit = selectedChannelMetric.querySelector('.metric-unit');
      if (unit) unit.textContent = '/' + active.length;
      animateMetric(selectedChannelMetric, selected);
    }
    if (typeof wms !== 'undefined' && wms) wmsUpdateRunButton();
  }
  function setGlyphState(el, state) {
    el.textContent = state === 'on' ? '[x]' : (state === 'some' ? '[~]' : '[ ]');
    el.classList.toggle('on', state === 'on');
    el.classList.toggle('some', state === 'some');
    el.classList.toggle('off', state === 'off');
    el.setAttribute('aria-checked', state === 'some' ? 'mixed' : (state === 'on' ? 'true' : 'false'));
  }
  function segElOf(key) {
    return document.querySelector('#dash .seg-line[data-seg="' + CSS.escape(key) + '"]');
  }
  function segParts(key) {
    var i = key.indexOf('|');
    return { chId: key.slice(0, i), segName: key.slice(i + 1) };
  }
  function refreshSegLine(key) {
    planIdentity();
    var el = segElOf(key);
    var p = segParts(key);
    var effOn = segEffectiveOn(p.chId, p.segName);
    if (el) {
      el.classList.toggle('on', effOn);
      el.classList.toggle('off', !effOn);
      el.classList.toggle('waved', state.waveNos.has(key) && effOn);
      el.setAttribute('aria-checked', effOn ? 'true' : 'false');
    }
  }
  function rerenderOrdinaryAfterSelection() {
    // 普通的订单池和分段结构可能一起变化，不能只改当前点击行的勾选图标。
    if (state.merged || !state.ordinaryEvolved) return false;
    invalidateOrdinary();
    wmsClearWaveHistory();
    render();
    return true;
  }
  /* 与类型全选框同模式：纯切换，无渠道联动；若某渠道全部分段被否掉，该渠道自动否掉 */
  function toggleSeg(key) {
    var m = ms();
    if (m.sel.segs.has(key)) m.sel.segs.delete(key);
    else m.sel.segs.add(key);
    refreshSegLine(key);
    autoDisableChannel(segParts(key).chId);
    if (rerenderOrdinaryAfterSelection()) return;
    updateMarksInPlace();
  }
  /* 渠道开关：点击开启 → 点亮渠道并选中其全部分段；点击关闭 → 只关渠道（分段状态保留） */
  function toggleChannel(id) {
    var m = ms();
    if (m.sel.channels.has(id)) {
      m.sel.channels.delete(id);
    } else {
      m.sel.channels.add(id);
      var ch = curAnalysis().channels.filter(function (c) { return c.id === id; })[0];
      if (ch) {
        ch.segments.forEach(function (s) { m.sel.segs.add(id + '|' + s.name); });
      }
    }
    refreshChnRow(id);
    var ch2 = channelById(id);
    if (ch2) {
      ch2.segments.forEach(function (s) { refreshSegLine(id + '|' + s.name); });
    }
    if (rerenderOrdinaryAfterSelection()) return;
    updateMarksInPlace();
  }
  /* 渠道全部分段被否掉时，渠道自动转为否掉 */
  function channelById(id) {
    return curAnalysis().channels.filter(function (c) { return c.id === id; })[0];
  }
  function refreshChnRow(id) {
    var row = document.querySelector('#dash .prow[data-ch="' + CSS.escape(id) + '"]');
    if (row) row.classList.toggle('off', !ms().sel.channels.has(id));
    var el = document.querySelector('#dash .chn[data-ch="' + CSS.escape(id) + '"]');
    if (el) {
      el.style.setProperty('--chc', tagColor(id));
      el.setAttribute('aria-pressed', ms().sel.channels.has(id) ? 'true' : 'false');
    }
  }
  function autoDisableChannel(chId) {
    var m = ms();
    var ch = channelById(chId);
    if (!ch || !ch.segments.length) return;
    var anyOn = ch.segments.some(function (s) { return m.sel.segs.has(chId + '|' + s.name); });
    if (anyOn || !m.sel.channels.has(chId)) return;
    m.sel.channels.delete(chId);
    refreshChnRow(chId);
  }
  function toggleAllChannels() {
    var m = ms();
    var ids = curAnalysis().channels.map(function (c) { return c.id; });
    if (!ids.length) return;
    var all = ids.every(function (id) { return m.sel.channels.has(id); });
    ids.forEach(function (id) {
      if (all) m.sel.channels.delete(id);
      else m.sel.channels.add(id);
    });
    /* 渠道标签与全部分段标记、文字颜色就地刷新 */
    Array.prototype.forEach.call(document.querySelectorAll('#dash .chn[data-ch]'), function (el) {
      refreshChnRow(el.dataset.ch);
    });
    Array.prototype.forEach.call(document.querySelectorAll('#dash .seg-line[data-seg]'), function (el) {
      refreshSegLine(el.dataset.seg);
    });
    if (rerenderOrdinaryAfterSelection()) return;
    updateMarksInPlace();
  }
  function toggleAllType(t) {
    var m = ms();
    var keys = [];
    curAnalysis().channels.forEach(function (ch) {
      ch.byType[t].forEach(function (s) { keys.push(ch.id + '|' + s.name); });
    });
    if (!keys.length) return;
    var all = keys.every(function (k) { return m.sel.segs.has(k); });
    keys.forEach(function (k) {
      if (all) m.sel.segs.delete(k);
      else m.sel.segs.add(k);
    });
    keys.forEach(refreshSegLine);
    /* 受影响渠道：全部分段被否掉时自动否掉渠道 */
    var chIds = new Set();
    keys.forEach(function (k) { chIds.add(k.slice(0, k.indexOf('|'))); });
    chIds.forEach(autoDisableChannel);
    if (rerenderOrdinaryAfterSelection()) return;
    updateMarksInPlace();
  }
  function toggleMerge() {
    if (typeof wms !== 'undefined' && wms && (wms.active || wms.submitting)) return;
    wmsInvalidateHistoryReads(false);
    state.merged = !state.merged;
    if (state.merged) {
      /* 归并后仅默认选中有订单的渠道；零订单渠道保持关闭。 */
      var m = state.modes.merged;
      var a = getAnalysis('merged');
      m.sel.channels = new Set(a.channels.filter(channelEnabledByDefault).map(function (c) { return c.id; }));
      m.sel.seenChannels = new Set(m.sel.channels);
      m.sel.segs = new Set();
      a.channels.forEach(function (ch) {
        ch.segments.forEach(function (s) {
          m.sel.segs.add(ch.id + '|' + s.name);
        });
      });
      m.sel.seenSegs = new Set(m.sel.segs);
    }
    render();
  }
  function clearOrdinarySegSelection(m) {
    Array.from(m.sel.segs).forEach(function (key) {
      if (key.indexOf('普通|') === 0) m.sel.segs.delete(key);
    });
    Array.from(m.sel.seenSegs).forEach(function (key) {
      if (key.indexOf('普通|') === 0) m.sel.seenSegs.delete(key);
    });
  }
  function toggleOrdinaryEvolution() {
    // 进退化是派生视图切换，不修改原始物流渠道；清理普通分段选择避免旧段名复用。
    if (state.merged) return;
    var m = state.modes.normal;
    var current = getAnalysis('normal');
    var ids = orderedChannels(current, m.order).map(function (ch) { return ch.id; });
    var evolving = !state.ordinaryEvolved;
    var beforeCount = selectedOrderCount(current, m.sel.channels, m.sel.segs);
    var ordinarySelected = m.sel.channels.has('普通');
    clearOrdinarySegSelection(m);
    if (evolving) {
      state.ordinaryEvolved = true;
      ids = ids.map(function (id) { return id === '未识别' ? '普通' : id; });
      if (ids.indexOf('普通') < 0) ids.push('普通');
      m.sel.channels.delete('未识别');
      m.sel.channels.add('普通');
      m.sel.seenChannels.delete('未识别');
      m.sel.seenChannels.add('普通');
    } else {
      state.ordinaryEvolved = false;
      ids = ids.filter(function (id) { return id !== '普通' && id !== '未识别'; });
      ids.push('未识别');
      m.sel.channels.delete('普通');
      m.sel.channels.delete('未识别');
      m.sel.seenChannels.delete('普通');
      m.sel.seenChannels.add('未识别');
      // 普通曾选中时，退化必须保留未识别订单，不能静默把 10 单排除出计划。
      if (ordinarySelected) {
        m.sel.channels.add('未识别');
        var base = state.analysis.normal;
        var unknown = base && base.channels.find(function (ch) { return ch.id === '未识别'; });
        if (unknown) unknown.segments.forEach(function (seg) {
          var key = '未识别|' + seg.name;
          m.sel.segs.add(key);
          m.sel.seenSegs.add(key);
        });
      }
    }
    m.order.custom = true;
    m.order.list = ids;
    invalidateOrdinary();
    wmsClearWaveHistory();
    chnPress = { el: null, x: 0, y: 0, moved: false };
    render();
    if (!evolving) {
      var afterCount = selectedOrderCount(curAnalysis(), m.sel.channels, m.sel.segs);
      if (afterCount < beforeCount) {
        wmsLogLine('已退化为未识别视图：仍关闭的源分段不会自动恢复，当前激活订单减少 ' +
          (beforeCount - afterCount) + ' 单；如需全量请检查分段勾选。', 'warn');
      }
    }
  }
  function toggleUspsSubdivision() {
    // H/G 独立参与分段和普通吸收；切换后必须重新计算分析、选择及计划身份。
    if (state.merged || (wms && (wms.active || wms.submitting))) return;
    var m = state.modes.normal;
    if (!state.uspsSplit) {
      ['USPS-H', 'USPS-G'].forEach(function (id) {
        if (!m.per.has(id)) m.per.set(id, Object.assign({}, m.per.get('USPS') || m.unified));
      });
    }
    state.uspsSplit = !state.uspsSplit;
    try { localStorage.setItem('wave-usps-split', state.uspsSplit ? 'on' : 'off'); } catch (e) { }
    ['USPS', 'USPS-H', 'USPS-G'].forEach(function (id) {
      m.sel.channels.delete(id); m.sel.seenChannels.delete(id);
      [m.sel.segs, m.sel.seenSegs].forEach(function (set) {
        Array.from(set).forEach(function (key) { if (key.indexOf(id + '|') === 0) set.delete(key); });
      });
    });
    var order = [];
    m.order.list.forEach(function (id) {
      var ids = /^USPS(?:-[HG])?$/.test(id) ? (state.uspsSplit ? ['USPS-H', 'USPS-G'] : ['USPS']) : [id];
      ids.forEach(function (v) { if (order.indexOf(v) < 0) order.push(v); });
    });
    m.order.list = order;
    applyUspsSubdivision(state.records, state.uspsSplit);
    invalidate('normal'); invalidate('merged');
    clearOrdinarySegSelection(m);
    wmsClearWaveHistory();
    chnPress = { el: null, x: 0, y: 0, moved: false };
    render();
  }
  function toggleSortMode() {
    var order = ms().order;
    order.sortMode = order.sortMode === 'desc' ? 'fixed' : 'desc';
    order.custom = false;
    order.list = [];
    render();
  }
  function applyManualOrder(ids) {
    var m = ms();
    m.order.custom = true;
    m.order.list = ids.slice();
    render();
  }

  /* ---------- 拖动排序 ---------- */
  var dragState = { row: null };
  var chnPress = { el: null, x: 0, y: 0, moved: false };
  var evolutionHold = { timer: null, el: null, pointerId: null, x: 0, y: 0 };
  var suppressChannelClickUntil = 0;
  function isEvolutionTarget(el) {
    if (!el || state.merged || (wms && (wms.active || wms.submitting))) return false;
    if (/^USPS(?:-[HG])?$/.test(el.dataset.ch)) return true;
    return (!state.ordinaryEvolved && el.dataset.ch === '未识别') ||
      (state.ordinaryEvolved && el.dataset.ch === '普通');
  }
  function cancelEvolutionHold() {
    if (evolutionHold.timer) clearTimeout(evolutionHold.timer);
    if (evolutionHold.el) evolutionHold.el.classList.remove('evolution-hold');
    evolutionHold = { timer: null, el: null, pointerId: null, x: 0, y: 0 };
  }
  function beginEvolutionHold(el, e) {
    // 长按和拖动共享渠道标签；移动或取消手势会撤销计时，避免拖排序时误进退化。
    cancelEvolutionHold();
    if (!isEvolutionTarget(el)) return;
    evolutionHold.el = el;
    evolutionHold.pointerId = e.pointerId;
    evolutionHold.x = e.clientX;
    evolutionHold.y = e.clientY;
    el.classList.add('evolution-hold');
    evolutionHold.timer = setTimeout(function () {
      if (!evolutionHold.el || !isEvolutionTarget(evolutionHold.el)) return;
      suppressChannelClickUntil = Date.now() + 900;
      var usps = /^USPS(?:-[HG])?$/.test(evolutionHold.el.dataset.ch);
      cancelEvolutionHold();
      if (usps) toggleUspsSubdivision();
      else toggleOrdinaryEvolution();
    }, 3000);
  }
  function clearDropMarks() {
    Array.prototype.forEach.call(document.querySelectorAll('#dash .prow'), function (r) {
      r.classList.remove('drop-before', 'drop-after');
    });
  }
  function endDrag() {
    cancelEvolutionHold();
    if (dragState.row) dragState.row.classList.remove('dragging');
    clearDropMarks();
    dragState.row = null;
  }

  /* ---------- 事件绑定 ---------- */
  function bindEvents() {
    $('btnImport').addEventListener('click', function () { $('fileInput').click(); });
    $('fileInput').addEventListener('change', function () {
      if (this.files && this.files[0]) {
        handleFile(this.files[0]);
      }
      this.value = '';
    });
    $('btnExport').addEventListener('click', doExport);
    $('dash').addEventListener('click', function (e) {
      var t = e.target;
      var modeBtn = t && t.closest ? t.closest('[data-mode-toggle]') : null;
      if (modeBtn) { if (!modeBtn.disabled) toggleMerge(); return; }
      var sortBtn = t && t.closest ? t.closest('[data-sort-toggle]') : null;
      if (sortBtn) { toggleSortMode(); return; }
      var btn = t && t.closest ? t.closest('.paper-strategy-btn') : null;
      if (!btn || btn.disabled) return;
      e.preventDefault();
      setPaperStrategy(state.paperStrategy === 'sku' ? 'location' : 'sku');
    });

    /* 浏览器模式：点击顶栏标题切换 */
    $('brandBrowserToggle').addEventListener('click', wmsToggleBrowserMode);

    /* 页面配置：齿轮按钮 + 配置面板（主题，列表固定向下弹出；字体固定为 Sarasa Mono SC） */
    function validTheme(v) {
      return THEME_IDS.indexOf(v) >= 0 ? v : 'dracula';
    }
    function syncThemeControl(v) {
      var active = null;
      Array.prototype.forEach.call($('themeList').children, function (x) {
        var on = x.getAttribute('data-v') === v;
        x.classList.toggle('on', on);
        x.setAttribute('aria-checked', on ? 'true' : 'false');
        if (on) active = x;
      });
      if (active) $('themeBtn').title = '当前主题：' + active.textContent;
    }
    function applyTheme(v, persist) {
      /* 主题只改外观（body 属性 → CSS 变量），不触碰任何页面状态与运行中的任务 */
      v = validTheme(v);
      document.body.setAttribute('data-theme', v);
      syncThemeControl(v);
      var themeMeta = document.querySelector('meta[name="theme-color"]');
      if (themeMeta) themeMeta.setAttribute('content', getComputedStyle(document.body).backgroundColor);
      if (persist) {
        try { localStorage.setItem(THEME_STORAGE_KEY, v); } catch (e) { }
      }
    }
    function closeCfgLists() {
      $('themeList').hidden = true;
      $('themeBtn').setAttribute('aria-expanded', 'false');
    }
    function bindCfgList(btnId, listId, apply) {
      $(btnId).addEventListener('click', function (e) {
        e.stopPropagation();
        ['themeList'].forEach(function (id) {
          if (id !== listId) $(id).hidden = true;
        });
        $(listId).hidden = !$(listId).hidden;
        $(btnId).setAttribute('aria-expanded', $(listId).hidden ? 'false' : 'true');
      });
      $(listId).addEventListener('click', function (e) {
        var li = e.target.closest ? e.target.closest('li[data-v]') : null;
        if (!li) return;
        e.stopPropagation();
        apply(li.getAttribute('data-v'), true);
        $(listId).hidden = true;
        $(btnId).setAttribute('aria-expanded', 'false');
      });
      $(listId).addEventListener('keydown', function (e) {
        var li = e.target.closest ? e.target.closest('li[data-v]') : null;
        if (li && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); li.click(); }
      });
    }
    bindCfgList('themeBtn', 'themeList', applyTheme);
    applyTheme(document.body.getAttribute('data-theme'), false);
    document.addEventListener('click', function (e) {
      if (!(e.target.closest && e.target.closest('.cfg-wrap'))) closeCfgLists();
    });
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape') closeCfgLists();
    });

    /* WMS 联动 */
    $('wmsExport').addEventListener('click', function () { wmsSelectMode('export'); });
    $('wmsGenerate').addEventListener('click', function () { wmsSelectMode('generate_waves'); });
    $('wmsPrint').addEventListener('click', function () { wmsSelectMode('print_waves'); });
    $('wmsPick').addEventListener('click', function () { wmsSelectMode('pick_waves'); });
    $('wmsRun').addEventListener('click', function () {
      if (wms.active) wmsCancel();
      else if (wmsRetryTarget()) wmsRetry();
      else wmsSubmit(wms.mode, 'channel');
    });
    function startGenerate(mode) {
      if (wms.active || wms.submitting || cutoffBusy || !wms.mode) return;
      wmsSubmit('generate_waves', mode);
    }
    $('wmsRunChannel').addEventListener('click', function () { startGenerate('channel'); });
    $('wmsRunScan').addEventListener('click', function () { startGenerate('scan'); });
    $('wmsNewTask').addEventListener('click', function () {
      var job = wmsRetryTarget();
      if (!job || !window.confirm('新建任务不会续跑原任务。请先调整输入，避免重复生成已有波次。确定放弃当前重试入口？')) return;
      wms.retryDismissed.add(job.id);
      wmsUpdateRunButton();
    });
    $('recklessToggle').addEventListener('click', function () {
      if (this.disabled) return;
      state.reckless = !state.reckless;
      try { localStorage.setItem('wave-reckless', state.reckless ? 'on' : 'off'); } catch (e) { }
      syncRecklessToggle();
      status(state.reckless
        ? '莽撞模式已开启：不读取搜索结果总数，只核对全选后的已选条数，差 1–9 单仅 warning。'
        : '莽撞模式已关闭：恢复完整数量核对。', state.reckless ? 'warn' : '');
    });
    /* 初始显示与标记一致（无头），无需在 wms 对象定义前渲染 */
    fetch('/api/health', { signal: AbortSignal.timeout(1500) })
      .then(function (r) { return r.ok; })
      .then(wmsSetAvailable)
      .catch(function () { wmsSetAvailable(false); });

    /* 拆分模式特殊渠道：按住 3 秒且不移动，在「未识别 / 普通」之间切换。 */
    $('out').addEventListener('pointerdown', function (e) {
      if (e.pointerType === 'mouse' && e.button !== 0) return;
      var chn = e.target.closest ? e.target.closest('.chn[data-ch]') : null;
      if (chn) beginEvolutionHold(chn, e);
    });
    document.addEventListener('pointermove', function (e) {
      if (!evolutionHold.el || e.pointerId !== evolutionHold.pointerId) return;
      var dx = e.clientX - evolutionHold.x, dy = e.clientY - evolutionHold.y;
      if (dx * dx + dy * dy > 25) cancelEvolutionHold();
    });
    document.addEventListener('pointerup', cancelEvolutionHold);
    document.addEventListener('pointercancel', cancelEvolutionHold);

    /* 点击交互（委托） */
    $('out').addEventListener('click', function (e) {
      var t = e.target;
      var segEl = t.closest ? t.closest('.seg-line[data-seg]') : null;
      if (segEl) { toggleSeg(segEl.dataset.seg); return; }
      var chnEl = t.closest ? t.closest('.chn[data-ch]') : null;
      if (chnEl) {
        if (Date.now() < suppressChannelClickUntil) {
          chnPress = { el: null, x: 0, y: 0, moved: false };
          return;
        }
        /* 点击切换：按下→松开且位移小于阈值才切换；拖动（有位移）不切换；
           无按下记录（键盘/程序触发）也视为点击 */
        var real = chnPress.el === chnEl;
        if ((real && !chnPress.moved) || !real) toggleChannel(chnEl.dataset.ch);
        chnPress = { el: null, x: 0, y: 0, moved: false };
        return;
      }
      var master = t.closest ? t.closest('[data-master]') : null;
      if (master) {
        var mk = master.dataset.master;
        if (mk === 'ch') toggleAllChannels();
        else if (mk.indexOf('t:') === 0) toggleAllType(mk.slice(2));
        return;
      }
      var arr = t.closest ? t.closest('.arr[data-p]') : null;
      if (arr) {
        if (arr.classList.contains('limit')) return;
        stepParam(arr.dataset.ch || '', arr.dataset.p, Number(arr.dataset.dir));
        return;
      }
      var aval = t.closest ? t.closest('.aval[data-ch]') : null;
      if (aval) { cycleAbsorb(aval.dataset.ch || ''); return; }
    });

    /* Alt+↑↓ 移动渠道（聚焦渠道名） */
    $('out').addEventListener('keydown', function (e) {
      if (!e.altKey && (e.key === 'Enter' || e.key === ' ')) {
        var interactive = e.target.closest ? e.target.closest('.seg-line[data-seg],.chn[data-ch],[data-master],.arr[data-p],.aval[data-ch]') : null;
        if (interactive) { e.preventDefault(); interactive.click(); return; }
      }
      if (!e.altKey || (e.key !== 'ArrowUp' && e.key !== 'ArrowDown')) return;
      var chn = e.target.closest ? e.target.closest('.chn') : null;
      if (!chn) return;
      e.preventDefault();
      var rows = orderedChannels(curAnalysis(), ms().order).map(function (c) { return c.id; });
      var idx = rows.indexOf(chn.dataset.ch);
      var nidx = e.key === 'ArrowUp' ? idx - 1 : idx + 1;
      if (nidx < 0 || nidx >= rows.length) return;
      var tmp = rows[idx]; rows[idx] = rows[nidx]; rows[nidx] = tmp;
      applyManualOrder(rows);
    });

    /* 渠道名按下/移动：记录位移用于区分点击与拖动 */
    $('out').addEventListener('mousedown', function (e) {
      var chn = e.target.closest ? e.target.closest('.chn') : null;
      if (!chn) return;
      chnPress = { el: chn, x: e.clientX, y: e.clientY, moved: false };
    });
    document.addEventListener('mousemove', function (e) {
      if (!chnPress.el || chnPress.moved) return;
      var dx = e.clientX - chnPress.x, dy = e.clientY - chnPress.y;
      if (dx * dx + dy * dy > 25) chnPress.moved = true;
    });

    /* 拖动排序（渠道名） */
    $('out').addEventListener('dragstart', function (e) {
      var chn = e.target.closest ? e.target.closest('.chn') : null;
      if (!chn) { e.preventDefault(); return; }
      cancelEvolutionHold();
      dragState.row = chn;
      chn.classList.add('dragging');
      e.dataTransfer.effectAllowed = 'move';
      try { e.dataTransfer.setData('text/plain', chn.dataset.ch); } catch (err) { }
    });
    $('out').addEventListener('dragover', function (e) {
      if (!dragState.row) return;
      e.preventDefault();
      var row = e.target.closest ? e.target.closest('.prow') : null;
      clearDropMarks();
      if (!row || row.dataset.ch === dragState.row.dataset.ch) return;
      var rect = row.getBoundingClientRect();
      if (e.clientY < rect.top + rect.height / 2) row.classList.add('drop-before');
      else row.classList.add('drop-after');
    });
    $('out').addEventListener('drop', function (e) {
      if (!dragState.row) return;
      e.preventDefault();
      var srcId = dragState.row.dataset.ch;
      var row = e.target.closest ? e.target.closest('.prow') : null;
      var ids = orderedChannels(curAnalysis(), ms().order).map(function (c) { return c.id; });
      clearDropMarks();
      if (row && row.dataset.ch && row.dataset.ch !== srcId) {
        var rect = row.getBoundingClientRect();
        var before = e.clientY < rect.top + rect.height / 2;
        var from = ids.indexOf(srcId);
        ids.splice(from, 1);
        ids.splice(ids.indexOf(row.dataset.ch) + (before ? 0 : 1), 0, srcId);
        applyManualOrder(ids);
      }
      endDrag();
    });
    $('out').addEventListener('dragend', endDrag);

  }

  /* ---------- 初始化 ---------- */
  (function init() {
    bindEvents();
    render();
    loadLocationTable();
    window.addEventListener('resize', function () {
      if (state.records.length) render();
    });
  })();

  /* =============================================================
   * WMS 联动：本地自动化服务（http://127.0.0.1:8000）
   * file:// 打开时服务不可达，本区域自动隐藏（纯规划模式不受影响）
   * ============================================================= */
  var WMS_STATE_LABEL = {
    queued: '排队中', running: '执行中', succeeded: '已完成',
    partial: '部分完成', failed: '失败', cancelled: '已取消'
  };
  var WMS_ACTIVE = ['queued', 'running'];
  var WMS_DONE = ['succeeded', 'partial', 'failed', 'cancelled'];
  var wms = { available: false, job: null, jobId: null, timer: null, events: 0, active: false, clearPending: false, errStreak: 0, recTimer: null, healthTimer: null, mode: null, linkedExports: new Set(), headless: true, jobLinks: new Set(), restoredIds: new Set(), pollEpoch: 0, pollRequest: null, submitting: false, cancelling: false, terminalJobs: new Set(), exportJobs: new Map(), historyEpoch: 0, historyRequest: null, clearQueue: Promise.resolve(), historyRetryLink: null };
  // 主页面简要日志是“本次页面会话”的实时日志：刷新后清空，历史记录只从“日志详情”读取。
  var sidebarLogClearedOnLoad = false;

  function wmsInvalidateHistoryReads(advance) {
    if (advance !== false) wms.historyEpoch += 1;
    if (wms.historyRequest) {
      clearTimeout(wms.historyRequest.timeout);
      wms.historyRequest.controller.abort();
    }
    wms.historyRequest = null;
  }
  wms.planSnapshots = new Map();
  wms.upperExportJobs = new Map();
  wms.upperExportDone = new Set();
  wms.upperExportErrors = new Set();
  wms.latestJobs = new Map();
  var detailJobs = new Map(), detailNotices = [], summaryCards = new Map();
  var logVisibleDays = null, logTodayStamp = null, logScrollTargetDay = null;
  var logPanel = $('wmsPanel'), retryProgress = $('wmsRetryProgress');
  wms.retryDismissed = new Set();
  wms.retryHinted = new Set();
  wms.followPrint = false;
  try {wms.followPrint = localStorage.getItem('wave-follow-print') === 'on';} catch(e) {}
  wms.customPick = false;
  try {wms.customPick = localStorage.getItem('wave-custom-pick') === 'on';} catch(e) {}
  function wmsFollowToggleState() {
    var button=$('wmsFollowPrint');
    button.setAttribute('aria-pressed',String(wms.followPrint));
    button.title='跟随打印已'+(wms.followPrint?'开启':'关闭')+'：生成全部成功并保存规划文件后，自动打印本次单件和混件'+(wms.customPick?'；当前使用自定义拣货单，不访问 WMS':'');
    button.disabled=wms.active || wms.submitting || cutoffBusy;
  }
  function wmsCustomToggleState() {
    var button=$('wmsCustomPick');
    if (!button) return;
    button.setAttribute('aria-pressed',String(wms.customPick));
    button.title='自定义拣货单已'+(wms.customPick?'开启':'关闭')+'：'+(wms.customPick?'仅使用规划数据和订单文件本地生成 PDF，不访问 WMS':'打印波次仍读取 WMS 站方汇总拣货单');
    button.disabled=wms.active || wms.submitting || cutoffBusy;
  }
  $('wmsFollowPrint').onclick=function(){
    if(wms.active || wms.submitting || cutoffBusy) return;
    wms.followPrint=!wms.followPrint;
    try{localStorage.setItem('wave-follow-print',wms.followPrint?'on':'off');}catch(e){}
    wmsFollowToggleState();
  };
  $('wmsCustomPick').onclick=function(){
    if(wms.active || wms.submitting || cutoffBusy) return;
    wms.customPick=!wms.customPick;
    try{localStorage.setItem('wave-custom-pick',wms.customPick?'on':'off');}catch(e){}
    wmsCustomToggleState();
    wmsFollowToggleState();
  };
  wmsFollowToggleState();
  wmsCustomToggleState();
  function wmsRememberJob(job) {
    detailJobs.set(job.id,job);
    renderLogDetails();
    var previous = wms.latestJobs.get(job.mode);
    if (!previous || previous.id === job.id || (previous.created_at || '') <= (job.created_at || '')) wms.latestJobs.set(job.mode, job);
  }
  function wmsRetryTarget() {
    var job = wms.latestJobs.get(wms.mode);
    return job && job.checkpoint_version === 1 && !job.retry_job_id && !wms.retryDismissed.has(job.id) &&
      ['generate_waves', 'print_waves'].indexOf(job.mode) >= 0 &&
      ['failed', 'partial'].indexOf(job.status) >= 0 ? job : null;
  }
  function wmsRetryEligible(job) {
    return !!job && job.checkpoint_version === 1 && !job.retry_job_id &&
      ['failed', 'partial'].indexOf(job.status) >= 0 &&
      ['generate_waves', 'print_waves'].indexOf(job.mode) >= 0 &&
      !wms.retryDismissed.has(job.id);
  }
  function wmsSelectRetryFromDetails(job) {
    // 刷新后侧栏日志为空：重试入口保留在“日志详情”的任务记录上。
    if (!wmsRetryEligible(job) || wms.active || wms.submitting || cutoffBusy) return;
    wms.latestJobs.set(job.mode, job);
    wms.mode = job.mode;
    wmsRenderModeSel();
    wmsUpdateRunButton();
    $('logDetailsPanel').hidden = true;
    $('out').hidden = false;
    $('btnLogDetails').setAttribute('aria-expanded', 'false');
  }
  function wmsRetryHint(job) {
    if (!job || wms.retryHinted.has(job.id) || job.retry_job_id || job.checkpoint_version !== 1 ||
        ['failed', 'partial'].indexOf(job.status) < 0 ||
        ['generate_waves', 'print_waves'].indexOf(job.mode) < 0 ||
        wms.retryDismissed.has(job.id)) return;
    wms.retryHinted.add(job.id);
    var label = WMS_MODE_LABEL[job.mode] || job.mode;
    var state = job.status === 'partial' ? '部分完成' : '失败';
    var text = '最近一次' + label + '任务' + state + '；点击“选择重试”后，再点“重试任务”继续原任务。';
    detailNotices.push({at:new Date().toISOString(),stage:'warn',message:text});
    renderLogDetails();
    var line = document.createElement('div');
    line.className = 'ev warn link retry-hint';
    line.appendChild(document.createTextNode(text + ' '));
    var a = document.createElement('a');
    a.href = '#';
    a.textContent = '选择重试';
    a.onclick = function (e) {
      e.preventDefault();
      if (wms.active || wms.submitting || wms.retryDismissed.has(job.id)) return;
      wms.mode = job.mode;
      wmsRenderModeSel();
      wmsUpdateRunButton();
    };
    line.appendChild(a);
    var log = $('wmsLog');
    log.appendChild(line);
    log.scrollTop = log.scrollHeight;
  }
  async function wmsRetry() {
    var original = wmsRetryTarget();
    if (!original || wms.active || wms.submitting) return;
    wms.submitting = true;
    wmsUpdateRunButton();
    var epoch = wms.pollEpoch;
    try {
      var resp = await fetch('/api/jobs/' + original.id + '/retry', {
        method: 'POST', headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({confirm_production: true}), signal: AbortSignal.timeout(10000)
      });
      if (epoch !== wms.pollEpoch) return;
      if (!resp.ok) {
        var error = await resp.json();
        status('无法续跑：' + (error.detail || resp.status), 'err');
        return;
      }
      var job = await resp.json();
      if (epoch !== wms.pollEpoch) return;
      wmsStartPolling(job);
    } catch (e) {
      status('重试请求结果未确认。再次点击仍查询同一重试轮次，不会新建重复任务。', 'err');
    } finally { wms.submitting = false; wmsUpdateRunButton(); }
  }

  function wmsClearWaveHistory(scope) {
    scope = scope || planIdentity();
    /* 先废弃读取，再串行清理；只有最新一代清理成功才能恢复同步。 */
    wmsInvalidateHistoryReads();
    var epoch = wms.historyEpoch;
    state.waveNos = new Map();
    wms.clearPending = true;
    if (wms.historyRetryLink) wms.historyRetryLink.remove();
    wms.historyRetryLink = null;
    wms.clearQueue = wms.clearQueue.then(async function () {
      // 快速连续改参时，尚未开始的旧清理可合并到最新一次。
      if (epoch !== wms.historyEpoch) return false;
      try {
        var resp = await fetch('/api/wave-records/clear' + planQuery(scope), { method: 'POST', signal: AbortSignal.timeout(10000) });
        if (!resp.ok) throw new Error('HTTP ' + resp.status);
        if (epoch !== wms.historyEpoch) return false;
        wms.clearPending = false;
        return true;
      } catch (e) {
        if (epoch !== wms.historyEpoch) return false;
        wmsLogLine('历史清理未确认，已暂停波次回填和新建波次：' + e.message + '。请重试清理；不要据此重复执行已有任务。', 'warn');
        var line = document.createElement('div');
        line.className = 'ev link';
        var link = document.createElement('a');
        link.href = '#';
        link.textContent = '重试清理历史';
        link.onclick = function (event) {
          event.preventDefault();
          if (epoch === wms.historyEpoch) wmsClearWaveHistory(scope);
        };
        line.appendChild(link);
        $('wmsLog').appendChild(line);
        wms.historyRetryLink = link;
        return false;
      }
    });
    return wms.clearQueue;
  }
  function wmsRestoreHistoryRetry() {
    // 重建任务日志会移除旧链接；保留其清理代次检查，恢复同一个重试入口。
    if (wms.clearPending && wms.historyRetryLink && wms.historyRetryLink.isConnected) {
      $('wmsLog').appendChild(wms.historyRetryLink.parentNode);
    }
  }
  function wmsRenderModeSel() {
    var btns = document.querySelectorAll('.side-wms .wms-mode');
    for (var i = 0; i < btns.length; i++) {
      btns[i].classList.toggle('sel', btns[i].getAttribute('data-mode') === wms.mode);
    }
  }
  function paperLimitState() {
    // 700 只按“激活的单件分段池 size”判断；不做单库位独立规则。
    if (!state.records.length) return null;
    if (typeof wms === 'undefined' || !wms || wms.mode !== 'generate_waves') return null;
    if (wms.active || wms.submitting || wmsRetryTarget()) return null;
    var a = curAnalysis(), m = ms(), hit = null;
    a.channels.forEach(function (ch) {
      if (hit || !m.sel.channels.has(ch.id)) return;
      ch.byType.paper.forEach(function (seg) {
        if (hit) return;
        if (m.sel.segs.has(ch.id + '|' + seg.name) && seg.orderCount > PAPER_SEGMENT_LIMIT) {
          hit = { channel: ch.id, segment: seg.name, count: seg.orderCount };
        }
      });
    });
    return hit;
  }
  function recklessTitle(on, retry, active) {
    if (retry) return '重试沿用原任务的莽撞设置；如需改变，请点“新建任务”';
    if (active) return '任务执行中不能切换莽撞模式';
    if (on) return '莽撞模式：开启（不读取搜索结果总数，跳过待处理/取消对账；只核对已选条数，差 1–9 单仅 warning，10 单及以上停止）';
    return '莽撞模式：关闭（生成波次前完整核对待处理/取消数量）';
  }
  function syncRecklessToggle() {
    var btn = $('recklessToggle');
    if (!btn) return;
    var retry = wmsRetryTarget();
    var active = !!(wms.active || wms.submitting);
    var effective = retry ? !!retry.reckless : !!state.reckless;
    btn.setAttribute('aria-pressed', String(effective));
    btn.disabled = active || !!retry;
    btn.classList.toggle('reckless-locked', !!retry);
    var title = recklessTitle(effective, retry, active);
    btn.title = title;
    btn.setAttribute('aria-label', title);
  }
  function wmsUpdateRunButton() {
    wmsFollowToggleState();
    wmsCustomToggleState();
    syncRecklessToggle();
    var run = $('wmsRun');
    var retry = wmsRetryTarget();
    var limit = paperLimitState();
    run.disabled = wms.submitting || (!wms.active && cutoffBusy) || (wms.active ? false : (!wms.mode || !!limit));
    run.textContent = wms.active ? '取消任务' : retry ? '重试任务' : '开始任务';
    run.title = limit
      ? '单件分段「' + limit.channel + ' / ' + limit.segment + '」有 ' + limit.count +
        ' 单，超过 WMS 单次 ' + PAPER_SEGMENT_LIMIT + ' 单上限；请增加单件分段数或取消该分段。'
      : '';
    var split = $('wmsRunSplit');
    var showSplit = !!(wms.mode === 'generate_waves' && !wms.active && !wms.submitting && !retry && !cutoffBusy);
    if (split) {
      split.hidden = !showSplit;
      run.hidden = showSplit;
      $('wmsRunChannel').disabled = run.disabled;
      $('wmsRunScan').disabled = run.disabled;
    }
    $('wmsNewTask').hidden = wms.active || !retry;
    $('wmsNewTask').disabled = wms.submitting;
    var tracked = wms.active ? wms.job : retry;
    var progress = retryProgress;
    progress.hidden = !tracked || tracked.checkpoint_version !== 1 || ['generate_waves','print_waves'].indexOf(tracked.mode) < 0;
    if (!progress.hidden) {
      var count = tracked.mode === 'generate_waves' ? Object.values(tracked.node_states || {}).filter(function (v) { return v === 'done'; }).length : Object.keys(tracked.print_files || {}).length;
      var total = tracked.mode === 'generate_waves' ? tracked.segments.length : tracked.wave_nos.length;
      progress.textContent = '第 ' + (tracked.attempt || 1) + ' 轮 · 已记录 ' + count + '/' + total;
    }
    updateHeaderModeLock();
  }
  function wmsRenderBrowserMode() {
    var el = $('brandBrowserToggle');
    if (!el) return;
    var headed = !wms.headless;
    var stateEl = $('brandBrowserState');
    if (stateEl) stateEl.textContent = headed ? '·有头' : '·无头';
    el.setAttribute('aria-pressed', headed ? 'true' : 'false');
    el.setAttribute('aria-label', '浏览器模式：' + (headed ? '有头' : '无头') + '，点击切换');
    var locked = !!(wms.active || wms.submitting);
    el.disabled = locked;
    el.title = '浏览器模式：' + (headed ? '有头' : '无头') + '；点击切换为' +
      (headed ? '无头' : '有头') + (locked ? '（任务运行中不可切换）' : '');
  }
  function updateHeaderModeLock() {
    var locked = !!(wms && (wms.active || wms.submitting));
    var modeBtn = $('headerModeToggle');
    if (modeBtn) {
      modeBtn.disabled = locked;
      modeBtn.title = '当前：' + (state.merged ? '归并' : '拆分') + '；点击切换渠道模式' +
        (locked ? '（任务运行中不可切换）' : '');
    }
    wmsRenderBrowserMode();
  }
  function wmsToggleBrowserMode() {
    if (wms.active || wms.submitting) return;
    wms.headless = !wms.headless;
    wmsRenderBrowserMode();
  }
  function wmsSelectMode(mode) {
    if (wms.active || wms.submitting) return;
    wms.mode = (wms.mode === mode) ? null : mode;  // 再次点击同一功能取消选择
    wmsRenderModeSel();
    wmsUpdateRunButton();
  }
  function wmsParseWaves() {
    var out = [], seen = {};
    $('wmsWaves').value.split('\n').forEach(function (line) {
      var v = line.trim();
      if (!v || seen[v]) return;
      seen[v] = true;
      if (!/^[A-Za-z0-9_-]+$/.test(v)) { out.push('__INVALID__:' + v); return; }
      out.push(v);
    });
    return out;
  }
  function wmsSetBusy(active) {
    wms.active = active;
    var btns = document.querySelectorAll('.side-wms .wms-mode');
    for (var i = 0; i < btns.length; i++) btns[i].disabled = active;
    $('wmsWaves').disabled = active;
    wmsUpdateRunButton();
  }
  function wmsRenderState() {
    if(logPanel.parentNode !== $('wmsLog')) $('wmsLog').appendChild(logPanel);
    var st = $('wmsState');
    st.textContent = wms.job ? (WMS_STATE_LABEL[wms.job.status] || wms.job.status) : '空闲';
    st.className = 'wms-state ' + (wms.job ? wms.job.status : '');
    wmsUpdateRunButton();
  }
  var WMS_MODE_LABEL = {
    export: '全量分析', generate_waves: '生成波次',
    print_waves: '打印波次', pick_waves: '批量拣货'
  };
  function wmsStageLabel(stage,status) {
    if(WMS_DONE.indexOf(status)>=0) return {succeeded:'任务完成',failed:'任务失败，请查看日志详情',partial:'部分完成，请查看日志详情',cancelled:'任务已取消'}[status];
    if(!stage || stage==='queued') return '等待执行';
    if(stage==='completed') return '任务完成';
    if(stage==='segment_wave') return '波次已生成';
    if(stage==='print_checkpoint') return '打印文件已保存';
    if(/custom.?pick|本地.*拣货/.test(stage)) return '生成自定义拣货单';
    if(stage==='export_checkpoint') return '导出任务已记录';
    if(stage==='normalizing_orders') return '合并订单库位明细';
    if(stage==='orders_normalized') return '订单与库位校验完成';
    if(/launch|navigat|opened|waiting_data/.test(stage)) return '准备浏览器和页面';
    if(/merg/.test(stage)) return '合并打印文档';
    if(/download/.test(stage)) return '下载订单文件';
    if(/task_|waiting_export/.test(stage)) return '等待导出文件';
    if(/template|dialog|submitt/.test(stage)) return '校验并提交';
    if(/print|pdf/.test(stage)) return '打印波次';
    if(/segment|wave|search/.test(stage)) return '处理波次';
    if(/cancel/.test(stage)) return '正在取消';
    if(/warn|fail|error/.test(stage)) return '遇到提示，请查看日志详情';
    return '任务执行中';
  }
  function wmsSummary(job) {
    var card=summaryCards.get(job.id);
    if(!card || card.parentNode!==$('wmsLog')) {
      card=document.createElement('div');card.className='ev task-summary';
      $('wmsLog').appendChild(card);summaryCards.set(job.id,card);
    }
    var last=(job.events||[]).slice(-1)[0];
    var text=wmsStageLabel(last&&last.stage,job.status);
    if(job.mode==='generate_waves' || job.mode==='print_waves') {
      var total=job.mode==='generate_waves'?(job.segments||[]).length:(job.wave_nos||[]).length;
      var done=job.mode==='generate_waves'?((job.result&&job.result.segments)||[]).filter(function(s){return !!s.wave_no;}).length:
        (job.custom_pick && job.result && Array.isArray(job.result.custom_pick_files) ? job.result.custom_pick_files.length : Object.keys(job.print_files||{}).length);
      if(job.mode==='generate_waves') done=Math.max(done,Object.values(job.node_states||{}).filter(function(s){return s==='done';}).length);
      if(job.status==='succeeded') done=total;
      text+=' · '+done+'/'+total+' 个波次';
    }
    card.textContent=text;
  }
  function logTimestamp(value) {
    var stamp=Date.parse(value);
    return Number.isFinite(stamp)?stamp:-Infinity;
  }
  function logTimeText(value) {
    return logTimestamp(value)===-Infinity?'—':new Date(value).toLocaleString('zh-CN',{hour12:false});
  }
  function logDayKey(value) {
    var stamp=logTimestamp(value);
    if(stamp===-Infinity) return '';
    var d=new Date(stamp);
    return d.getFullYear()+'-'+String(d.getMonth()+1).padStart(2,'0')+'-'+String(d.getDate()).padStart(2,'0');
  }
  function logDayText(key) { return key ? key.replace(/-/g,'/') : ''; }
  function renderLogDetails() {
    // 简要栏不等于完整事件存储：详情从 detailJobs、截单历史和页面提示独立组装。
    // 内容签名未变时不重建 DOM；变化时保留滚动位置，避免阅读过程中跳回顶部。
    if(!detailJobs || $('logDetailsPanel').hidden!==false) return;
    var list=$('logDetailsContent');
    var entries=Array.from(detailJobs.values()).filter(function(j){return !j.schedule_run_id;}).map(function(j){
      var events=(j.events||[]).slice();
      if(j.follow_print_error) events.push({at:j.updated_at,stage:'跟随打印未启动',message:j.follow_print_error});
      var files = [];
      if (j.mode === 'export' && j.result && j.result.task_filename) {
        files.push({href:'/api/jobs/'+encodeURIComponent(j.id)+'/file',name:j.result.task_filename,label:'下载订单文件'});
      }
      if (j.result && j.result.merged_file) {
        files.push({href:'/api/jobs/'+encodeURIComponent(j.id)+'/merged',name:String(j.result.merged_file).split(/[\\/]/).pop(),label:'下载全量合并文档'});
      }
      if (j.result && j.result.merged_single_file) {
        files.push({href:'/api/jobs/'+encodeURIComponent(j.id)+'/merged?kind=single',name:String(j.result.merged_single_file).split(/[\\/]/).pop(),label:'下载单件合并文档'});
      }
      if (j.result && j.result.merged_mixed_file) {
        files.push({href:'/api/jobs/'+encodeURIComponent(j.id)+'/merged?kind=mixed',name:String(j.result.merged_mixed_file).split(/[\\/]/).pop(),label:'下载混件合并文档'});
      }
      if (j.result && Array.isArray(j.result.custom_pick_files)) {
        j.result.custom_pick_files.forEach(function(file){
          if (!file || !file.filename) return;
          files.push({href:'/api/jobs/'+encodeURIComponent(j.id)+'/custom-pick/'+encodeURIComponent(file.filename),name:file.filename,label:'下载拣货单'});
        });
      }
      if (j.planning_export_file) {
        var planName = String(j.planning_export_file).split(/[\\/]/).pop();
        files.push({href:'/api/exports/'+encodeURIComponent(planName),name:planName,label:'下载波次规划'});
      }
      return {id:j.id,title:(j.generation_job_id?'跟随打印':WMS_MODE_LABEL[j.mode]||j.mode)+' · '+(WMS_STATE_LABEL[j.status]||j.status),at:j.created_at,attempt:j.attempt,events:events,files:files,job:j};
    });
    if(cutoffData) (cutoffData.runs||[]).forEach(function(r){
      var events=(r.events||[]).concat(r.current_events||[]);
      var times=events.map(function(e){return logTimestamp(e.at);}).filter(Number.isFinite);
      var runFiles = [];
      if (r.status === 'succeeded' && r.filename) {
        runFiles.push({href:'/api/schedule/runs/'+encodeURIComponent(r.id)+'/file',name:r.filename,label:'下载截单订单'});
      }
      entries.push({id:r.id,title:'定时截单 · '+(cutoffLabels[r.status]||r.status),at:r.cutoff,
        sortAt:times.length?Math.min.apply(null,times):logTimestamp(r.base_at||r.cutoff),events:events,files:runFiles});
    });
    if(detailNotices.length) {
      var latest=detailNotices.reduce(function(a,b){return logTimestamp(b.at)>logTimestamp(a.at)?b:a;});
      entries.push({id:'page-notices',title:'页面操作与提示',at:latest.at,events:detailNotices.slice()});
    }
    // 分组按开始时间倒序，组内按事件时间倒序；解析时区偏移后比较，不能比较 ISO 字符串。
    // 截单按实际首条事件排序，但标题时间仍展示截单时刻。无时间事件放末尾，同刻保持原顺序。
    entries.sort(function(a,b){return (b.sortAt===undefined?logTimestamp(b.at):b.sortAt)-(a.sortAt===undefined?logTimestamp(a.at):a.sortAt);});
    var today=logDayKey(new Date().toISOString());
    if(!logVisibleDays || logTodayStamp!==today) {
      logVisibleDays=new Set([today]);
      logTodayStamp=today;
      logScrollTargetDay=null;
    }
    entries.forEach(function(entry){
      entry.day=logDayKey(entry.at)||today;
      entry.events.sort(function(a,b){return logTimestamp(b.at)-logTimestamp(a.at);});
    });
    var days=Array.from(new Set(entries.map(function(e){return e.day;}).filter(function(d){return d && d<=today;}))).sort().reverse();
    var visibleEntries=entries.filter(function(e){return logVisibleDays.has(e.day);});
    var nextDay=days.filter(function(d){return !logVisibleDays.has(d);})[0]||null;
    var signature=JSON.stringify({visible:Array.from(logVisibleDays).sort(),entries:entries});
    if(list.dataset.signature===signature) return;
    list.dataset.signature=signature;
    var panel=$('logDetailsPanel'),scroll=panel.scrollTop;
    list.replaceChildren();
    if(!visibleEntries.length){
      var empty=document.createElement('p');
      empty.className='log-empty';
      empty.textContent=entries.length?'今天暂无日志。':'暂无任务日志。';
      list.appendChild(empty);
    }
    visibleEntries.forEach(function(entry){
      var section=document.createElement('section');section.className='log-task';section.dataset.logId=entry.id;section.dataset.logDay=entry.day;
      var title=document.createElement('h3');title.textContent=entry.title;section.appendChild(title);
      var meta=document.createElement('div');meta.className='log-task-meta';meta.textContent=(entry.at?logTimeText(entry.at)+' · ':'')+(entry.attempt?'第 '+entry.attempt+' 轮 · ':'')+entry.events.length+' 条记录';section.appendChild(meta);
      if(entry.job && wmsRetryEligible(entry.job)){
        // 刷新后侧栏日志清空：可续跑任务的入口保留在日志详情中。
        var retryBtn=document.createElement('button');retryBtn.type='button';retryBtn.className='bb log-retry';retryBtn.textContent='选择重试';
        retryBtn.title='选择此任务后，点击侧栏“重试任务”继续原任务';
        retryBtn.onclick=function(){wmsSelectRetryFromDetails(entry.job);};
        section.appendChild(retryBtn);
      }
      if(entry.files && entry.files.length){
        var fileBox=document.createElement('div');fileBox.className='log-files';
        var fileLabel=document.createElement('span');fileLabel.className='log-files-label';fileLabel.textContent='产出文件';fileBox.appendChild(fileLabel);
        entry.files.forEach(function(file){
          var a=document.createElement('a');a.href=file.href;a.download=file.name;a.textContent=file.label+'：'+file.name;fileBox.appendChild(a);
          if(String(file.label).indexOf('波次规划')>=0) fileBox.appendChild(labelPrintLinkTag(file.href,file.name));
        });
        section.appendChild(fileBox);
      }
      entry.events.forEach(function(ev){
        var row=document.createElement('div');row.className='log-event '+(ev.stage||'');
        var time=document.createElement('time');time.textContent=logTimeText(ev.at);
        var stage=document.createElement('strong');
        var stageNames={failed:'执行失败',warning:'执行提示',segment_warning:'分段提示',persistence_warning:'记录保存异常',download_timing:'耗时统计',segment_start:'开始处理分段',segment_wave:'波次生成结果',print_checkpoint:'打印文件记录',export_checkpoint:'导出任务记录',merging_variants:'生成合并版本',variant_merged:'合并版本记录',variant_merge_failed:'合并版本异常',completed:'执行完成',completed_with_warnings:'部分完成',cancelled:'已取消',queued:'已进入队列'};
        stage.textContent=stageNames[ev.stage]||ev.stage||'执行记录';stage.title=ev.stage||'';
        var message=document.createElement('p');var text=ev.message;
        if(typeof text!=='string') text=JSON.stringify(text,null,2);
        else if(/^[\[{]/.test(text)) {try{text=JSON.stringify(JSON.parse(text),null,2);}catch(e){}}
        message.textContent=text;row.append(time,stage,message);section.appendChild(row);
      });
      list.appendChild(section);
    });
    if(nextDay){
      var more=document.createElement('button');
      more.type='button';more.id='logLoadMore';more.className='bb log-load-more';
      more.textContent='加载更多';
      more.title='加载 '+logDayText(nextDay)+' 的日志';
      more.setAttribute('aria-label','加载 '+logDayText(nextDay)+' 的日志');
      more.onclick=function(){
        if(!logVisibleDays) return;
        logVisibleDays.add(nextDay);
        logScrollTargetDay=nextDay;
        renderLogDetails();
      };
      list.appendChild(more);
    }
    if(logScrollTargetDay){
      var target=list.querySelector('[data-log-day="'+logScrollTargetDay+'"]');
      if(target) panel.scrollTop += target.getBoundingClientRect().top-panel.getBoundingClientRect().top-12;
      logScrollTargetDay=null;
    } else {
      panel.scrollTop=scroll;
    }
  }
  var detailFetching=false;
  async function refreshLogDetails() {
    if($('logDetailsPanel').hidden || detailFetching) return;
    detailFetching=true;
    try {
      var r=await fetch('/api/jobs',{signal:AbortSignal.timeout(5000)});
      if(!r.ok) throw new Error('HTTP '+r.status);
      var jobs=await r.json();jobs.forEach(function(j){detailJobs.set(j.id,j);});
      renderLogDetails();$('logDetailsStatus').textContent='默认显示当天日志；任务与事件按时间倒序，最新在上；滚动到底部可加载前一天。时间为本机时区，执行中的记录自动更新。';
    }catch(e){$('logDetailsStatus').textContent='日志更新失败，已保留现有记录：'+e.message;}
    finally{detailFetching=false;}
  }
  $('btnLogDetails').onclick=function(){
    var open=$('logDetailsPanel').hidden;
    $('logDetailsPanel').hidden=!open;$('schedulePanel').hidden=true;$('out').hidden=open;
    $('labelPrintPanel').hidden=true;$('btnLabelPrint').setAttribute('aria-expanded','false');
    $('cleanupPanel').hidden=true;$('btnFileCleanup').setAttribute('aria-expanded','false');
    $('btnLogDetails').setAttribute('aria-expanded',String(open));$('btnSchedule').setAttribute('aria-expanded','false');
    if(open){logVisibleDays=null;logTodayStamp=null;logScrollTargetDay=null;renderLogDetails();refreshLogDetails();}
  };
  setInterval(refreshLogDetails,5000);
  function wmsJobHeaderLine(job) {
    var line = document.createElement('div');
    line.className = 'ev jobhead';
    var t = job.created_at ? String(job.created_at).slice(11, 16) : '';
    line.textContent = '▶ ' + t + ' 开始任务：' + (job.generation_job_id ? '跟随打印' : (WMS_MODE_LABEL[job.mode] || job.mode)) + (job.attempt > 1 ? ' · 第 ' + job.attempt + ' 轮续跑' : '');
    return line;
  }
  function wmsLinkLine(href, download, text) {
    var line = document.createElement('div');
    line.className = 'ev link';
    var a = document.createElement('a');
    a.href = href;
    a.download = download;
    a.textContent = text;
    line.appendChild(a);
    return line;
  }
  function wmsAppendDownloadLinks(job) {
    /* 每个任务的可下载文件只挂一次；刷新页面后靠恢复流程重新挂载 */
    var log = $('wmsLog');
    if (job.status === 'succeeded' && job.mode === 'export' &&
        job.result && job.result.task_filename && !wms.jobLinks.has(job.id + ':file')) {
      wms.jobLinks.add(job.id + ':file');
      log.appendChild(wmsLinkLine(
        '/api/jobs/' + job.id + '/file',
        job.result.task_filename,
        '下载订单文件：' + job.result.task_filename
      ));
    }
    if (job.scan_upper_planning_file && !wms.jobLinks.has(job.id + ':upper-plan')) {
      wms.jobLinks.add(job.id + ':upper-plan');
      var upperPlan = String(job.scan_upper_planning_file);
      var upperLine = wmsLinkLine(
        '/api/exports/' + encodeURIComponent(upperPlan), upperPlan,
        '下载上半区波次规划：' + upperPlan
      );
      upperLine.appendChild(labelPrintLinkTag('/api/exports/' + encodeURIComponent(upperPlan), upperPlan));
      log.appendChild(upperLine);
    }
    if (job.scan_upper_merged_file && !wms.jobLinks.has(job.id + ':upper-merged')) {
      wms.jobLinks.add(job.id + ':upper-merged');
      var upperPdf = String(job.scan_upper_merged_file).split(/[\\/]/).pop();
      log.appendChild(wmsLinkLine(
        '/api/jobs/' + job.id + '/scan-upper-merged', upperPdf,
        '下载上半区汇总拣货单：' + upperPdf
      ));
    }
    if (job.result && Array.isArray(job.result.custom_pick_files)) {
      job.result.custom_pick_files.forEach(function (file) {
        if (!file || !file.filename) return;
        var key = job.id + ':custom-pick:' + file.filename;
        if (wms.jobLinks.has(key)) return;
        wms.jobLinks.add(key);
        log.appendChild(wmsLinkLine(
          '/api/jobs/' + encodeURIComponent(job.id) + '/custom-pick/' + encodeURIComponent(file.filename),
          file.filename,
          '下载自定义拣货单：' + file.filename
        ));
      });
    }
    if (job.result && job.result.merged_file && !wms.jobLinks.has(job.id + ':merged')) {
      wms.jobLinks.add(job.id + ':merged');
      var mergedName = String(job.result.merged_file).split(/[\\/]/).pop();
      log.appendChild(wmsLinkLine(
        '/api/jobs/' + job.id + '/merged', mergedName, '下载全量合并文档：' + mergedName
      ));
    }
    if (job.result && job.result.merged_single_file && !wms.jobLinks.has(job.id + ':merged-single')) {
      wms.jobLinks.add(job.id + ':merged-single');
      var singleName = String(job.result.merged_single_file).split(/[\\/]/).pop();
      log.appendChild(wmsLinkLine(
        '/api/jobs/' + job.id + '/merged?kind=single', singleName, '下载单件合并文档：' + singleName
      ));
    }
    if (job.result && job.result.merged_mixed_file && !wms.jobLinks.has(job.id + ':merged-mixed')) {
      wms.jobLinks.add(job.id + ':merged-mixed');
      var mixedName = String(job.result.merged_mixed_file).split(/[\\/]/).pop();
      log.appendChild(wmsLinkLine(
        '/api/jobs/' + job.id + '/merged?kind=mixed', mixedName, '下载混件合并文档：' + mixedName
      ));
    }
  }
  function wmsRenderLog(job) {
    // 先保留完整任务记录，再筛选简要进度/结果链接。不要为了压缩展示删后端事件，
    // 检查点和细节仍用于结果回填、重试判断及日志详情。
    if(logPanel.parentNode !== $('wmsLog')) $('wmsLog').appendChild(logPanel);
    wmsRememberJob(job);
    if (job.follow_print && job.generation_mode !== 'scan') wmsFollowWatch(job);
    var log = $('wmsLog');
    while (wms.events < job.events.length) {
      var ev = job.events[wms.events++];
      // Structured checkpoints are internal recovery facts, not user log prose.
      if (ev.stage === 'segment_start' || ev.stage === 'print_checkpoint' || ev.stage === 'export_checkpoint') continue;
      /* 逐段波次事件：生成一个立即回填一个并变绿 */
      if (ev.stage === 'segment_wave') {
        try {
          var wv = JSON.parse(ev.message);
          if (wv && wv.wave_no) {
            var key = wv.channel + '|' + wv.seg_name;
            if (jobSegmentMatches(job, wv) && state.waveNos.get(key) !== wv.wave_no) {
              state.waveNos.set(key, wv.wave_no);
              refreshSegLine(key);
              updateMarksInPlace();
            }
            continue;
          }
        } catch (e) { /* 完整原文已保留在日志详情。 */ }
      }
    }
    wmsMaybeUpperExport(job);
    /* 任务完成后挂载其可下载文件（导出文件 / 合并文档），每个任务仅一次 */
    wmsAppendDownloadLinks(job);
    wmsSummary(job);
    log.scrollTop = log.scrollHeight;
    var last = job.events[job.events.length - 1];
    $('wmsMsg').textContent = job.generation_job_id?'跟随打印':(WMS_MODE_LABEL[job.mode]||job.mode);
    wmsRenderState();
  }
  function wmsStopPolling() {
    if (wms.timer) { clearInterval(wms.timer); wms.timer = null; }
    wms.pollEpoch += 1;
    var request = wms.pollRequest;
    wms.pollRequest = null;
    if (request) {
      clearTimeout(request.timeout);
      request.controller.abort();
    }
  }
  async function wmsAutoImport(job, epoch) {
    try {
      var resp = await fetch('/api/jobs/' + job.id + '/file');
      if (!resp.ok) return;
      var buf = await resp.arrayBuffer();
      if (epoch !== wms.pollEpoch) return;
      var name = (job.result && job.result.task_filename) || 'ParcelOutbound.xlsx';
      handleFile(new File([buf], name));
    } catch (e) { /* 自动导入失败不影响任务结果展示 */ }
  }
  function wmsLogLine(text, cls) {
    detailNotices.push({at:new Date().toISOString(),stage:cls||'提示',message:text});
    renderLogDetails();
    if(cls==='synced') return;
    if(['err','warn','failed'].indexOf(cls)>=0 && text.length>100) text=text.split(/[：:]/)[0]+'；请查看日志详情。';
    var log = $('wmsLog');
    var line = document.createElement('div');
    line.className = 'ev ' + (cls || 'warn');
    line.textContent = text;
    log.appendChild(line);
    log.scrollTop = log.scrollHeight;
  }
  function wmsAbortPolling(text) {
    /* 任务记录丢失/服务中断：停止轮询恢复空闲，提示用户刷新后重新提交 */
    wmsStopPolling();
    wms.jobId = null;
    wms.job = null;
    wmsSetBusy(false);
    wmsRenderState();
    wmsLogLine(text);
  }
  async function wmsPollOnce() {
    // 请求同时绑定任务 ID 和轮询代数 epoch。取消、换任务或重连后，晚到的旧响应
    // 即使 HTTP 成功也必须忽略，否则可能覆盖新任务、回填旧波次或误导入旧文件。
    if (!wms.jobId || wms.pollRequest || wms.cancelling) return;
    var request = { jobId: wms.jobId, epoch: wms.pollEpoch, controller: new AbortController() };
    wms.pollRequest = request;
    request.timeout = setTimeout(function () { request.controller.abort(); }, 10000);
    function current() {
      return wms.pollRequest === request && wms.jobId === request.jobId && wms.pollEpoch === request.epoch;
    }
    try {
      var resp = await fetch('/api/jobs/' + request.jobId, { signal: request.controller.signal });
      if (!current()) return;
      if (resp.status === 404) {
        wmsAbortPolling('任务记录不存在（本地服务可能已重启）。请刷新页面后重新提交任务。');
        return;
      }
      if (!resp.ok) throw new Error('任务查询失败：HTTP ' + resp.status);
      var job = await resp.json();
      if (!current()) return;
      if (!job || job.id !== request.jobId) throw new Error('任务查询返回了不匹配的任务');
      wms.job = job;
      wmsRenderLog(job);
      wms.errStreak = 0;
      var done = WMS_DONE.indexOf(job.status) !== -1;
      if (done) {
        wmsStopPolling();
        wms.jobId = null;
        wmsSetBusy(false);
        await wmsHandleTerminal(job);
      }
    } catch (e) {
      if (!current()) return;
      /* 连接中断：连续失败约 30 次后停止轮询并恢复空闲 */
      wms.errStreak = (wms.errStreak || 0) + 1;
      if (wms.errStreak >= 30) wmsAbortPolling('无法连接本地 WMS 服务（' + wms.errStreak + ' 次失败）。请确认服务已启动后刷新页面。');
    } finally {
      clearTimeout(request.timeout);
      if (wms.pollRequest === request) wms.pollRequest = null;
    }
  }
  async function wmsHandleTerminal(job) {
    var wasMode = wms.mode === job.mode;
    wmsRememberJob(job);
    // 终态不再保留任务模式，避免取消/成功后仍显示“可开始”或看起来像重试。
    if (wasMode) {
      wms.mode = null;
      wmsRenderModeSel();
    }
    wmsUpdateRunButton();
    // Polling, cancellation responses and restored completed plans share the
    // same once-only result handling; clicking cancel cannot undo completion.
    if (WMS_DONE.indexOf(job.status) === -1 || wms.terminalJobs.has(job.id)) return;
    wms.terminalJobs.add(job.id);
    if (wasMode && ['failed', 'partial'].indexOf(job.status) >= 0) wmsRetryHint(job);
    if (job.mode === 'generate_waves') {
      if (job.status === 'cancelled' || job.status === 'failed') {
        var confirmed = ((job.result && job.result.segments) || []).filter(function (s) { return s.wave_no; }).length;
        wmsLogLine('任务已停止：已完成 ' + confirmed + ' / 计划 ' + job.segments.length + ' 个分段；将按提交计划保存波次规划。' +
          (confirmed ? '' : '本次未确认生成任何波次。'), 'warn');
      }
      await wmsApplyWaveNos(job);
    }
    else if (job.status === 'succeeded' && job.mode === 'export' && !job.schedule_run_id) await wmsAutoImport(job, wms.pollEpoch);
  }
  function wmsStartPolling(job, alreadyRendered) {
    wms.latestJobs.set(job.mode, job);
    wms.mode = job.mode;
    wmsRenderModeSel();
    wmsInvalidateHistoryReads(false);
    wmsStopPolling();
    wms.job = job;
    wms.jobId = job.id;
    wms.errStreak = 0;
    wms.cancelling = false;
    if (!alreadyRendered) {
      wms.events = 0;
      var log = $('wmsLog');
      log.appendChild(wmsJobHeaderLine(job));
      wmsRenderLog(job);
    }
    wmsSetBusy(true);
    wms.timer = setInterval(wmsPollOnce, 1000);
  }
  function wmsEffectiveSegments() {
    // 渠道优先保持渠道内原顺序；扫描优先先取所有渠道的单件/混件，再取爆品/多件。
    var m = ms();
    var a = curAnalysis();
    var scan = state.generationMode === 'scan';
    var upper = [], lower = [];
    orderedChannels(a, m.order).forEach(function (ch) {
      if (!m.sel.channels.has(ch.id)) return;
      ch.segments.forEach(function (s) {
        if (!m.sel.segs.has(ch.id + '|' + s.name)) return;
        var item = { channel: ch.id, seg_name: s.name, kind: s.kind, order_nos: s.orderNos.slice() };
        if (scan && s.kind === 'paper' || scan && s.kind === 'mix') upper.push(item);
        else if (scan && (s.kind === 'hot' || s.kind === 'multi')) lower.push(item);
        else if (!scan) upper.push(item);
      });
    });
    return scan ? upper.concat(lower) : upper;
  }
  function wmsPlannedPrintWaves() {
    // Same ordered/selected blocks as the wave table; use internal kinds,
    // since the table's type text also labels hot-product waves as 单件.
    planIdentity();
    if (!state.records.length) return {waves: [], kinds: {}};
    var m = ms(), seen = new Set(), waves = [], kinds = {};
    collectBlocks(orderedChannels(curAnalysis(), m.order), m.sel.channels, m.sel.segs).forEach(function (block) {
      block.segs.forEach(function (seg) {
        if (seg.kind !== 'paper' && seg.kind !== 'mix') return;
        var wave = state.waveNos.get(block.ch.id + '|' + seg.name);
        if (!wave || seen.has(wave)) return;
        if (!/^[A-Za-z0-9_-]+$/.test(wave)) throw new Error('当前规划中的波次号格式异常：' + wave);
        seen.add(wave); waves.push(wave); kinds[wave] = seg.kind;
      });
    });
    return {waves: waves, kinds: kinds};
  }
  function wmsBuildCustomSegment(ch, seg, recordsByNo) {
    function locRank(loc) {
      var priority = state.locationData && state.locationData.priority;
      return priority && Object.prototype.hasOwnProperty.call(priority, loc) ? priority[loc] : Infinity;
    }
    var rows = new Map(), skuSet = new Set(), pickQty = 0;
    seg.orderNos.forEach(function (orderNo) {
      var rec = recordsByNo.get(orderNo);
      if (!rec) throw new Error('订单文件缺少订单：' + orderNo);
      rec.skus.forEach(function (sku) {
        var qty = rec.skuQty && rec.skuQty.get(sku);
        if (!(Number(qty) > 0)) throw new Error('订单 ' + orderNo + ' 的 SKU ' + sku + ' 缺少出库数量，无法生成自定义拣货单');
        var locs = Array.from((rec.skuLocations && rec.skuLocations.get(sku)) || []);
        if (!locs.length) locs = ['未指定'];
        var base = Math.floor(qty / locs.length), extra = qty % locs.length;
        locs.forEach(function (loc, li) {
          var part = base + (li < extra ? 1 : 0);
          if (part <= 0) return;
          var key = sku + '\u0000' + loc;
          var row = rows.get(key) || { sku: sku, loc: loc, qty: 0 };
          row.qty += part;
          rows.set(key, row);
          skuSet.add(sku);
          pickQty += part;
        });
      });
    });
    var outRows = Array.from(rows.values()).sort(function (x, y) {
      var delta = locRank(y.loc) - locRank(x.loc);
      return delta || x.sku.localeCompare(y.sku, 'zh') || x.loc.localeCompare(y.loc, 'zh');
    });
    if (!outRows.length) throw new Error('分段 ' + ch.id + ' / ' + seg.name + ' 没有可生成的 SKU/库位数据');
    return {
      channel: ch.id,
      seg_name: seg.name,
      kind: seg.kind,
      order_count: seg.orderCount,
      sku_count: skuSet.size,
      pick_qty: pickQty,
      rows: outRows
    };
  }

  function wmsCustomFollowSegments() {
    // 生成任务提交时还没有波次号；只提交已选 paper/mix 分段的拣货内容。
    var m = ms(), a = curAnalysis();
    var recordsByNo = new Map();
    state.records.forEach(function (r) { recordsByNo.set(r.orderNo, r); });
    var out = [];
    orderedChannels(a, m.order).forEach(function (ch) {
      if (!m.sel.channels.has(ch.id)) return;
      ch.segments.forEach(function (seg) {
        if (seg.kind !== 'paper' && seg.kind !== 'mix') return;
        if (!m.sel.segs.has(ch.id + '|' + seg.name)) return;
        out.push(wmsBuildCustomSegment(ch, seg, recordsByNo));
      });
    });
    return out;
  }

  function wmsCustomSheetSegments() {
    // 所有已选分段都尝试生成 Excel 数据；与 PDF 的手动/自动打印范围无关。
    var m = ms(), a = curAnalysis(), recordsByNo = new Map();
    state.records.forEach(function (r) { recordsByNo.set(r.orderNo, r); });
    var out = [];
    orderedChannels(a, m.order).forEach(function (ch) {
      if (!m.sel.channels.has(ch.id)) return;
      ch.segments.forEach(function (seg) {
        if (!m.sel.segs.has(ch.id + '|' + seg.name)) return;
        out.push(wmsBuildCustomSegment(ch, seg, recordsByNo));
      });
    });
    return out;
  }

  function wmsCustomSheetName(wave, used) {
    var base = String(wave || 'Wave').replace(/[\[\]\*\/\\\?:]/g, ' ').trim().slice(0, 31) || 'Wave';
    var name = base, n = 2;
    while (used.has(name.toLowerCase())) { name = (base.slice(0, 28) + '-' + n).slice(0, 31); n++; }
    used.add(name.toLowerCase());
    return name;
  }

  function wmsCustomTypeLabel(kind) {
    return {paper:'Single', mix:'Mix', hot:'Hot', multi:'Multi'}[kind] || 'Wave';
  }

  function wmsAppendCustomWaveSheets(data, table, outcomes, segments, upperOnly) {
    if (!data || !table || !Array.isArray(segments) || !segments.length) return 0;
    var segByKey = {}, waveByKey = {}, used = {};
    segments.forEach(function (seg) { segByKey[seg.channel + '\u0000' + seg.seg_name] = seg; });
    (outcomes || []).forEach(function (o) {
      if (o && o.wave_no) waveByKey[o.channel + '\u0000' + o.seg_name] = o.wave_no;
    });
    data.sheets.forEach(function (s) { used[String(s.name).toLowerCase()] = true; });
    var added = 0;
    table.waveRefs.slice().sort(function (a, b) { return a.row - b.row; }).forEach(function (ref) {
      if (upperOnly && ref.kind !== 'paper' && ref.kind !== 'mix') return;
      var key = ref.channel + '\u0000' + ref.seg_name;
      var seg = segByKey[key], wave = waveByKey[key];
      if (!seg || !wave) return;
      var rows = seg.rows || [];
      var aoa = [
        ['WAVE NO.', wave, 'ORDERS', seg.order_count],
        ['CHANNEL', seg.channel, 'SKUs', seg.sku_count],
        ['TYPE', wmsCustomTypeLabel(seg.kind), 'PICKS', seg.pick_qty],
        ['NO.', 'LOCATION', 'SKU', 'QTY', 'NOTE']
      ];
      rows.forEach(function (r, i) { aoa.push([i + 1, r.loc, r.sku, r.qty, '']); });
      var styles = [];
      // Plain layout: only bold the table header; no fills, borders or merged cells.
      for (var c2 = 0; c2 < 5; c2++) styles.push({ r: 3, c: c2, s: { font: { bold: true } } });
      data.sheets.push({
        name: wmsCustomSheetName(wave, new Set(Object.keys(used))),
        aoa: aoa, styles: styles,
        cols: [12, 20, 24, 10, 22].map(function (w) { return { wch: w }; }),
        freezeRows: 4, autofilter: 'A4:E' + aoa.length
      });
      used[data.sheets[data.sheets.length - 1].name.toLowerCase()] = true;
      added++;
    });
    return added;
  }

  function wmsCustomPickItems() {
    // 全部来自当前规划、已回填波次号和订单文件；不访问 WMS。
    var m = ms(), a = curAnalysis(), manualText = $('wmsWaves').value.trim();
    var recordsByNo = new Map();
    state.records.forEach(function (r) { recordsByNo.set(r.orderNo, r); });
    var manualWaves = null;
    if (manualText) {
      var parsed = wmsParseWaves();
      var bad = parsed.filter(function (v) { return v.indexOf('__INVALID__:') === 0; });
      if (bad.length) throw new Error('波次号格式异常：' + bad.map(function (v) { return v.slice(12); }).join('、'));
      manualWaves = parsed.filter(function (v) { return v.indexOf('__INVALID__:') !== 0; });
      if (!manualWaves.length) throw new Error('请至少输入一个波次号');
    }
    var byWave = new Map();
    orderedChannels(a, m.order).forEach(function (ch) {
      ch.segments.forEach(function (seg) {
        // 手动输入波次时不受分段类型约束；有波次、有订单/SKU 数据就生成。
        if (!manualWaves && seg.kind !== 'paper' && seg.kind !== 'mix') return;
        var key = ch.id + '|' + seg.name;
        var wave = state.waveNos.get(key);
        if (!wave) return;
        if (manualWaves && manualWaves.indexOf(wave) < 0) return;
        if (!manualWaves && (!m.sel.channels.has(ch.id) || !m.sel.segs.has(key))) return;
        if (byWave.has(wave)) throw new Error('波次号重复：' + wave);
        byWave.set(wave, { ch: ch, seg: seg, wave: wave });
      });
    });
    if (manualWaves) {
      var missing = manualWaves.filter(function (w) { return !byWave.has(w); });
      if (missing.length) throw new Error('以下波次在当前规划中找不到单件/混件分段：' + missing.join('、'));
    }
    var ordered = manualWaves ? manualWaves.map(function (w) { return byWave.get(w); }) :
      Array.from(byWave.values());
    if (!ordered.length) throw new Error('当前规划没有已生成的单件、混件波次；请先生成波次');
    return ordered.map(function (entry) {
      var item = wmsBuildCustomSegment(entry.ch, entry.seg, recordsByNo);
      item.wave_no = entry.wave;
      return item;
    });
  }

  async function wmsSubmit(mode, generationMode) {
    // 生成请求携带当前计划快照；后台执行的是提交时的订单，不实时读取网页。
    // 网络超时不代表提交失败：提示查询状态，不能自动再发一次生成请求。
    if (!mode || wms.active || wms.submitting) return;
    if (mode === 'generate_waves' && wms.clearPending) {
      status('历史清理尚未确认，请等待完成或在日志中重试清理后再建立波次。', 'err');
      return;
    }
    var waves = [];
    var printKinds = null;
    var customPrint = mode === 'print_waves' && wms.customPick;
    var customItems = null;
    var customFollowSegments = null;
    var customSheetSegments = null;
    var autoPrint = mode === 'print_waves' && !$('wmsWaves').value.trim();
    if (mode !== 'export') {
      if (customPrint) {
        try { customItems = wmsCustomPickItems(); } catch (e) { status(e.message, 'err'); return; }
        waves = customItems.map(function (item) { return item.wave_no; });
        if (!waves.length) { status('当前规划没有可生成自定义拣货单的波次', 'err'); return; }
      } else {
        var parsed = wmsParseWaves();
        var bad = parsed.filter(function (v) { return v.indexOf('__INVALID__:') === 0; });
        waves = parsed.filter(function (v) { return v.indexOf('__INVALID__:') !== 0; });
        if (bad.length) {
          status('波次号格式异常：' + bad.map(function (v) { return v.slice(12); }).join('、'), 'err');
          return;
        }
        if (autoPrint) {
          try {
            var planned = wmsPlannedPrintWaves();
            waves = planned.waves;
            printKinds = planned.kinds;
          }
          catch (e) { status(e.message, 'err'); return; }
          if (!waves.length) { status('当前规划没有已生成的单件或混件波次', 'err'); return; }
        }
      }
    }
    var body = {
      mode: mode,
      browser_mode: wms.headless ? 'headless' : 'headed',
      confirm_production: true
    };
    if (mode === 'generate_waves') {
      state.generationMode = generationMode === 'scan' ? 'scan' : 'channel';
      body.generation_mode = state.generationMode;
      body.follow_print = wms.followPrint;
      body.reckless = !!state.reckless;
      if (wms.followPrint && wms.customPick) {
        try { customFollowSegments = wmsCustomFollowSegments(); } catch (e) { status(e.message, 'err'); return; }
        body.custom_follow_print = true;
        body.custom_pick_segments = customFollowSegments;
      }
      body.segments = wmsEffectiveSegments();
      if (!body.segments.length) { status('没有可生成波次的分段：请先勾选渠道与分段', 'err'); return; }
      Object.assign(body, planIdentity());
      try {
        try { customSheetSegments = wmsCustomSheetSegments(); } catch (e) {
          customSheetSegments = null;
          wmsLogLine('自定义拣货单 Excel sheet 数据生成失败（不影响波次生成）：' + e.message, 'warn');
        }
        var snapshot = { version: 1, workbook: currentExportData() };
        if (customSheetSegments && customSheetSegments.length) snapshot.custom_pick_sheets = customSheetSegments;
        body.plan_snapshot = JSON.parse(JSON.stringify(snapshot));
      } catch (e) { status('无法保存提交计划，未建立波次：' + e.message, 'err'); return; }
    } else if (mode !== 'export') {
      body.wave_nos = waves;
      if (customPrint) {
        body.custom_pick = true;
        body.custom_pick_items = customItems;
      } else if (autoPrint && printKinds) body.wave_kinds = printKinds;
    }
    wmsStopPolling();
    var epoch = wms.pollEpoch;
    wms.submitting = true;
    try {
      var resp = await fetch('/api/jobs', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(10000)
      });
      if (epoch !== wms.pollEpoch) return;
      if (resp.status === 409) { status('已有任务在执行，请等待当前任务结束', 'err'); return; }
      if (!resp.ok) {
        var detail = '';
        try { detail = JSON.parse(await resp.text()).detail || ''; } catch (e) { }
        status('提交失败：' + (detail || '未知错误（HTTP ' + resp.status + '）'), 'err');
        wmsLogLine('提交失败：'+(typeof detail==='string'?detail:JSON.stringify(detail)),'err');
        return;
      }
      var job = await resp.json();
      if (epoch !== wms.pollEpoch) return;
      if (body.plan_snapshot && job.batch_id === body.batch_id && job.plan_id === body.plan_id) {
        wms.planSnapshots.set(job.id, { batch_id: body.batch_id, plan_id: body.plan_id, snapshot: body.plan_snapshot });
      }
      wmsStartPolling(job);
      if (customFollowSegments) wmsLogLine('自定义跟随打印已绑定：生成完成后使用 ' + customFollowSegments.length + ' 个单件/混件分段在本地生成 PDF，不访问 WMS。', 'info');
      if (customPrint) wmsLogLine('自定义拣货单：仅使用当前规划数据和订单文件本地生成 ' + waves.length + ' 份 PDF，不访问 WMS。', 'info');
      else if (autoPrint) wmsLogLine('打印清单自动取自当前规划：已生成的单件、混件，共 ' + waves.length + ' 个波次，按波次表顺序执行。', 'info');
    } catch (e) { if (epoch === wms.pollEpoch) status('提交结果未确认，请刷新查询任务状态，不要重复提交。', 'err'); }
    finally { wms.submitting = false; wmsUpdateRunButton(); }
  }
  async function wmsCancel() {
    if (!wms.jobId || wms.cancelling) return;
    var id = wms.jobId;
    wmsStopPolling(); // 取消请求发出即废弃旧查询，不能等其返回后再作废。
    var epoch = wms.pollEpoch;
    wms.cancelling = true;
    function current() { return wms.jobId === id && wms.pollEpoch === epoch; }
    try {
      var resp = await fetch('/api/jobs/' + id + '/cancel', { method: 'POST', signal: AbortSignal.timeout(10000) });
      if (!current()) return;
      if (resp.ok) {
        var job = await resp.json();
        if (!current()) return;
        if (!job || job.id !== id) throw new Error('取消响应的任务不匹配');
        wms.job = job;
        wmsRenderLog(job);
        wmsStopPolling();
        wms.jobId = null;
        wmsSetBusy(false);
        await wmsHandleTerminal(job);
      } else throw new Error('HTTP ' + resp.status);
    } catch (e) {
      if (current()) {
        wmsLogLine('取消请求未确认，将继续查询本任务状态：' + e.message, 'warn');
        wmsStartPolling(wms.job, true);
      }
    } finally { if (current() || !wms.jobId) wms.cancelling = false; }
  }
  /* 波次记录同步：从后端拉取已生成的波次号，回填到匹配分段（文字变绿）；导出统一在任务完成时进行 */
  async function wmsSyncWaveRecords() {
    if (!wms.available || wms.active || wms.clearPending || wms.historyRequest) return;
    var a;
    try { a = curAnalysis(); } catch (e) { return; }
    if (!a) return;
    var segKeys = new Set();
    a.channels.forEach(function (c) {
      c.segments.forEach(function (s) { segKeys.add(c.id + '|' + s.name); });
    });
    if (!segKeys.size) return;
    var identity = planIdentity();
    var epoch = wms.historyEpoch;
    var recordsAtStart = state.records;
    var controller = new AbortController();
    var request = { controller: controller, timeout: null };
    var timeout = setTimeout(function () { controller.abort(); }, 10000);
    request.timeout = timeout;
    wms.historyRequest = request;
    function current() {
      return wms.historyRequest === request && epoch === wms.historyEpoch &&
        wms.available && !wms.active && !wms.clearPending &&
        recordsAtStart === state.records && a === curAnalysis() && identity.plan_id === planIdentity().plan_id;
    }
    try {
      var resp = await fetch('/api/wave-records' + planQuery(identity), { signal: controller.signal });
      if (!current() || !resp.ok) return;
      var records = await resp.json();
      if (!current() || !Array.isArray(records)) return;
      var changed = 0;
      (records || []).forEach(function (r) {
        if (!r || !r.wave_no) return;
        var key = r.channel + '|' + r.seg_name;
        if (!segKeys.has(key) || !matchesCurrentSegment(r, r)) return;
        if (state.waveNos.get(key) === r.wave_no) return;
        state.waveNos.set(key, r.wave_no);
        refreshSegLine(key);
        changed += 1;
      });
      if (changed) {
        updateMarksInPlace();
        wmsLogLine('后台同步：补充回填 ' + changed + ' 个已完成分段的波次号（页面累计 ' + state.waveNos.size + ' 个，对应分段已变绿）。', 'synced');
      }
    } catch (e) { /* 读取中断由下一轮查询恢复，不能充当清理成功。 */ }
    finally {
      clearTimeout(timeout);
      if (wms.historyRequest === request) wms.historyRequest = null;
    }
  }
  /* 任务结束后回填已确认波次，并导出完整提交计划，包括取消、失败和零完成。 */
  async function wmsApplyWaveNos(job) {
    var outcomes = (job.result && job.result.segments) || [];
    var changed = false;
    outcomes.forEach(function (o) {
      if (o.wave_no) {
        var key = o.channel + '|' + o.seg_name;
        if (jobSegmentMatches(job, o) && state.waveNos.get(key) !== o.wave_no) {
          state.waveNos.set(key, o.wave_no);
          changed = true;
        }
      }
    });
    if (changed) {
      /* 就地刷新分段行（含变绿），并重算汇总；UI 异常不阻断导出 */
      try {
        outcomes.forEach(function (o) {
          if (o.wave_no) refreshSegLine(o.channel + '|' + o.seg_name);
        });
        updateMarksInPlace();
      } catch (e) { }
    }
    if (WMS_DONE.indexOf(job.status) !== -1) {
      await wmsAutoExport(job);
    }
  }
  function wmsBuildExportBuffer() {
    var data = currentExportData();
    if (!data) return null;
    var u8 = buildXlsxBuffer(data.sheets);
    var bin = '';
    for (var i = 0; i < u8.length; i += 8192) {
      bin += String.fromCharCode.apply(null, u8.subarray(i, Math.min(i + 8192, u8.length)));
    }
    return btoa(bin);
  }
  function wmsRenderExportLinks() {
    /* 从后端拉取最近导出清单，为尚未展示的文件追加下载链接（刷新页面后仍可恢复） */
    return fetch('/api/exports')
      .then(function (r) { return r.ok ? r.json() : []; })
      .then(function (items) {
        var log = $('wmsLog'), added = false;
        (items || []).forEach(function (it) {
          if (!it || !it.file || wms.linkedExports.has(it.file)) return;
          wms.linkedExports.add(it.file);
          var line = document.createElement('div');
          line.className = 'ev link';
          var a = document.createElement('a');
          a.href = it.url;
          a.download = it.file;
          a.textContent = '下载波次规划：' + it.file;
          line.appendChild(a);
          line.appendChild(labelPrintLinkTag(it.url, it.file));
          log.appendChild(line);
          added = true;
        });
        if(added) log.scrollTop = log.scrollHeight;
      })
      .catch(function () { });
  }
  function wmsMaybeUpperExport(job) {
    if (!job || job.mode !== 'generate_waves' || job.generation_mode !== 'scan') return;
    if (job.scan_upper_planning_file || wms.upperExportDone.has(job.id)) return;
    var hasComplete = (job.events || []).some(function (ev) { return ev.stage === 'scan_upper_complete'; });
    if (!hasComplete && ['upper_print','lower_generate','done'].indexOf(job.scan_phase) < 0) return;
    wmsUpperExport(job).catch(function (e) {
      if (!wms.upperExportErrors.has(job.id)) {
        wms.upperExportErrors.add(job.id);
        wmsLogLine('上半区波次规划导出失败：' + (e && e.message ? e.message : e), 'warn');
      }
    });
  }

  function wmsUpperExport(job) {
    if (wms.upperExportDone.has(job.id)) return Promise.resolve(true);
    var pending = wms.upperExportJobs.get(job.id);
    if (pending) return pending;
    var task = Promise.resolve().then(async function () {
      var saved = wms.planSnapshots.get(job.id);
      if (!saved) {
        var planResp = await fetch('/api/jobs/' + job.id + '/plan', { signal: AbortSignal.timeout(10000) });
        if (!planResp.ok) throw new Error('提交计划快照读取失败：HTTP ' + planResp.status);
        saved = await planResp.json();
      }
      if (saved.batch_id !== job.batch_id || saved.plan_id !== job.plan_id) throw new Error('提交计划身份不匹配');
      var data = JSON.parse(JSON.stringify(saved.snapshot.workbook));
      var table = data.sheets.find(function (s) { return s.name === '波次表'; });
      if (!table || !Array.isArray(table.waveRefs) || table.waveRefs.length !== job.segments.length) {
        throw new Error('提交计划波次表无效');
      }
      table.waveRefs.forEach(function (ref) {
        if (!table.aoa[ref.row]) throw new Error('提交计划波次行无效');
        table.aoa[ref.row][2] = '';
      });
      var upperRefs = {};
      table.waveRefs.forEach(function (ref) {
        if (ref.kind === 'paper' || ref.kind === 'mix') upperRefs[ref.channel + '\u0000' + ref.seg_name] = ref;
      });
      var upperOutcomes = ((job.result && job.result.segments) || []).filter(function (o) {
        return o.channel && o.seg_name && o.wave_no;
      });
      upperOutcomes.forEach(function (o) {
        var ref = upperRefs[o.channel + '\u0000' + o.seg_name];
        if (ref && table.aoa[ref.row] && o.wave_no) table.aoa[ref.row][2] = o.wave_no;
      });
      wmsAppendCustomWaveSheets(data, table, upperOutcomes, saved.snapshot.custom_pick_sheets, true);
      var bytes = buildXlsxBuffer(data.sheets);
      var resp = await fetch('/api/jobs/' + job.id + '/scan-upper-planning-export', {
        method: 'POST', headers: { 'Content-Type': 'application/octet-stream' },
        body: bytes, signal: AbortSignal.timeout(10000)
      });
      if (!resp.ok) throw new Error('服务返回 ' + resp.status);
      var result = await resp.json();
      job.scan_upper_planning_file = result.file;
      wms.upperExportDone.add(job.id);
      wms.upperExportErrors.delete(job.id);
      if (!wms.jobLinks.has(job.id + ':upper-plan')) {
        wms.jobLinks.add(job.id + ':upper-plan');
        wms.linkedExports.add(result.file);
        var upperLine = wmsLinkLine(
          result.url, result.file, '下载上半区波次规划：' + result.file
        );
        upperLine.appendChild(labelPrintLinkTag(result.url, result.file));
        $('wmsLog').appendChild(upperLine);
      }
      wmsLogLine('上半区波次规划已导出：' + result.file, 'completed');
      return true;
    }).finally(function () {
      wms.upperExportJobs.delete(job.id);
    });
    wms.upperExportJobs.set(job.id, task);
    return task;
  }

  function wmsAutoExport(job) {
    // 每个任务复用同一保存 Promise 与字节缓存；重试只保存文件，不重复生成波次。
    // 失败/取消也导出完整提交计划，只填写本任务已确认的波次，未完成行保持空白。
    // 此步骤由前端触发；页面关闭时完成的任务，在恢复历史时补做保存。
    if (job.planning_export_file) { wmsRenderExportLinks(); return Promise.resolve(true); }
    var entry = wms.exportJobs.get(job.id);
    if (!entry) {
      entry = { bytes: null, filename: '', pending: null, done: false, retryLink: null };
      wms.exportJobs.set(job.id, entry);
      if (!job.has_plan_snapshot || !job.batch_id || !job.plan_id) {
        entry.unbound = true;
        wmsLogLine('此任务没有可靠的提交计划快照，已保留日志，但不会回填或自动导出当前计划；无需重新生成波次。', 'warn');
      }
    }
    if (entry.done) return Promise.resolve(true);
    if (entry.pending) return entry.pending;
    if (entry.unbound) return Promise.resolve(false);
    entry.pending = Promise.resolve().then(async function () {
      try {
        if (!entry.bytes) {
          var saved = wms.planSnapshots.get(job.id);
          if (!saved) {
            var planResp = await fetch('/api/jobs/' + job.id + '/plan', { signal: AbortSignal.timeout(10000) });
            if (!planResp.ok) throw new Error('提交计划快照读取失败：HTTP ' + planResp.status);
            saved = await planResp.json();
          }
          if (saved.batch_id !== job.batch_id || saved.plan_id !== job.plan_id) throw new Error('提交计划身份不匹配');
          var data = JSON.parse(JSON.stringify(saved.snapshot.workbook));
          var table = data.sheets.find(function (s) { return s.name === '波次表'; });
          if (!table || !Array.isArray(table.waveRefs) || table.waveRefs.length !== job.segments.length) throw new Error('提交计划波次表无效');
          // Snapshot may contain earlier runs' numbers. Only this job's confirmed
          // results belong in its export; keep the cached original untouched.
          table.waveRefs.forEach(function (ref) {
            if (!table.aoa[ref.row]) throw new Error('提交计划波次行无效');
            table.aoa[ref.row][2] = '';
          });
          var outcomes = (job.result && job.result.segments) || [];
          outcomes.forEach(function (o) {
            if (!o.wave_no) return;
            var ref = table.waveRefs.find(function (r) { return r.channel === o.channel && r.seg_name === o.seg_name; });
            if (!ref || !table.aoa[ref.row]) throw new Error('已确认波次不属于提交计划');
            table.aoa[ref.row][2] = o.wave_no;
          });
          wmsAppendCustomWaveSheets(data, table, outcomes || [], saved.snapshot.custom_pick_sheets, false);
          entry.filename = data.filename;
          entry.bytes = buildXlsxBuffer(data.sheets);
        }
        if (entry.retryLink) entry.retryLink.textContent = '保存中…';
        var resp = await fetch('/api/jobs/' + job.id + '/planning-export', {
          method: 'POST', headers: { 'Content-Type': 'application/octet-stream' },
          body: entry.bytes, signal: AbortSignal.timeout(10000)
        });
        if (!resp.ok) throw new Error('服务返回 ' + resp.status);
        entry.done = true;
        entry.bytes = null;
        wms.planSnapshots.delete(job.id);
        if (entry.retryLink) { entry.retryLink.parentNode.remove(); entry.retryLink = null; }
        wmsRenderExportLinks();
        if (job.follow_print) wmsRefreshFollow();
        return true;
      } catch (e) {
        wmsLogLine('自动导出失败：' + (e && e.message ? e.message : e) + '。可重试保存文件，无需重新生成波次。', 'err');
        if (!entry.retryLink) {
          var line = document.createElement('div');
          line.className = 'ev link';
          var link = document.createElement('a');
          link.href = '#';
          link.onclick = function (event) { event.preventDefault(); wmsAutoExport(job); };
          line.appendChild(link);
          $('wmsLog').appendChild(line);
          entry.retryLink = link;
        }
        entry.retryLink.textContent = '重试保存文件：' + (entry.filename || '波次规划');
        return false;
      }
    }).finally(function () { entry.pending = null; });
    return entry.pending;
  }
  var followCards = new Map(), followSeen = new Set(), followRequest = false, followTimer = null;
  function wmsFollowWatch(job) {
    if (!followCards.has(job.id)) {
      var card = document.createElement('div');
      card.className = 'ev follow-print-status';
      $('wmsLog').appendChild(card);
      followCards.set(job.id, card);
    }
    wmsFollowCard(job);
    if (!followTimer) followTimer = setInterval(wmsRefreshFollow, 3000);
  }
  function wmsFollowCard(job) {
    var card = followCards.get(job.id);
    if (!card) return;
    card.innerHTML = '';
    var labels = {waiting_generation:'等待生成完成',waiting_file:'等待规划文件保存',pending:'等待浏览器空闲',started:'已启动',cancelled:'已取消',skipped:'没有单件或混件，已跳过',blocked:'未启动，请查看日志详情'};
    var stopped = ['failed','partial','cancelled'].indexOf(job.status)>=0;
    card.textContent = '跟随打印 · ' + (stopped ? '生成未全部完成，不自动打印' : (labels[job.follow_print_state]||'等待生成完成'));
    if (!job.follow_print_job_id && !stopped && ['waiting_generation','waiting_file','pending'].indexOf(job.follow_print_state)>=0) {
      var cancel = document.createElement('a'); cancel.href='#'; cancel.textContent='　取消跟随打印';
      cancel.onclick=async function(e){e.preventDefault();try{
        var r=await fetch('/api/jobs/'+job.id+'/follow-print/cancel',{method:'POST'});
        if(!r.ok) throw new Error('状态已变化，请刷新后取消打印任务');
        await wmsRefreshFollow();
      }catch(err){wmsLogLine(err.message);}};
      card.appendChild(cancel);
    }
  }
  async function wmsRefreshFollow() {
    if(followRequest || !followCards.size) return;
    followRequest=true;
    var epoch=wms.pollEpoch;
    try {
      var response=await fetch('/api/jobs',{signal:AbortSignal.timeout(5000)});
      if(!response.ok) return;
      var jobs=await response.json();
      jobs.forEach(function(j){if(j.follow_print) wmsFollowCard(j);});
      jobs.forEach(function(parent){
        if(!parent.follow_print_job_id || !followCards.has(parent.id)) return;
        var child=jobs.find(function(j){return j.id===parent.follow_print_job_id;});
        var visited=new Set();
        while(child && child.retry_job_id && !visited.has(child.id)){
          visited.add(child.id); child=jobs.find(function(j){return j.id===child.retry_job_id;});
        }
        if(child) followCards.get(parent.id).textContent='跟随打印 · '+(WMS_STATE_LABEL[child.status]||child.status);
      });
      if(epoch!==wms.pollEpoch || wms.active || wms.submitting) return;
      // Adopt only a new linked print attempt; never repeatedly override manual choices.
      var child=jobs.find(function(j){return j.generation_job_id && followCards.has(j.generation_job_id) && !j.retry_job_id && !followSeen.has(j.id);});
      if(child){
        followSeen.add(child.id);
        if(['queued','running'].indexOf(child.status)>=0){
          wmsStartPolling(child,false);
          await wmsPollOnce();
        } else {
          // 新子任务可能在下次轮询前已完成：只挂结果链接，不激活模式和运行按钮。
          wmsRememberJob(child);
          wmsAppendDownloadLinks(child);
        }
      }
    } catch(e) { /* Reconcile again after connectivity returns. */ }
    finally {followRequest=false;}
  }
  function wmsEnsureHealthLoop() {
    if (wms.healthTimer) return;
    wms.healthTimer = setInterval(function () {
      fetch('/api/health', { signal: AbortSignal.timeout(1500) })
        .then(function (r) { return r.ok; })
        .then(wmsSetAvailable)
        .catch(function () { wmsSetAvailable(false); });
    }, 10000);
  }
  function wmsSetAvailable(ok) {
    wmsEnsureHealthLoop();
    if (wms.available === ok) return;  // 状态未变化时不动界面
    if (!ok) wmsInvalidateHistoryReads(false);
    wms.available = ok;
    if(!ok) cutoffIndicator(null);
    $('wmsSection').style.display = ok ? '' : 'none';
    $('wmsPanel').hidden = !ok;
    if (!ok) {
      // 日志详情/定时任务按钮随联动区隐藏，断开时必须退回规划页，避免停留在无返回入口的面板。
      $('logDetailsPanel').hidden = true;
      $('schedulePanel').hidden = true;
      $('labelPrintPanel').hidden = true;
      $('cleanupPanel').hidden = true;
      $('btnFileCleanup').setAttribute('aria-expanded','false');
      $('out').hidden = false;
      $('btnLogDetails').setAttribute('aria-expanded', 'false');
      $('btnLabelPrint').setAttribute('aria-expanded', 'false');
      $('btnSchedule').setAttribute('aria-expanded', 'false');
    }
    var wmsIndicator = $('wmsExportIndicator');
    if (wmsIndicator) {
      wmsIndicator.className = 'wms-export-indicator ' + (ok ? 'ok' : 'err');
      wmsIndicator.title = ok ? '本地 WMS 服务正常' : '本地 WMS 服务不可用';
    }
    if (ok) {
      wmsRestore();  // 内部在日志重建完成后追加波次规划导出链接
      if (!wms.recTimer) {
        wms.recTimer = setInterval(wmsSyncWaveRecords, 5000);
        wmsSyncWaveRecords();
      }
    } else if (wms.recTimer) {
      clearInterval(wms.recTimer);
      wms.recTimer = null;
    }
    if (!ok) wmsAbortPolling('本地 WMS 服务连接已中断；恢复连接后将重新查询任务状态，请勿据此重复提交。');
  }
  function wmsClearRestoredSidebarLog() {
    // 刷新只清空“本次页面会话”的简要日志；历史任务仍完整保留在“日志详情”，
    // 避免恢复日志把侧栏反复撑满并挤压其他元素。
    if (sidebarLogClearedOnLoad) return;
    sidebarLogClearedOnLoad = true;
    var log = $('wmsLog');
    Array.from(log.children).forEach(function (child) {
      if (child !== logPanel) child.remove();
    });
    summaryCards.clear();
    wms.events = 0;
    wms.historyRetryLink = null;
    log.scrollTop = 0;
  }
  async function wmsRestore() {
    // 刷新后主页面日志从空白开始：只恢复后台状态（任务记录、波次回填、待导出保存、
    // 实时运行中的任务），不把历史任务/截单/下载链接回放到侧栏。
    var epoch = wms.pollEpoch;
    var jobs = [];
    var activeJob = null;
    var firstClear = !sidebarLogClearedOnLoad;
    try {
      var resp = await fetch('/api/jobs');
      if (resp.ok) {
        jobs = (await resp.json()).filter(function(j){return !j.schedule_run_id;});
        if (epoch !== wms.pollEpoch || wms.active || wms.submitting) return;
        jobs.forEach(function(j){
          if (j.generation_job_id) followSeen.add(j.id);
          wmsRememberJob(j);
        });
        activeJob = jobs.filter(function(j){return WMS_ACTIVE.indexOf(j.status) !== -1;})[0] || null;
        // 页面离线时已完成的计划也能从提交快照恢复导出，无需重新执行 WMS。
        for (var j of jobs) {
          if (j.mode === 'generate_waves' && WMS_DONE.indexOf(j.status) !== -1 && !wms.terminalJobs.has(j.id)) {
            await wmsHandleTerminal(j);
          }
        }
      }
    } catch (e) { }
    await wmsRenderExportLinks();
    wmsRestoreHistoryRetry();
    revealCutoffLogs();
    if (firstClear) {
      wmsClearRestoredSidebarLog();
      if (!activeJob) {
        wms.job = null;
        wms.jobId = null;
        wmsRenderState();
        var msgEl = $('wmsMsg');
        if (msgEl) msgEl.textContent = '';
        var retryProgressEl = $('wmsRetryProgress');
        if (retryProgressEl) retryProgressEl.hidden = true;
      }
    }
    if (activeJob && epoch === wms.pollEpoch && !wms.active && !wms.submitting) {
      // 刷新时仍在执行的任务属于当前实时状态，从此刻起继续显示；历史任务不回放。
      wmsStartPolling(activeJob, false);
    }
  }

  /* 一个每日截单；调度、下载和合并属于后端，只有用户点击才分析。 */
  var cutoffBusy = false, cutoffLoading = false, cutoffData = null, cutoffDirty = false, cutoffRequest = false, cutoffLastProblem = null;
  var cutoffLogBaseline = null;
  var cutoffLabels = {base:'预导出中',waiting:'等待截单',delta:'增量导出中',merge:'合并校验中',succeeded:'文件已就绪',failed:'失败',missed:'已错过'};
  function revealCutoffLogs() {
    // 移动现有卡片，不复制节点。定位卡片顶部使标题和加载入口同时可见；
    // 活跃任务期间不抢占其进度视图。
    if(!cutoffData || wms.active || wms.submitting) return;
    var log=$('wmsLog'),latest=null;
    cutoffData.runs.slice(0,5).reverse().forEach(function(run){
      var card=$('cutoff-log-'+run.id);
      if(card){log.appendChild(card);latest=card;}
    });
    if(latest) log.scrollTop += latest.getBoundingClientRect().top-log.getBoundingClientRect().top-log.clientTop-9;
  }
  function cutoffView(open) {
    $('logDetailsPanel').hidden = true;
    $('btnLogDetails').setAttribute('aria-expanded','false');
    $('labelPrintPanel').hidden = true;
    $('btnLabelPrint').setAttribute('aria-expanded','false');
    $('cleanupPanel').hidden = true;
    $('btnFileCleanup').setAttribute('aria-expanded','false');
    $('schedulePanel').hidden = !open;
    $('out').hidden = open;
    $('btnSchedule').setAttribute('aria-expanded', String(open));
  }
  function cutoffTime(value, zone) {
    if(!value) return '—';
    return new Intl.DateTimeFormat('zh-CN',{timeZone:zone,year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hour12:false}).format(new Date(value));
  }
  function cutoffFileLink(run, download) {
    var a = document.createElement('a');
    a.className = 'schedule-file';
    a.href = '/api/schedule/runs/' + encodeURIComponent(run.id) + '/file';
    a.textContent = download ? '下载' : run.filename + ' · 点击加载分析';
    if(download) {a.download = run.filename;}
    else a.onclick = function(e){e.preventDefault();cutoffLoad(run);};
    return a;
  }
  async function cutoffLoad(run) {
    // 截单只在后台产出文件；用户点击才走正常导入分析。先查任务占用，避免覆盖
    // 正在生成所依赖的页面规划；替换已有订单前由用户确认。
    if(cutoffLoading || wms.active || wms.submitting || cutoffBusy) {status('请等待当前任务结束后再加载截单订单。','err');return;}
    cutoffLoading=true; wms.submitting=true; wmsUpdateRunButton(); $('btnImport').disabled=true;
    try {
      var jobs = await cutoffFetch('/api/jobs');
      if(jobs.some(function(j){return WMS_ACTIVE.indexOf(j.status)>=0;})) throw new Error('后台任务正在运行，请稍后加载。');
      if(state.records.length && !window.confirm('加载截单订单将替换当前规划与波次标记，是否继续？')) return;
      var response=await fetch('/api/schedule/runs/'+encodeURIComponent(run.id)+'/file',{signal:AbortSignal.timeout(60000)});
      if(!response.ok) throw new Error('截单文件无法读取，请检查执行记录或下载文件。');
      var bytes=await response.arrayBuffer();
      var loaded=await new Promise(function(resolve){handleFile(new File([bytes],run.filename),resolve);});
      if(loaded) {cutoffView(false);wmsLogLine('已加载截单结果：'+cutoffTime(run.cutoff,run.timezone)+'（'+run.timezone+'）。','completed');}
    } catch(e) {wmsLogLine('截单加载失败：'+e.message,'failed');}
    finally {cutoffLoading=false;wms.submitting=false;$('btnImport').disabled=false;wmsUpdateRunButton();}
  }
  async function cutoffFetch(url, options) {
    var response=await fetch(url,Object.assign({signal:AbortSignal.timeout(10000)},options||{}));
    var data=await response.json();
    if(!response.ok) throw new Error(typeof data.detail==='string'?data.detail:JSON.stringify(data.detail||'请求失败'));
    return data;
  }
  function cutoffIndicator(data) {
    // 状态点表示“所有定时任务是否有启用且调度正常”，单次失败/错过不改变灯色。
    // 优先使用共用的定时任务数据；未加载时退回旧截单接口以保持兼容。
    var ready, label;
    if (scheduledData && Array.isArray(scheduledData.tasks)) {
      var tasks=scheduledData.tasks;
      var enabled=tasks.filter(function(t){return t.enabled;});
      var problems=tasks.filter(function(t){return t.error;});
      var running=tasks.some(function(t){return t.running;});
      ready=enabled.length>0 && problems.length===0;
      label=problems.length?'异常：'+problems.map(function(t){return t.name+'（'+t.error+'）';}).join('；'):!enabled.length?'未启用（无定时任务）':running?'正在执行':'已启用，调度正常';
    } else {
      ready=!!(data && data.config && data.config.enabled && !data.error && data.next_cutoff);
      label=!data?'服务未连接':data.error?'调度异常':!data.config.enabled?'未启用（无定时截单）':!data.next_cutoff?'调度异常':data.browser_busy?'正在执行':'已启用，调度正常';
    }
    $('btnSchedule').classList.toggle('scheduled-on',ready);
    $('btnSchedule').classList.toggle('schedule-attention',!ready);
    $('btnSchedule').title='定时任务：'+label;
    $('btnSchedule').setAttribute('aria-label','定时任务：'+label);
  }
  function cutoffRender(data, fill) {
    cutoffData = data;
    cutoffBusy = !!data.browser_busy;
    wmsUpdateRunButton();
    cutoffIndicator(data);
    if (data.error && cutoffLastProblem !== data.error) {
      wmsLogLine('定时截单调度异常：' + data.error, 'failed');
      cutoffLastProblem = data.error;
    } else if (!data.error && cutoffLastProblem) {
      cutoffLastProblem = null;
    }
    if (cutoffLogBaseline === null) {
      cutoffLogBaseline = new Set((data.runs || []).map(function (run) { return run.id; }));
    }
    data.runs.slice(0, 5).reverse().forEach(function (run) {
      // 刷新时已存在的截单记录不回放到侧栏；只显示刷新后新产生的截单任务。
      if (cutoffLogBaseline.has(run.id)) return;
      var id = 'cutoff-log-' + run.id, line = $(id), sig = JSON.stringify(run);
      if (line && line.dataset.signature === sig) return;
      var log = $('wmsLog'), atBottom = log.scrollTop + log.clientHeight >= log.scrollHeight - 30;
      if (!line) {
        line = document.createElement('div');
        line.id = id;
        line.className = 'ev link cutoff-log';
        log.appendChild(line);
      }
      line.dataset.signature = sig;
      line.replaceChildren();
      var title = document.createElement('div');
      title.className = 'ev jobhead';
      title.textContent = '截单 ' + cutoffTime(run.cutoff, run.timezone) + ' · ' + (cutoffLabels[run.status] || run.status);
      line.appendChild(title);
      if (run.status === 'succeeded') line.append(cutoffFileLink(run, false), cutoffFileLink(run, true));
      if (run.status === 'failed') {
        var hint = document.createElement('div');
        hint.textContent = '截单失败，请在定时任务中重试；原因见日志详情。';
        line.appendChild(hint);
      }
      if (atBottom) log.scrollTop += line.getBoundingClientRect().top - log.getBoundingClientRect().top - log.clientTop - 9;
    });
    renderLogDetails();
  }
  async function cutoffRefresh() {
    if (cutoffRequest) return;
    cutoffRequest = true;
    try {
      var data = await cutoffFetch('/api/schedule');
      if (data && data.config && Array.isArray(data.runs)) cutoffRender(data, true);
    } catch (e) {
      cutoffIndicator(null);
      var problem = '定时服务不可用：' + e.message;
      if (cutoffLastProblem !== problem) {
        wmsLogLine(problem, 'failed');
        cutoffLastProblem = problem;
      }
    } finally {
      cutoffRequest = false;
    }
  }
  function cutoffInit() {
    $('btnSchedule').onclick = function () {
      var open = $('schedulePanel').hidden;
      cutoffView(open);
      if (open) {
        scheduledLoad(true);
        cutoffRefresh();
      }
    };
    if (typeof location !== 'undefined' && location.protocol !== 'file:') {
      cutoffRefresh();
      setInterval(function () { if (wms.available) cutoffRefresh(); }, 5000);
    }
  }
  cutoffInit();

  /* ---------- 定时任务：定时截单 + 内库库存文件更新 ---------- */
  var scheduledData = null;
  var scheduledLoading = false;
  var scheduledLastSignature = null;
  var scheduledRequest = null;
  var scheduledLastProblem = null;
  var scheduledEditingKey = null;
  var scheduledConfirmKey = null;
  var scheduledPreviewTimer = null;
  var scheduledPreviewSeq = 0;
  var scheduledOpenHistory = new Set();
  var scheduledShowAll = new Set();
  var ST_MODES = [['daily', '每天'], ['weekly', '每周'], ['monthly', '每月'], ['interval', '间隔']];
  var ST_WEEKDAYS = [[1, '周一'], [2, '周二'], [3, '周三'], [4, '周四'], [5, '周五'], [6, '周六'], [7, '周日']];
  var ST_INTERVAL_UNITS = [['minute', '分钟'], ['hour', '小时'], ['day', '天']];
  var ST_TRIGGER_LABELS = { schedule: '定时', manual: '手动', retry: '重试' };

  function stEsc(value) { return esc(value == null ? '' : value); }
  function stIcon(key) {
    if (key === 'inventory') {
      return '<svg viewBox="0 0 24 24" width="19" height="19" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M4 8.5 12 4l8 4.5v7L12 20l-8-4.5z"/><path d="M4 8.5 12 13l8-4.5M12 13v7"/></svg>';
    }
    return '<svg viewBox="0 0 24 24" width="19" height="19" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M6 3v4a5 5 0 0 0 5 5 5 5 0 0 0-5 5v4"/><path d="M18 3v4a5 5 0 0 1-5 5 5 5 0 0 1 5 5v4"/><path d="M8 21h8M8 3h8"/></svg>';
  }
  function stDuration(ms) {
    if (ms == null || !isFinite(ms)) return '—';
    if (ms < 1000) return Math.max(0, Math.round(ms)) + ' 毫秒';
    var sec = Math.round(ms / 1000);
    if (sec < 60) return sec + ' 秒';
    var minutes = Math.floor(sec / 60), rest = sec % 60;
    return minutes + ' 分' + (rest ? ' ' + rest + ' 秒' : '');
  }
  function stRunChip(run) {
    var map = { succeeded: 'ok', failed: 'err', running: 'run', retrying: 'warn', waiting: 'warn', missed: 'muted' };
    return '<span class="st-chip ' + (map[run.display_status] || 'muted') + '">' + stEsc(run.status_label || run.display_status) + '</span>';
  }
  // 操作结果一律写入侧栏日志（同时进入日志详情），不在任务页顶部插入提示条，
  // 避免提示出现/消失时把汇总和卡片反复向下挤动。
  function stShowNotice(message, ok) {
    if (!message) return;
    wmsLogLine(message, ok ? 'completed' : 'failed');
  }
  async function scheduledFetch(url, options) {
    var response = await fetch(url, Object.assign({ signal: AbortSignal.timeout(15000) }, options || {}));
    var data = await response.json().catch(function () { return {}; });
    if (!response.ok) {
      var detail = data && data.detail;
      throw new Error(typeof detail === 'string' ? detail : JSON.stringify(detail || ('请求失败（HTTP ' + response.status + '）')));
    }
    return data;
  }
  function stSummaryHtml(data) {
    var s = data.summary || {};
    var enabled = s.enabled || 0, total = s.total || 0;
    return '<div class="st-sum"><span class="st-dot' + (enabled ? '' : ' red') + '"></span><span class="k">已启用</span><b>' + enabled + ' / ' + total + '</b></div>'
      + '<div class="st-sum grow"><span class="st-dot' + (s.next_task ? ' cyan' : '') + '"></span><span class="k">下次运行</span><b>' + stEsc(s.next_run_text || '—') + '</b>' + (s.next_task ? '<span>· ' + stEsc(s.next_task) + '</span>' : '') + '</div>'
      + '<div class="st-sum"><span class="st-dot' + ((s.running || 0) ? ' cyan' : '') + '"></span><span class="k">运行中</span><b>' + (s.running || 0) + '</b></div>'
      + '<div class="st-sum"><span class="k">今日</span><b>成功 ' + (s.today_success || 0) + '</b><span>· 失败 ' + (s.today_failed || 0) + '</span></div>';
  }
  function stRunActions(task, run) {
    var actions = [];
    if (task.key === 'cutoff') {
      if (run.can_load) actions.push('<button class="st-link" type="button" data-st-load="' + stEsc(run.id) + '">加载分析</button>');
      if (run.can_download && run.file_url) actions.push('<a class="st-link" href="' + stEsc(run.file_url) + '" download>下载</a>');
      if (run.can_retry) actions.push('<button class="st-link danger" type="button" data-st-retry="' + stEsc(run.id) + '">重试</button>');
    } else {
      if (run.can_resume) actions.push('<button class="st-link danger" type="button" data-st-resume="' + stEsc(run.id) + '" title="请先在本机重新登录 WMS，再点此恢复">重新登录后恢复</button>');
      else if (run.can_retry) actions.push('<button class="st-link danger" type="button" data-st-retry="' + stEsc(run.id) + '">' + (run.status === 'retrying' ? '立即重试' : '重试') + '</button>');
    }
    actions.push('<button class="st-link dim" type="button" data-st-detail="' + stEsc(run.id) + '">详情</button>');
    return actions.join('');
  }
  function stRunsHtml(task, showAll) {
    var runs = task.runs || [];
    if (!runs.length) return '<div class="st-empty">暂无运行记录</div>';
    var shown = showAll ? runs : runs.slice(0, 4);
    var rows = shown.map(function (run) {
      var trigger = ST_TRIGGER_LABELS[run.trigger] || run.trigger || '定时';
      var attempt = (run.attempt || 1) > 1 ? '<span class="st-tag">第 ' + run.attempt + ' 次</span>' : '';
      return '<tr>'
        + '<td><span class="st-time">' + stEsc(run.occurrence_text || '—') + '</span><span class="st-tag">' + stEsc(trigger) + '</span>' + attempt + '</td>'
        + '<td>' + stRunChip(run) + '</td>'
        + '<td>' + stEsc(stDuration(run.duration_ms)) + '</td>'
        + '<td class="st-wrap">' + stEsc(run.summary || '—') + '</td>'
        + '<td>' + stRunActions(task, run) + '</td>'
        + '</tr>';
    }).join('');
    var foot = '<div class="st-runs-foot"><span>共 ' + task.run_count + ' 条运行记录' + (task.run_count > 4 ? ' · 当前展示 ' + shown.length + ' 条' : '') + '</span>'
      + (task.run_count > 4 ? '<button class="st-link" type="button" data-st-all="' + stEsc(task.key) + '">' + (showAll ? '收起' : '查看全部') + '</button>' : '') + '</div>';
    return '<div class="st-runs-wrap"><table class="st-runs"><thead><tr><th>时间 / 触发</th><th>状态</th><th>耗时</th><th>结果摘要</th><th>操作</th></tr></thead><tbody>' + rows + '</tbody></table></div>' + foot;
  }
  function stLastHtml(task) {
    var last = task.last_run;
    if (!last) return '<div class="st-meta-main" style="color:var(--muted);font-weight:500">暂无记录</div><div class="st-meta-sub">首次运行后在此显示结果摘要</div>';
    return '<div class="st-meta-main">' + stRunChip(last) + '<span>' + stEsc(last.occurrence_text || '—') + '</span><span class="st-meta-sub" style="margin:0">· ' + stEsc(stDuration(last.duration_ms)) + '</span></div>'
      + '<div class="st-result">' + (task.key === 'inventory' ? '回执：<b>' : '结果：<b>') + stEsc(last.summary || '—') + '</b></div>';
  }
  function stCardHtml(task, data) {
    var anyRunning = (data.summary && data.summary.running) > 0;
    var running = !!task.running;
    var runDisabled = running || anyRunning;
    var runTitle = running ? '当前任务正在运行' : (anyRunning ? '其他 WMS 任务正在运行，请等待结束' : '立即执行一次，不改变下次运行时间');
    var runLabel = running ? '运行中…' : (anyRunning ? '等待其他任务' : '立即执行');
    var toggleLabel = task.enabled ? '已启用' : '已暂停';
    var nextMain = task.enabled ? stEsc(task.next_run_text || '—') : '—';
    var nextHint = task.enabled ? stEsc(task.next_run_hint || '') : '启用后计算下一次运行';
    var last = task.last_run;
    var lastSummary = last ? (last.status_label + ' · ' + (last.occurrence_text || '—')) : '暂无运行记录';
    var open = scheduledOpenHistory.has(task.key);
    var showAll = scheduledShowAll.has(task.key);
    var errorNote = task.error ? '<div class="st-note warn" style="margin:0 18px 12px">调度异常：' + stEsc(task.error) + '</div>' : '';
    return '<article class="st-card' + (running ? ' running' : '') + '" data-st-key="' + stEsc(task.key) + '">'
      + '<div class="st-card-head">'
      + '<div class="st-task-main"><div class="st-icon' + (task.key === 'inventory' ? ' inventory' : '') + '">' + stIcon(task.key) + '</div>'
      + '<div><div class="st-name-row"><h3 class="st-name">' + stEsc(task.name) + '</h3><span class="st-kind">' + stEsc(task.type_label || '') + '</span></div>'
      + '<p class="st-desc">' + stEsc(task.description || '') + '</p></div></div>'
      + '<div class="st-controls">'
      + '<div class="st-switch-wrap"><span class="st-switch-label' + (task.enabled ? '' : ' off') + '">' + toggleLabel + '</span><label class="st-switch"><input type="checkbox" data-st-toggle="' + stEsc(task.key) + '"' + (task.enabled ? ' checked' : '') + (running ? ' disabled' : '') + ' aria-label="' + stEsc(task.name) + '启用开关"><i></i></label></div>'
      + '<button class="st-btn primary" type="button" data-st-run="' + stEsc(task.key) + '"' + (runDisabled ? ' disabled' : '') + ' title="' + stEsc(runTitle) + '"><span class="st-play"></span>' + runLabel + '</button>'
      + '<button class="st-btn secondary" type="button" data-st-config="' + stEsc(task.key) + '"' + (running ? ' disabled' : '') + '>⚙ 修改配置</button>'
      + '</div></div>'
      + '<div class="st-meta">'
      + '<div class="st-meta-item"><div class="st-meta-label">执行计划</div><div class="st-meta-main">' + stEsc(task.rule_text || '—') + '</div><div class="st-meta-sub">' + (task.enabled ? '调度正常，按计划自动执行' : '当前已暂停') + '</div></div>'
      + '<div class="st-meta-item"><div class="st-meta-label">下次运行</div><div class="st-meta-main">' + nextMain + '</div><div class="st-meta-sub">' + nextHint + '</div></div>'
      + '<div class="st-meta-item"><div class="st-meta-label">最近一次</div>' + stLastHtml(task) + '</div>'
      + '</div>'
      + errorNote
      + '<details class="st-history" data-st-history="' + stEsc(task.key) + '"' + (open ? ' open' : '') + '>'
      + '<summary><span class="st-summary-main"><span class="st-chev">▸</span>运行记录 <span class="st-count">' + task.run_count + '</span><span class="st-last">' + stEsc(lastSummary) + '</span></span><span class="st-hint">点击展开 / 收起</span></summary>'
      + '<div class="st-history-panel">' + stRunsHtml(task, showAll) + '</div>'
      + '</details>'
      + '</article>';
  }
  function stRender(data, force) {
    if (!data || !Array.isArray(data.tasks)) return;
    scheduledData = data;
    var signature = JSON.stringify(data);
    if (!force && scheduledLastSignature === signature) return;
    scheduledLastSignature = signature;
    $('stSummary').innerHTML = stSummaryHtml(data);
    $('stTaskList').innerHTML = data.tasks.map(function (task) { return stCardHtml(task, data); }).join('');
    Array.from($('stTaskList').querySelectorAll('details[data-st-history]')).forEach(function (details) {
      details.addEventListener('toggle', function () {
        var key = details.dataset.stHistory;
        if (details.open) scheduledOpenHistory.add(key); else scheduledOpenHistory.delete(key);
      });
    });
    cutoffIndicator(null);
  }
  function stRenderError(message) {
    $('stSummary').innerHTML = '';
    $('stTaskList').innerHTML = '<div class="st-empty">定时任务读取失败：' + stEsc(message) + '<br><button class="st-btn secondary" type="button" id="stRetryLoad" style="margin-top:9px">重新读取</button></div>';
    var retry = $('stRetryLoad');
    if (retry) retry.onclick = function () { scheduledLoad(true); };
  }
  async function scheduledLoad(force) {
    if (scheduledLoading) return;
    if (force) { scheduledLastSignature = null; scheduledLastProblem = null; }
    scheduledLoading = true;
    try {
      var data = await scheduledFetch('/api/scheduled-tasks');
      scheduledLastProblem = null;
      stRender(data, !!force);
    } catch (e) {
      var firstProblem = scheduledLastProblem !== e.message;
      scheduledLastProblem = e.message;
      if (!$('schedulePanel').hidden) {
        if (firstProblem) stShowNotice('定时任务读取失败：' + e.message, false);
        if (!scheduledData) stRenderError(e.message);
      }
      if (!scheduledData) cutoffIndicator(null);
    } finally {
      scheduledLoading = false;
    }
  }
  function stTaskByKey(key) {
    return scheduledData && scheduledData.tasks ? scheduledData.tasks.filter(function (task) { return task.key === key; })[0] : null;
  }
  function stRunById(task, runId) {
    if (!task || !task.runs) return null;
    return task.runs.filter(function (run) { return run.id === runId; })[0] || null;
  }
  function stTimeText(iso, tz) {
    if (!iso) return '—';
    try {
      return new Intl.DateTimeFormat('zh-CN', { timeZone: tz || 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date(iso));
    } catch (e) {
      return String(iso);
    }
  }
  function stModeFields() {
    var body = $('stConfigBody');
    if (!body) return;
    var active = body.querySelector('#stCfgModes button.active');
    var mode = active ? active.dataset.mode : 'daily';
    var key = scheduledEditingKey;
    function show(id, on) { var el = $(id); if (el) el.hidden = !on; }
    show('stCfgWeekdayField', key === 'inventory' && mode === 'weekly');
    show('stCfgDayField', key === 'inventory' && mode === 'monthly');
    show('stCfgIntervalField', key === 'inventory' && mode === 'interval');
    show('stCfgTimeField', mode !== 'interval');
    var catchup = $('stCfgCatchupField');
    if (catchup) {
      var misfire = $('stCfgMisfire');
      catchup.hidden = !misfire || misfire.value !== 'run_once';
    }
    stAdvSummary();
  }
  function stAdvSummary() {
    var body = $('stConfigBody');
    if (!body) return;
    var key = scheduledEditingKey;
    var label = $('stCfgAdvSummary');
    if (!label) return;
    if (key === 'cutoff') {
      var max = $('stCfgMaxAttempts');
      label.textContent = '错过跳过 · 重叠等待 · 最多尝试 ' + (max ? max.value : '2') + ' 次';
      return;
    }
    var misfire = $('stCfgMisfire'), overlap = $('stCfgOverlap'), attempts = $('stCfgMaxAttempts'), timeout = $('stCfgTimeout');
    var parts = [];
    if (misfire) parts.push(misfire.value === 'run_once' ? '错过 ' + ((($('stCfgCatchup') || {}).value) || '360') + ' 分钟内补跑' : '错过跳过');
    if (overlap) parts.push(overlap.value === 'queue' ? '重叠排队' : '重叠跳过');
    if (attempts) parts.push('最多尝试 ' + attempts.value + ' 次');
    if (timeout) parts.push('超时 ' + timeout.value + ' 分钟');
    label.textContent = parts.join(' · ');
  }
  function stConfigHtml(task) {
    var schedule = task.schedule || {};
    var advanced = task.advanced || {};
    var params = task.params || {};
    var isCutoff = task.key === 'cutoff';
    var mode = isCutoff ? 'daily' : (schedule.mode || 'daily');
    var modeButtons = ST_MODES.map(function (pair) {
      var disabled = isCutoff && pair[0] !== 'daily';
      return '<button type="button" data-mode="' + pair[0] + '" class="' + (pair[0] === mode ? 'active' : '') + '"' + (disabled ? ' disabled title="定时截单当前只支持每天执行"' : '') + '>' + pair[1] + '</button>';
    }).join('');
    var weekdayOpts = ST_WEEKDAYS.map(function (pair) { return '<option value="' + pair[0] + '"' + (Number(schedule.weekday || 1) === pair[0] ? ' selected' : '') + '>' + pair[1] + '</option>'; }).join('');
    var unitOpts = ST_INTERVAL_UNITS.map(function (pair) { return '<option value="' + pair[0] + '"' + ((schedule.interval_unit || 'hour') === pair[0] ? ' selected' : '') + '>' + pair[1] + '</option>'; }).join('');
    var html = '<div class="st-section-label">运行计划</div>'
      + '<div class="st-section-desc">选择这个任务何时触发；时区按 IANA 规则处理夏令时。' + (isCutoff ? '定时截单当前只支持每天执行。' : '') + '</div>'
      + '<div class="st-seg" id="stCfgModes">' + modeButtons + '</div>'
      + '<div class="st-grid">'
      + '<div class="st-field" id="stCfgTimeField"><label id="stCfgTimeLabel">' + (isCutoff ? '截单时间' : '运行时间') + '</label><input class="st-input" id="stCfgTime" type="text" inputmode="numeric" maxlength="5" placeholder="HH:MM" value="' + stEsc(schedule.time || (isCutoff ? '07:00' : '08:00')) + '"></div>'
      + '<div class="st-field" id="stCfgWeekdayField"' + (isCutoff || mode !== 'weekly' ? ' hidden' : '') + '><label>星期</label><select class="st-select" id="stCfgWeekday">' + weekdayOpts + '</select></div>'
      + '<div class="st-field" id="stCfgDayField"' + (isCutoff || mode !== 'monthly' ? ' hidden' : '') + '><label>每月日期</label><div class="st-affix"><input class="st-input" id="stCfgDay" type="number" min="1" max="31" value="' + Number(schedule.day || 1) + '"><span class="unit">日</span></div><span class="hint">当月没有该日期时顺延到下个月</span></div>'
      + '<div class="st-field" id="stCfgIntervalField"' + (isCutoff || mode !== 'interval' ? ' hidden' : '') + '><label>间隔</label><div class="st-affix"><input class="st-input" id="stCfgIntervalValue" type="number" min="1" max="999" value="' + Number(schedule.interval_value || 1) + '"><select class="st-select" id="stCfgIntervalUnit" style="border-radius:0 8px 8px 0;border-left:0;width:84px">' + unitOpts + '</select></div><span class="hint">保存后从当前时间重新起算间隔</span></div>'
      + '<div class="st-field"><label>时区</label><input class="st-input" id="stCfgTimezone" list="stZones" value="' + stEsc(schedule.timezone || 'America/New_York') + '"><span class="hint">' + (isCutoff ? '须与 WMS 页面时区一致' : '按任务单独设置') + '</span></div>'
      + '</div>';
    if (isCutoff) {
      html += '<details class="st-adv" id="stCfgAdvanced" open><summary><span>高级调度 <span class="sum" id="stCfgAdvSummary"></span></span><span class="st-chev">▸</span></summary><div class="st-adv-body">'
        + '<div class="st-grid">'
        + '<div class="st-field"><label>错过后</label><select class="st-select" disabled><option>跳过（不补跑已错过截单）</option></select><span class="hint">服务停止或休眠错过截单时间时不自动补跑</span></div>'
        + '<div class="st-field"><label>上一次未结束时</label><select class="st-select" disabled><option>等待当前 WMS 任务结束（不并发）</option></select><span class="hint">同一时刻只运行一个 WMS 任务</span></div>'
        + '<div class="st-field"><label>最多尝试次数</label><div class="st-affix"><input class="st-input" id="stCfgMaxAttempts" type="number" min="1" max="10" value="' + Number(advanced.max_attempts || 2) + '"><span class="unit">次（含首次）</span></div><span class="hint">失败阶段 5 分钟后自动重试；身份未确认时不会自动重试</span></div>'
        + '<div class="st-field"><label>自动重试范围</label><div class="st-input" style="display:flex;align-items:center;color:var(--dim);font-size:10.5px">仅失败阶段，复用已保存检查点</div></div>'
        + '</div><div class="st-note">若导出已提交但任务身份未确认，仍按现有保护停止自动重试，避免重复提交。</div></div></details>'
        + '<div class="st-section-label" style="margin-top:13px">任务参数 <small>仅影响定时截单</small></div>'
        + '<div class="st-grid">'
        + '<div class="st-field"><label>提前导出</label><div class="st-affix"><input class="st-input" id="stCfgAdvance" type="number" min="1" max="720" value="' + Number(params.advance_minutes || 30) + '"><span class="unit">分钟</span></div><span class="hint">在截单时刻之前开始预导出，范围 1–720 分钟</span></div>'
        + '<div class="st-field"><label>预导出范围</label><div class="st-affix"><input class="st-input" value="7" disabled><span class="unit">天（固定）</span></div><span class="hint">合并截单时刻往前 7 天的待处理订单</span></div>'
        + '</div>'
        + '<div class="st-note"><b>执行流程：</b>预导出 → 等待截单 → 增量导出 → 合并校验。每次运行只生成一个合并文件，可在运行记录中加载分析。</div>';
    } else {
      var secret = params.secret_configured;
      html += '<details class="st-adv" id="stCfgAdvanced"><summary><span>高级调度 <span class="sum" id="stCfgAdvSummary"></span></span><span class="st-chev">▸</span></summary><div class="st-adv-body"><div class="st-grid">'
        + '<div class="st-field"><label>错过后</label><select class="st-select" id="stCfgMisfire"><option value="run_once"' + (advanced.misfire === 'run_once' ? ' selected' : '') + '>补跑一次</option><option value="skip"' + (advanced.misfire === 'skip' ? ' selected' : '') + '>跳过</option></select></div>'
        + '<div class="st-field" id="stCfgCatchupField"><label>补跑窗口</label><div class="st-affix"><input class="st-input" id="stCfgCatchup" type="number" min="1" max="4320" value="' + Number(advanced.catchup_minutes || 360) + '"><span class="unit">分钟</span></div><span class="hint">超过窗口不再补跑；默认 6 小时</span></div>'
        + '<div class="st-field"><label>上一次未结束时</label><select class="st-select" id="stCfgOverlap"><option value="skip"' + (advanced.overlap === 'skip' ? ' selected' : '') + '>跳过本轮</option><option value="queue"' + (advanced.overlap === 'queue' ? ' selected' : '') + '>排队等待</option></select></div>'
        + '<div class="st-field"><label>最多尝试次数</label><div class="st-affix"><input class="st-input" id="stCfgMaxAttempts" type="number" min="1" max="10" value="' + Number(advanced.max_attempts || 2) + '"><span class="unit">次（含首次）</span></div><span class="hint">失败后约 10 / 30 分钟自动重试</span></div>'
        + '<div class="st-field"><label>单次超时</label><div class="st-affix"><input class="st-input" id="stCfgTimeout" type="number" min="1" max="720" value="' + Number(advanced.timeout_minutes || 30) + '"><span class="unit">分钟</span></div><span class="hint">超时后取消并进入失败重试流程</span></div>'
        + '</div></div></details>'
        + '<div class="st-section-label" style="margin-top:13px">任务参数 <small>仅影响内库库存文件更新</small></div>'
        + '<div class="st-grid">'
        + '<div class="st-field full"><label>WMS 库存页地址</label><input class="st-input" id="stCfgWmsUrl" value="' + stEsc(params.wms_url || 'https://wms.xlwms.com/stock/sku') + '"></div>'
        + '<div class="st-field full"><label>内库上传地址</label><input class="st-input" id="stCfgInventoryUrl" value="' + stEsc(params.inventory_url || '') + '"></div>'
        + '<div class="st-field full"><label>上传密钥</label><div class="st-secret"><div class="st-secret-state"><span class="st-chip ' + (secret ? 'ok' : 'warn') + '">' + (secret ? '已配置' : '未配置') + '</span><span>' + (secret ? '保存在本机 secrets 文件 / 环境变量，不展示明文、不写入日志' : '请配置密钥后保存；保存时会写入本机 secrets 文件（权限 600）') + '</span></div><button class="st-btn secondary" type="button" id="stCfgTokenToggle">' + (secret ? '更新密钥' : '配置密钥') + '</button></div>'
        + '<div id="stCfgTokenWrap" hidden style="margin-top:6px"><input class="st-input" id="stCfgToken" type="password" autocomplete="new-password" placeholder="输入密钥；留空则不修改"><span class="hint">只在保存时写入 secrets 文件，不会回显，也不会写入运行日志</span></div></div>'
        + '</div>'
        + '<div class="st-note"><b>执行流程：</b></div><div class="st-flow"><span>① WMS 按库位查询</span><i>→</i><span>② 按筛选范围导出</span><i>→</i><span>③ 等待并下载</span><i>→</i><span>④ 校验 SKU / 库位</span><i>→</i><span>⑤ 上传内库</span><i>→</i><span>⑥ 删除临时文件</span></div>'
        + '<div class="st-note warn"><b>上传保护：</b>先读取内库当前版本；版本冲突重新读取后重试，内库繁忙 30 秒后重试；响应丢失先核对版本，避免重复上传。上传成功后本地不保留库存文件。</div>';
    }
    return html;
  }
  function stBindConfigEvents(task) {
    var body = $('stConfigBody');
    if (!body) return;
    Array.from(body.querySelectorAll('#stCfgModes button')).forEach(function (button) {
      button.addEventListener('click', function () {
        if (button.disabled) return;
        Array.from(body.querySelectorAll('#stCfgModes button')).forEach(function (other) { other.classList.toggle('active', other === button); });
        stModeFields();
        stPreviewConfig();
      });
    });
    ['stCfgTime', 'stCfgTimezone', 'stCfgWeekday', 'stCfgDay', 'stCfgIntervalValue', 'stCfgIntervalUnit', 'stCfgMisfire', 'stCfgCatchup', 'stCfgOverlap', 'stCfgMaxAttempts', 'stCfgTimeout', 'stCfgAdvance'].forEach(function (id) {
      var el = $(id);
      if (el) {
        el.addEventListener('input', function () { if (id !== 'stCfgMaxAttempts' && id !== 'stCfgTimeout' && id !== 'stCfgCatchup') stPreviewConfig(); });
        el.addEventListener('change', function () { stModeFields(); stPreviewConfig(); });
      }
    });
    var tokenToggle = $('stCfgTokenToggle');
    if (tokenToggle) {
      tokenToggle.addEventListener('click', function () {
        var wrap = $('stCfgTokenWrap');
        if (!wrap) return;
        wrap.hidden = !wrap.hidden;
        if (!wrap.hidden) { var input = $('stCfgToken'); if (input) input.focus(); }
      });
    }
    var adv = $('stCfgAdvanced');
    if (adv) adv.addEventListener('toggle', stAdvSummary);
    stModeFields();
  }
  function stConfigPayload() {
    var body = $('stConfigBody');
    var key = scheduledEditingKey;
    var task = stTaskByKey(key);
    var active = body.querySelector('#stCfgModes button.active');
    var mode = active ? active.dataset.mode : 'daily';
    var schedule = {
      mode: mode,
      time: ($('stCfgTime') && $('stCfgTime').value) || (key === 'cutoff' ? '07:00' : '08:00'),
      timezone: (($('stCfgTimezone') || {}).value || '').trim(),
    };
    if (key === 'inventory') {
      schedule.weekday = Number((($('stCfgWeekday') || {}).value) || 1);
      schedule.day = Number((($('stCfgDay') || {}).value) || 1);
      schedule.interval_value = Number((($('stCfgIntervalValue') || {}).value) || 1);
      schedule.interval_unit = (($('stCfgIntervalUnit') || {}).value) || 'hour';
    }
    var advanced = key === 'cutoff'
      ? { misfire: 'skip', overlap: 'wait', max_attempts: Number((($('stCfgMaxAttempts') || {}).value) || 2) }
      : {
        misfire: (($('stCfgMisfire') || {}).value) || 'run_once',
        catchup_minutes: Number((($('stCfgCatchup') || {}).value) || 360),
        overlap: (($('stCfgOverlap') || {}).value) || 'skip',
        max_attempts: Number((($('stCfgMaxAttempts') || {}).value) || 2),
        timeout_minutes: Number((($('stCfgTimeout') || {}).value) || 30),
      };
    var params = key === 'cutoff'
      ? { advance_minutes: Number((($('stCfgAdvance') || {}).value) || 30), lookback_days: 7 }
      : { wms_url: (($('stCfgWmsUrl') || {}).value || '').trim(), inventory_url: (($('stCfgInventoryUrl') || {}).value || '').trim() };
    return { schedule: schedule, advanced: advanced, params: params };
  }
  function stValidateConfig(payload) {
    if (!payload.schedule.time || !/^([01]\d|2[0-3]):[0-5]\d$/.test(payload.schedule.time)) return '请填写有效的运行时间（HH:MM，24 小时制）。';
    if (!payload.schedule.timezone) return '请填写时区（IANA）。';
    if (scheduledEditingKey === 'cutoff') {
      if (payload.schedule.mode !== 'daily') return '定时截单当前只支持每天执行。';
      if (!(payload.params.advance_minutes >= 1 && payload.params.advance_minutes <= 720)) return '提前导出应在 1–720 分钟之间。';
      if (!(payload.advanced.max_attempts >= 1 && payload.advanced.max_attempts <= 10)) return '最多尝试次数应在 1–10 次之间。';
      return '';
    }
    if (payload.schedule.mode === 'weekly' && !(payload.schedule.weekday >= 1 && payload.schedule.weekday <= 7)) return '请选择星期。';
    if (payload.schedule.mode === 'monthly' && !(payload.schedule.day >= 1 && payload.schedule.day <= 31)) return '每月日期应在 1–31 之间。';
    if (payload.schedule.mode === 'interval' && !(payload.schedule.interval_value >= 1 && payload.schedule.interval_value <= 999)) return '间隔值应在 1–999 之间。';
    if (!(payload.advanced.max_attempts >= 1 && payload.advanced.max_attempts <= 10)) return '最多尝试次数应在 1–10 次之间。';
    if (!(payload.advanced.timeout_minutes >= 1 && payload.advanced.timeout_minutes <= 720)) return '单次超时应在 1–720 分钟之间。';
    if (!/^https?:\/\//.test(payload.params.wms_url || '')) return 'WMS 库存页地址必须以 http:// 或 https:// 开头。';
    if (!/^https?:\/\//.test(payload.params.inventory_url || '')) return '内库上传地址必须以 http:// 或 https:// 开头。';
    return '';
  }
  function stPreviewText(preview) {
    var el = $('stConfigPreview');
    if (!el) return;
    el.innerHTML = '<span class="st-dot cyan"></span>下一次运行预计 <b>' + stEsc(preview.next_run_text || '—') + '</b>' + (preview.next_run_hint ? '（' + stEsc(preview.next_run_hint) + '）' : '');
  }
  function stPreviewConfig() {
    if (!scheduledEditingKey) return;
    clearTimeout(scheduledPreviewTimer);
    scheduledPreviewTimer = setTimeout(async function () {
      var payload = stConfigPayload();
      var problem = stValidateConfig(payload);
      var el = $('stConfigPreview');
      if (problem) {
        if (el) el.innerHTML = '<span class="st-dot amber"></span>请检查配置：' + stEsc(problem);
        return;
      }
      var seq = ++scheduledPreviewSeq;
      if (el) el.innerHTML = '<span class="st-dot"></span>正在计算下一次运行…';
      try {
        var preview = await scheduledFetch('/api/scheduled-tasks/' + encodeURIComponent(scheduledEditingKey) + '/preview', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
        if (seq !== scheduledPreviewSeq) return;
        stPreviewText(preview);
      } catch (e) {
        if (seq !== scheduledPreviewSeq) return;
        if (el) el.innerHTML = '<span class="st-dot amber"></span>保存后按新计划计算：' + stEsc(e.message);
      }
    }, 220);
  }
  function stOpenConfig(key) {
    var task = stTaskByKey(key);
    if (!task) return;
    scheduledEditingKey = key;
    scheduledPreviewSeq++;
    var title = $('stConfigTitle'), sub = $('stConfigSub'), body = $('stConfigBody'), modal = $('stConfigModal');
    title.innerHTML = '修改配置 · ' + stEsc(task.name);
    sub.textContent = task.key === 'cutoff'
      ? '定时截单只保留每天执行；预导出范围固定 7 天。保存后从下一次调度开始生效。'
      : '配置保存后从下一次调度开始生效；当前运行不受影响。';
    body.innerHTML = stConfigHtml(task);
    $('stConfigSave').disabled = false;
    var preview = $('stConfigPreview');
    if (preview) preview.innerHTML = '<span class="st-dot"></span>正在计算下一次运行…';
    modal.hidden = false;
    stBindConfigEvents(task);
    stPreviewConfig();
    var first = body.querySelector('input:not([disabled]),select:not([disabled]),button:not([disabled])');
    if (first && first.focus) first.focus();
  }
  function stCloseConfig() {
    $('stConfigModal').hidden = true;
    scheduledEditingKey = null;
    clearTimeout(scheduledPreviewTimer);
    scheduledPreviewSeq++;
  }
  async function stSaveConfig() {
    if (!scheduledEditingKey) return;
    var key = scheduledEditingKey;
    var payload = stConfigPayload();
    var problem = stValidateConfig(payload);
    if (problem) { stShowNotice(problem, false); $('stConfigPreview').innerHTML = '<span class="st-dot amber"></span>请检查配置：' + stEsc(problem); return; }
    var save = $('stConfigSave');
    save.disabled = true;
    try {
      var data = await scheduledFetch('/api/scheduled-tasks/' + encodeURIComponent(key) + '/config', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
      var tokenInput = $('stCfgToken');
      var tokenValue = tokenInput && !$('stCfgTokenWrap').hidden ? tokenInput.value.trim() : '';
      if (key === 'inventory' && tokenValue) {
        await scheduledFetch('/api/scheduled-tasks/inventory/token', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token: tokenValue }) });
        data = await scheduledFetch('/api/scheduled-tasks');
      }
      stCloseConfig();
      stRender(data, true);
      stShowNotice((key === 'cutoff' ? '定时截单' : '内库库存文件更新') + '配置已保存，将按新的计划执行。', true);
      if (key === 'cutoff') await cutoffRefresh();
    } catch (e) {
      stShowNotice('保存失败：' + e.message, false);
    } finally {
      if (save) save.disabled = false;
    }
  }
  function stOpenConfirm(key) {
    var task = stTaskByKey(key);
    if (!task) return;
    scheduledConfirmKey = key;
    var isCutoff = key === 'cutoff';
    $('stConfirmTitle').innerHTML = '立即执行 · ' + stEsc(task.name);
    $('stConfirmSub').textContent = '手动触发不计入定时计划，不会改动下次运行时间。';
    var body = isCutoff
      ? '<p class="st-confirm-lead">将立即执行一次完整的截单流程：</p><ul class="st-confirm-list"><li>按当前配置立即完成预导出 → 等待截单 → 增量导出 → 合并校验（不等待下一次计划时间）。</li><li>筛选范围仍为截单时刻往前 7 天；提前导出只影响定时计划的开始时间。</li><li>运行成功后，文件可在运行记录中“加载分析”或下载。</li></ul><div class="st-note warn" style="margin-top:12px">执行期间其他 WMS 任务会等待；若已有截单任务在运行，本次立即执行会被拒绝。</div>'
      : '<p class="st-confirm-lead">将立即执行一次完整的库存更新流程：</p><ul class="st-confirm-list"><li>从 WMS 导出「按库位查询」库存，按当前配置校验 Excel。</li><li>上传到内库并校验版本回执，成功后删除本地临时文件。</li><li>这次执行会覆盖内库当前库存版本，请确认当前不是业务高峰。</li></ul><div class="st-note warn" style="margin-top:12px">执行期间其他 WMS 任务会等待；WMS 登录失效时会进入待处理，重新登录后可恢复。</div>';
    $('stConfirmBody').innerHTML = body;
    $('stConfirmHint').textContent = isCutoff ? '计划时间与下次运行保持不变。' : '上传成功后不保留本地库存文件。';
    $('stConfirmOk').disabled = false;
    $('stConfirmModal').hidden = false;
  }
  function stCloseConfirm() {
    $('stConfirmModal').hidden = true;
    scheduledConfirmKey = null;
  }
  async function stConfirmRun() {
    var key = scheduledConfirmKey;
    if (!key) return;
    var ok = $('stConfirmOk');
    ok.disabled = true;
    try {
      var data = await scheduledFetch('/api/scheduled-tasks/' + encodeURIComponent(key) + '/run-now', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
      stCloseConfirm();
      stRender(data, true);
      stShowNotice('已开始立即执行，运行记录会自动更新。', true);
      if (key === 'cutoff') await cutoffRefresh();
    } catch (e) {
      stCloseConfirm();
      stShowNotice('无法立即执行：' + e.message, false);
    } finally {
      ok.disabled = false;
    }
  }
  async function stToggle(key, enabled) {
    try {
      var data = await scheduledFetch('/api/scheduled-tasks/' + encodeURIComponent(key) + '/enabled', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ enabled: enabled }) });
      stRender(data, true);
      stShowNotice(enabled ? '任务已启用，已计算下一次运行。' : '任务已暂停，后续计划停止；当前运行不受影响。', true);
      if (key === 'cutoff') await cutoffRefresh();
    } catch (e) {
      stShowNotice('操作失败：' + e.message, false);
      await scheduledLoad(true);
    }
  }
  async function stRetryRun(key, runId, resume) {
    try {
      var path = '/api/scheduled-tasks/' + encodeURIComponent(key) + '/runs/' + encodeURIComponent(runId) + (resume ? '/resume' : '/retry');
      var data = await scheduledFetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
      stRender(data, true);
      stShowNotice(resume ? '已恢复运行。' : '已提交重试。', true);
      if (key === 'cutoff') await cutoffRefresh();
    } catch (e) {
      stShowNotice('重试失败：' + e.message, false);
      await scheduledLoad(true);
    }
  }
  function stOpenDetail(key, runId) {
    var task = stTaskByKey(key);
    var run = stRunById(task, runId);
    if (!task || !run) return;
    var tz = (task.schedule && task.schedule.timezone) || 'America/New_York';
    $('stDetailTitle').innerHTML = '运行详情 · ' + stEsc(task.name);
    $('stDetailSub').textContent = '计划时间 ' + (run.occurrence_text || '—') + ' · ' + (ST_TRIGGER_LABELS[run.trigger] || '定时') + '触发';
    var kv = '<div class="st-detail-kv">'
      + '<div>状态<b>' + stEsc(run.status_label || run.display_status) + '</b></div>'
      + '<div>尝试次数<b>' + (run.attempt || 1) + ' / ' + (run.max_attempts || 1) + '</b></div>'
      + '<div>耗时<b>' + stEsc(stDuration(run.duration_ms)) + '</b></div>'
      + '<div>触发方式<b>' + stEsc(ST_TRIGGER_LABELS[run.trigger] || run.trigger || '定时') + '</b></div>'
      + '</div>';
    if (run.error) kv += '<div class="st-note warn"><b>错误：</b>' + stEsc(run.error) + '</div>';
    if (task.key === 'cutoff' && run.filename) kv += '<div class="st-note"><b>文件：</b>' + stEsc(run.filename) + '</div>';
    if (task.key === 'inventory' && run.result) {
      var r = run.result;
      var items = [];
      ['warehouse', 'revision', 'rows', 'sku_count', 'location_count', 'total_stock', 'imported_at'].forEach(function (field) {
        if (r[field] !== undefined && r[field] !== null && r[field] !== '') items.push([{ warehouse: '仓库', revision: '版本', rows: '行数', sku_count: 'SKU 数', location_count: '库位数', total_stock: '总库存', imported_at: '导入时间' }[field], r[field]]);
      });
      if (items.length) kv += '<div class="st-detail-kv">' + items.map(function (pair) { return '<div>' + stEsc(pair[0]) + '<b>' + stEsc(pair[1]) + '</b></div>'; }).join('') + '</div>';
    }
    var events = run.events || [];
    var evHtml = events.length ? events.map(function (event) {
      return '<div class="st-detail-event"><time>' + stEsc(stTimeText(event.at, tz)) + '</time><span>' + stEsc(event.message || '') + '</span></div>';
    }).join('') : '<div class="st-detail-event"><span>暂无事件记录。</span></div>';
    $('stDetailBody').innerHTML = kv + '<div class="st-section-label" style="margin-top:13px">事件时间线</div><div class="st-detail-events">' + evHtml + '</div>';
    $('stDetailHint').textContent = run.summary || '';
    $('stDetailModal').hidden = false;
  }
  function stCloseDetail() { $('stDetailModal').hidden = true; }
  function scheduledInit() {
    $('stRefresh').onclick = function () { scheduledLoad(true); };
    $('stConfigClose').onclick = stCloseConfig;
    $('stConfigCancel').onclick = stCloseConfig;
    $('stConfigSave').onclick = stSaveConfig;
    $('stConfirmClose').onclick = stCloseConfirm;
    $('stConfirmCancel').onclick = stCloseConfirm;
    $('stConfirmOk').onclick = stConfirmRun;
    $('stDetailClose').onclick = stCloseDetail;
    $('stDetailCloseBtn').onclick = stCloseDetail;
    Array.from([$('stConfigModal'), $('stConfirmModal'), $('stDetailModal')]).filter(Boolean).forEach(function (modal) {
      if (typeof modal.addEventListener !== 'function') return;
      modal.addEventListener('click', function (event) {
        if (event.target !== modal) return;
        if (modal.id === 'stConfigModal') stCloseConfig();
        else if (modal.id === 'stConfirmModal') stCloseConfirm();
        else stCloseDetail();
      });
    });
    if (document && typeof document.addEventListener === 'function') document.addEventListener('keydown', function (event) {
      if (event.key !== 'Escape') return;
      if (!$('stDetailModal').hidden) stCloseDetail();
      else if (!$('stConfirmModal').hidden) stCloseConfirm();
      else if (!$('stConfigModal').hidden) stCloseConfig();
    });
    var stTaskList = $('stTaskList');
    if (stTaskList && typeof stTaskList.addEventListener === 'function') stTaskList.addEventListener('click', function (event) {
      var target = event.target.closest('button,a');
      if (!target) return;
      if (target.dataset.stLoad) {
        var task = stTaskByKey('cutoff');
        var run = stRunById(task, target.dataset.stLoad);
        if (run) cutoffLoad(run);
        return;
      }
      if (target.dataset.stDetail) {
        var card = target.closest('[data-st-key]');
        if (card) stOpenDetail(card.dataset.stKey, target.dataset.stDetail);
        return;
      }
      if (target.dataset.stRetry) {
        var card2 = target.closest('[data-st-key]');
        if (card2) stRetryRun(card2.dataset.stKey, target.dataset.stRetry, false);
        return;
      }
      if (target.dataset.stResume) {
        var card3 = target.closest('[data-st-key]');
        if (card3) stRetryRun(card3.dataset.stKey, target.dataset.stResume, true);
        return;
      }
      if (target.dataset.stAll) {
        var key = target.dataset.stAll;
        if (scheduledShowAll.has(key)) scheduledShowAll.delete(key); else scheduledShowAll.add(key);
        if (scheduledData) stRender(scheduledData, true);
        return;
      }
      if (target.dataset.stRun) {
        stOpenConfirm(target.dataset.stRun);
        return;
      }
      if (target.dataset.stConfig) {
        stOpenConfig(target.dataset.stConfig);
        return;
      }
    });
    if (stTaskList && typeof stTaskList.addEventListener === 'function') stTaskList.addEventListener('change', function (event) {
      var input = event.target.closest('[data-st-toggle]');
      if (!input) return;
      stToggle(input.dataset.stToggle, input.checked);
    });
    if (typeof location !== 'undefined' && location.protocol !== 'file:') {
      scheduledLoad(false);
      setInterval(function () { if (wms.available && !scheduledLoading) scheduledLoad(false); }, 5000);
    }
  }
  scheduledInit();


  /* ---------- 面单打印 ---------- */
  var labelPrintData = null, labelPrintName = '', labelPrintLoading = false;
  var labelPrintPrepared = new Map(), labelPrintPreparing = new Set(), labelPrintQueued = new Set(), labelPrintPrinted = new Set(), labelPrintFailed = new Set(), labelPrintJob = null;
  var labelPrintDebounceTimer = null, labelPrintQueueStartedAt = 0, labelPrintMemoryTimer = null;
  var labelPrintSelectedKinds=new Set();
  var LABEL_PRINT_KINDS_KEY='label-print-kinds';
  var labelPrintPrinters=[], labelPrintSelectedPrinters=new Set(), labelPrintBusyPrinters=new Map(), labelPrintActiveJobs=new Map(), labelPrintPolling=new Set(), labelPrintPickerWave='', labelPrintPendingPrintWave='', labelPrintPrinterLoading=false;
  var labelPrintPickerSimple=false, labelPrintPendingPrintSimple=false, labelPrintHold=null, labelPrintSuppressClick=false;
  var labelPrintPrinterDiagnostics=null;
  var LABEL_KINDS = [['hot','爆品'],['paper','单件'],['multi','多件'],['mix','混件']];
  var LABEL_PRINT_PDF_ID='__pdf__';
  function labelPrintResetRuntime(){
    labelPrintPrepared.clear(); labelPrintPreparing.clear(); labelPrintQueued.clear();
    labelPrintPrinted.clear(); labelPrintFailed.clear();
    labelPrintPendingPrintWave=''; labelPrintPendingPrintSimple=false; labelPrintQueueStartedAt=0;
    labelPrintCancelHold(); labelPrintSuppressClick=false;
    if(labelPrintDebounceTimer){clearTimeout(labelPrintDebounceTimer);labelPrintDebounceTimer=null;}
    labelPrintClosePicker();
  }
  function labelPrintShowMask(title, text) {
    var mask=$('labelPrintMask');
    if(!mask) return;
    mask.hidden=false;
    if($('labelPrintMatrix')) $('labelPrintMatrix').hidden=true;
    if($('labelPrintPromptTitle')) $('labelPrintPromptTitle').textContent=title || '需要导入波次规划文件';
    if($('labelPrintPromptText')) $('labelPrintPromptText').textContent=text || '请选择已经建立完波次的波次规划 Excel，再查看各渠道、分类的波次。';
  }
  function labelPrintSetLoading(loading) {
    labelPrintLoading=!!loading;
    ['labelPrintImport','labelPrintMaskImport'].forEach(function(id){
      var b=$(id); if(b) b.disabled=!!loading;
    });
  }
  function labelPrintShow() {
    if(!$('labelPrintPanel')) return;
    $('labelPrintPanel').hidden=false; $('out').hidden=true;
    $('schedulePanel').hidden=true; $('logDetailsPanel').hidden=true;
    $('btnSchedule').setAttribute('aria-expanded','false');
    $('btnLogDetails').setAttribute('aria-expanded','false');
    $('btnFileCleanup').setAttribute('aria-expanded','false');
    $('cleanupPanel').hidden=true;
    $('btnLabelPrint').setAttribute('aria-expanded','true');
    if(labelPrintData) labelPrintRenderTable();
    else if(!labelPrintLoading) labelPrintShowMask();
    labelPrintStartMemoryPoll();
    labelPrintLoadPrinters();
    labelPrintLoadActiveJobs();
  }
  function labelPrintHide() {
    if(!$('labelPrintPanel')) return;
    $('labelPrintPanel').hidden=true; $('out').hidden=false;
    $('btnLabelPrint').setAttribute('aria-expanded','false');
    labelPrintPendingPrintWave=''; labelPrintPendingPrintSimple=false; labelPrintClosePicker();
    labelPrintCancelHold(); labelPrintSuppressClick=false;
    if(labelPrintMemoryTimer){clearInterval(labelPrintMemoryTimer);labelPrintMemoryTimer=null;}
  }
  function labelPrintMetric(row, index) {
    if(index<0) return null;
    var value=String(row[index]==null?'':row[index]).replace(/,/g,'').trim();
    if(!value) return null;
    var number=Number(value);
    return Number.isFinite(number)?number:null;
  }
  function labelPrintWaveTag(entry, kind, channel) {
    var wave=String(entry&&entry.wave_no||entry);
    var orders=entry&&entry.orders!=null?entry.orders:'—';
    var skus=entry&&entry.skus!=null?entry.skus:'—';
    var picks=entry&&entry.picks!=null?entry.picks:'—';
    var metricText='ORDERS '+orders+' · SKUs '+skus+' · PICKS '+picks;
    var printed=labelPrintPrinted.has(wave);
    var evicted=printed&&!labelPrintPrepared.has(wave);
    var failed=labelPrintFailed.has(wave)&&!labelPrintPrepared.has(wave);
    var off=!labelPrintSelectedKinds.has(kind);
    var cls='label-wave'+(labelPrintPrepared.has(wave)?' ready':'')+(labelPrintPreparing.has(wave)?' preparing':'')+(evicted?' printed-evicted':'')+(failed?' failed':'')+(off?' kind-off':'');
    function metric(label,value){return '<span class="label-wave-metric"><span>'+label+'</span><b>'+esc(String(value))+'</b></span>';}
    var mark=printed?'<span class="label-printed-mark">已打印</span>':'';
    var body='<span class="label-wave-top"><span class="label-wave-no" data-orders="'+esc(String(orders))+
      '" data-skus="'+esc(String(skus))+'" data-picks="'+esc(String(picks))+'" aria-label="'+esc(metricText)+'">'+esc(wave)+
      '</span>'+mark+'<button type="button" class="label-wave-print" data-wave="'+esc(wave)+'"'+(off?' disabled':'')+' title="点击打印；长按 3 秒打印无插页版" aria-label="打印面单 '+esc(wave)+'，长按 3 秒无插页版'+
      '"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 8V3h12v5M6 17H3V9h18v8h-3M6 14h12v7H6z" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"/></svg></button></span>'+
      '<span class="label-wave-hrule"></span><span class="label-wave-metrics">'+metric('ORDERS',orders)+
      '<i class="label-wave-vrule"></i>'+metric('SKUs',skus)+'<i class="label-wave-vrule"></i>'+metric('PICKS',picks)+'</span>';
    return '<span class="label-wave-wrap"><span class="'+cls+'" data-wave="'+esc(wave)+'" data-kind="'+esc(kind||'')+'" data-channel="'+esc(channel||'')+'">'+body+'</span></span>';
  }
  function labelPrintParseWorkbook(wb, filename) {
    if(typeof XLSX==='undefined') throw new Error('解析引擎未加载，无法读取波次规划文件');
    var names=wb.SheetNames||[], sheetName=names.indexOf('波次表')>=0?'波次表':null;
    if(!sheetName) throw new Error('文件中没有“波次表”工作表');
    var rows=XLSX.utils.sheet_to_json(wb.Sheets[sheetName], {header:1,defval:'',raw:false});
    if(!rows.length) throw new Error('波次表为空');
    var header=rows[0].map(function(v){return String(v==null?'':v).trim();});
    var channelCol=header.findIndex(function(v){return v.indexOf('渠道')>=0;});
    var waveCol=header.findIndex(function(v){return v==='波次号'||v.indexOf('波次号')>=0;});
    var typeCol=header.findIndex(function(v){return v==='类型'||v==='波次类型'||v.indexOf('类型')>=0;});
    var skuCol=header.findIndex(function(v){return v.indexOf('SKU数量')>=0;});
    var ordersCol=header.findIndex(function(v){return v.indexOf('应拣单数')>=0||v.indexOf('订单数量')>=0;});
    var picksCol=header.findIndex(function(v){return v.indexOf('应拣件数')>=0||v.indexOf('拣货数量')>=0;});
    if(channelCol<0||waveCol<0) throw new Error('波次表缺少渠道或波次号列');
    var byChannel=new Map(), order=[], seen=Object.create(null), waves=0;
    for(var ri=1;ri<rows.length;ri++){
      var row=rows[ri]||[];
      var wave=String(row[waveCol]==null?'':row[waveCol]).trim();
      if(!wave||wave==='---') continue;
      if(!/^[A-Za-z0-9_-]+$/.test(wave)) throw new Error('波次号格式无效：'+wave);
      if(seen[wave]) throw new Error('波次号重复：'+wave);
      var channelRaw=String(row[channelCol]==null?'':row[channelCol]).trim();
      var typeRaw=typeCol>=0?String(row[typeCol]==null?'':row[typeCol]).trim():'';
      if(!channelRaw||channelRaw==='---') continue;
      var kind='', channel=channelRaw;
      for(var ki=0;ki<LABEL_KINDS.length;ki++){
        var suffix=LABEL_KINDS[ki][1];
        if(channelRaw.length>suffix.length && channelRaw.slice(-suffix.length)===suffix){kind=LABEL_KINDS[ki][0];channel=channelRaw.slice(0,-suffix.length).trim();break;}
      }
      if(!kind){
        if(/混件|mix/.test(typeRaw)) kind='mix';
        else if(/多件/.test(typeRaw)) kind='multi';
        else if(/爆品/.test(typeRaw)) kind='hot';
        else if(/单件|paper/.test(typeRaw)) kind='paper';
      }
      if(!kind) throw new Error('无法识别波次 '+wave+' 的渠道分类');
      if(!channel) throw new Error('无法识别波次 '+wave+' 的渠道');
      seen[wave]=true; waves++;
      var entry=byChannel.get(channel);
      if(!entry){entry={channel:channel,waves:{hot:[],paper:[],multi:[],mix:[]}};byChannel.set(channel,entry);order.push(entry);}
      entry.waves[kind].push({wave_no:wave,orders:labelPrintMetric(row,ordersCol),skus:labelPrintMetric(row,skuCol),picks:labelPrintMetric(row,picksCol)});
    }
    if(!waves) throw new Error('波次规划文件中没有已建立波次的记录');
    order.forEach(function(ch,i){ch._i=i;});
    var fixed=(typeof FIXED_CHANNEL_ORDER!=='undefined'?FIXED_CHANNEL_ORDER:['CBT','普通','YanWen','USPS','SwiftX','UPS','Fedex','0024','SpeedX','Gofo','CBS','BFE','UniUni']).slice();
    var present=new Set(order.map(function(ch){return ch.channel;}));
    // 固定渠道顺序中 USPS 是单一位置；面单规划按 H/G 细分导出时，
    // 将 USPS 展开为 H、G，避免它们因无固定序号被排到表尾。
    if(present.has('USPS-H')||present.has('USPS-G')){
      var expanded=[];
      fixed.forEach(function(id){
        if(id==='USPS'){
          if(present.has('USPS-H')) expanded.push('USPS-H');
          if(present.has('USPS-G')) expanded.push('USPS-G');
          if(present.has('USPS')) expanded.push('USPS');
        } else if(!expanded.includes(id)) expanded.push(id);
      });
      fixed=expanded;
    }
    var rank=new Map(fixed.map(function(v,i){return [v,i];}));
    order.sort(function(a,b){
      if(a.channel==='未识别') return 1; if(b.channel==='未识别') return -1;
      var ra=rank.has(a.channel)?rank.get(a.channel):Infinity, rb=rank.has(b.channel)?rank.get(b.channel):Infinity;
      return (ra-rb)||(a._i-b._i);
    });
    order.forEach(function(ch){delete ch._i;});
    return {filename:filename||'波次规划.xlsx',channels:order,waves:waves};
  }
  function labelPrintPersistKinds(){
    try{localStorage.setItem(LABEL_PRINT_KINDS_KEY,JSON.stringify(Array.from(labelPrintSelectedKinds)));}catch(e){}
  }
  function labelPrintRestoreKinds(){
    var raw=null; try{raw=localStorage.getItem(LABEL_PRINT_KINDS_KEY);}catch(e){}
    var values=null;
    if(raw!==null){try{values=JSON.parse(raw);}catch(e){values=null;}}
    if(!Array.isArray(values)) values=LABEL_KINDS.map(function(d){return d[0];});
    labelPrintSelectedKinds=new Set(values.filter(function(k){return LABEL_KINDS.some(function(d){return d[0]===k;});}));
    labelPrintSyncKindToggles();
  }
  function labelPrintSyncKindToggles(){
    document.querySelectorAll('#labelPrintPanel [data-label-kind-toggle]').forEach(function(el){
      var kind=el.getAttribute('data-label-kind-toggle'), on=labelPrintSelectedKinds.has(kind);
      el.classList.toggle('on',on); el.setAttribute('aria-checked',on?'true':'false');
      var th=el.closest('th'); if(th) th.classList.toggle('off',!on);
    });
  }
  function labelPrintApplyColumnStates(){
    Array.prototype.forEach.call(document.querySelectorAll('#labelPrintBody .label-wave'),function(tag){
      var off=!labelPrintSelectedKinds.has(tag.dataset.kind||'');
      tag.classList.toggle('kind-off',off);
      var btn=tag.querySelector('.label-wave-print'); if(btn) btn.disabled=off;
    });
    labelPrintUpdateQueueButton();
  }
  function labelPrintUpdateQueueButton(){
    var btn=$('labelPrintQueue'); if(!btn) return;
    btn.disabled=!labelPrintData||!labelPrintSelectedKinds.size;
    btn.title='将已勾选列的所有波次按渠道顺序加入准备队列';
  }
  function labelPrintToggleKind(kind){
    if(!kind) return;
    if(labelPrintSelectedKinds.has(kind)) labelPrintSelectedKinds.delete(kind); else labelPrintSelectedKinds.add(kind);
    labelPrintPersistKinds(); labelPrintSyncKindToggles(); labelPrintApplyColumnStates();
    if(!labelPrintSelectedKinds.has(kind)){
      Array.prototype.forEach.call(document.querySelectorAll('#labelPrintBody .label-wave[data-kind="'+CSS.escape(kind)+'"]'),function(tag){labelPrintQueued.delete(tag.dataset.wave||'');});
      labelPrintApplyStates();
    }
  }
  function labelPrintApplyStates() {
    Array.prototype.forEach.call(document.querySelectorAll('#labelPrintBody .label-wave'),function(tag){
      var wave=tag.dataset.wave||'';
      var ready=labelPrintPrepared.has(wave);
      var printed=labelPrintPrinted.has(wave);
      tag.classList.toggle('ready',ready);
      tag.classList.toggle('preparing',labelPrintPreparing.has(wave));
      tag.classList.toggle('queued',labelPrintQueued.has(wave));
      tag.classList.toggle('printed-evicted',printed&&!ready);
      tag.classList.toggle('failed',labelPrintFailed.has(wave)&&!ready);
      var top=tag.querySelector('.label-wave-top');
      if(top){
        var mark=top.querySelector('.label-printed-mark');
        if(printed&&!mark){
          var btn=top.querySelector('.label-wave-print');
          if(btn) btn.insertAdjacentHTML('beforebegin','<span class="label-printed-mark">已打印</span>');
        } else if(!printed&&mark) mark.remove();
      }
    });
    labelPrintApplyColumnStates();
  }
  function labelPrintWaveInPlan(wave) {
    if(!labelPrintData) return false;
    return labelPrintData.channels.some(function(ch){
      return ['hot','paper','multi','mix'].some(function(k){
        return (ch.waves[k]||[]).some(function(w){return w.wave_no===wave;});
      });
    });
  }
  async function labelPrintRefreshMemory() {
    if(!labelPrintData || !$('labelPrintPanel') || $('labelPrintPanel').hidden) return;
    try {
      var resp=await fetch('/api/label-memory/status',{signal:AbortSignal.timeout(10000)});
      if(!resp.ok) return;
      var data=await resp.json();
      var resident=new Map();
      (data.items||[]).forEach(function(item){resident.set(item.wave_no,item);});
      var printed=new Set(data.printed||[]);
      labelPrintPrinted=printed;
      labelPrintPrepared.forEach(function(entry,wave){
        if(!resident.has(wave)) labelPrintPrepared.delete(wave);
      });
      resident.forEach(function(item,wave){
        if(!labelPrintWaveInPlan(wave)) return;
        if(item.printed){labelPrintPrepared.delete(wave);return;}
        labelPrintFailed.delete(wave);
        labelPrintPrepared.set(wave,{jobId:item.job_id,result:{status:'ready',memory:true,label_pages:item.label_pages}});
      });
      labelPrintApplyStates();
    } catch(e) {/* silent: memory status will retry */}
  }
  function labelPrintStartMemoryPoll() {
    if(labelPrintMemoryTimer) clearInterval(labelPrintMemoryTimer);
    labelPrintMemoryTimer=setInterval(labelPrintRefreshMemory,3000);
    labelPrintRefreshMemory();
  }
  function labelPrintScheduleFlush() {
    if(!labelPrintQueued.size){labelPrintQueueStartedAt=0;return;}
    if(!labelPrintQueueStartedAt) labelPrintQueueStartedAt=Date.now();
    var wait=Math.min(500,Math.max(0,3000-(Date.now()-labelPrintQueueStartedAt)));
    if(labelPrintDebounceTimer) clearTimeout(labelPrintDebounceTimer);
    labelPrintDebounceTimer=setTimeout(function(){labelPrintDebounceTimer=null;labelPrintFlushQueue();},wait);
  }
  function labelPrintPrepare(tag) {
    if(!tag) return;
    var wave=tag.dataset.wave||'';
    if(!wave) return;
    if(labelPrintPrepared.has(wave)) { wmsLogLine('面单已准备：'+wave+'。','info'); return; }
    if(labelPrintPreparing.has(wave)||labelPrintQueued.has(wave)) return;
    labelPrintFailed.delete(wave);
    if(labelPrintQueued.size+labelPrintPreparing.size>=5){wmsLogLine('内存模式一次最多准备 5 个波次。','warn');return;}
    labelPrintQueued.add(wave); labelPrintApplyStates();
    wmsLogLine('已加入面单准备队列：'+wave+'。','info');
    labelPrintScheduleFlush();
  }
  function labelPrintAppendItemLinks(jobId,wave,item) {
    var base='/api/jobs/'+encodeURIComponent(jobId)+'/label-file?wave_no='+encodeURIComponent(wave)+'&kind=';
    [['summary','汇总拣货单','summary_file'],['label','原始面单','label_file'],['simple','无插页面单','simple_file'],['processed','插页后最终面单','processed_file']].forEach(function(pair){
      var field=item&&item[pair[2]];
      if(!field) return;
      if(pair[0]==='simple'&&item.processed_file===field) return;
      var line=wmsLinkLine(base+pair[0],String(field).split(/[\\/]/).pop()||'', wave+' · 下载'+pair[1]);
      $('wmsLog').appendChild(line);
    });
  }
  // 面单准备队列的权威顺序：页面当前渠道顺序 → 分类列顺序 → 渠道内规划顺序。
  // 不按全局波次号排序；渠道拖动后会跟随新的页面渠道顺序。
  function labelPrintWaveMeta(){
    var meta=new Map(), order=0;
    if(labelPrintData){
      labelPrintData.channels.forEach(function(ch,ci){
        LABEL_KINDS.forEach(function(def,ki){
          (ch.waves[def[0]]||[]).forEach(function(w){
            meta.set(w.wave_no,{channel:ch.channel,channelIndex:ci,kindIndex:ki,waveIndex:order++});
          });
        });
      });
    }
    return meta;
  }
  function labelPrintSortWaves(waves){
    var meta=labelPrintWaveMeta();
    return waves.slice().sort(function(a,b){
      var ma=meta.get(a), mb=meta.get(b);
      if(!ma&&!mb) return 0;
      if(!ma) return 1;
      if(!mb) return -1;
      return (ma.channelIndex-mb.channelIndex)||(ma.kindIndex-mb.kindIndex)||(ma.waveIndex-mb.waveIndex);
    });
  }
  function labelPrintQueueSelected(){
    if(!labelPrintData){status('请先导入规划文件。','warn');return;}
    if(!labelPrintSelectedKinds.size){status('请先勾选至少一个分类列。','warn');return;}
    var added=[];
    labelPrintData.channels.forEach(function(ch){
      LABEL_KINDS.forEach(function(def){
        if(!labelPrintSelectedKinds.has(def[0])) return;
        (ch.waves[def[0]]||[]).forEach(function(w){
          var wave=w.wave_no;
          if(labelPrintPrinted.has(wave)||labelPrintPrepared.has(wave)||labelPrintPreparing.has(wave)||labelPrintQueued.has(wave)) return;
          labelPrintQueued.add(wave); added.push(wave);
        });
      });
    });
    if(!added.length){status('已勾选列中的波次均已在准备、已打印或已在队列中。','info');return;}
    added=labelPrintSortWaves(added);
    labelPrintQueueStartedAt=0; labelPrintApplyStates();
    var qMeta=labelPrintWaveMeta();
    var queueChannels=added.map(function(w){var m=qMeta.get(w);return m?m.channel:'';}).filter(function(v,i,a){return v&&a.indexOf(v)===i;});
    wmsLogLine('队列打印：按渠道顺序（'+queueChannels.join(' → ')+'）加入 '+added.length+' 个波次到准备队列。','info');
    status('已加入准备队列：'+added.length+' 个波次。','ok');
    labelPrintScheduleFlush();
  }
  async function labelPrintFlushQueue() {
    if(labelPrintJob || !labelPrintData) return;
    var capacity=Math.max(0,5-labelPrintPrepared.size);
    if(!capacity) return;
    var candidates=[];
    labelPrintSortWaves(Array.from(labelPrintQueued)).forEach(function(wave){
      var tag=document.querySelector('#labelPrintBody .label-wave[data-wave="'+CSS.escape(wave)+'"]');
      if(!tag) return;
      var kind=tag.dataset.kind||'';
      if(!labelPrintSelectedKinds.has(kind)){labelPrintQueued.delete(wave);return;}
      var no=tag.querySelector('.label-wave-no')||{dataset:{}};
      candidates.push({wave_no:wave,kind:kind,channel:tag.dataset.channel||'',
        orders:Number(no.dataset.orders)||0,skus:Number(no.dataset.skus)||0,picks:Number(no.dataset.picks)||0});
    });
    if(!candidates.length){if(!labelPrintQueued.size){labelPrintQueueStartedAt=0;labelPrintApplyStates();}return;}
    var items=candidates.slice(0,capacity);
    items.forEach(function(item){labelPrintQueued.delete(item.wave_no);labelPrintPreparing.add(item.wave_no);});
    labelPrintQueueStartedAt=0; labelPrintApplyStates();
    labelPrintJob={id:'pending'};
    wmsLogLine('面单准备批次开始：'+items.length+' 个波次（渠道顺序：'+items.map(function(x){return x.channel||'?';}).join(' → ')+'；汇总3 / 面单2，PDF 仅驻留内存）。','info');
    var job=null, batchEmpty=false;
    try {
      var resp=await fetch('/api/jobs',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({
        mode:'print_waves',browser_mode:wms.headless?'headless':'headed',confirm_production:true,
        label_prepare:true,label_items:items,
        wave_nos:items.map(function(x){return x.wave_no;}),
        wave_kinds:Object.fromEntries(items.map(function(x){return [x.wave_no,x.kind];}))
      }),signal:AbortSignal.timeout(15000)});
      if(!resp.ok){var detail='';try{var p=await resp.json();detail=typeof p.detail==='string'?p.detail:JSON.stringify(p.detail);}catch(e){}throw new Error(detail||('HTTP '+resp.status));}
      job=await resp.json(); labelPrintJob={id:job.id};
      for(;;){
        await new Promise(function(r){setTimeout(r,1000);});
        var jr=await fetch('/api/jobs/'+encodeURIComponent(job.id),{signal:AbortSignal.timeout(10000)});
        if(!jr.ok) throw new Error('任务状态读取失败：HTTP '+jr.status);
        job=await jr.json();
        if(job.status==='succeeded'||job.status==='partial'||job.status==='failed'||job.status==='cancelled') break;
      }
      var resultItems=(job.result&&Array.isArray(job.result.items))?job.result.items:[];
      if(job.status==='failed'||job.status==='cancelled'||!resultItems.length) throw new Error(job.error||('任务状态 '+job.status));
      var readyCount=0, failedCount=0;
      items.forEach(function(item){
        var done=resultItems.find(function(r){return r.wave_no===item.wave_no;})||{status:'failed',error:'批次未返回该波次结果'};
        labelPrintPreparing.delete(item.wave_no);
        if(done.status==='ready'){
          readyCount++; labelPrintFailed.delete(item.wave_no); labelPrintPrepared.set(item.wave_no,{jobId:job.id,result:done});
          labelPrintAppendItemLinks(job.id,item.wave_no,done);
        } else {
          failedCount++; labelPrintFailed.add(item.wave_no);
          if(String(done.error||'').indexOf('待拣货列表为空')>=0) batchEmpty=true;
          wmsLogLine('面单准备失败：'+item.wave_no+'：'+(done.error||'未知错误'),'failed');
        }
      });
      labelPrintApplyStates();
      status('面单准备批次完成：'+readyCount+' 成功，'+failedCount+' 失败。', failedCount?'warn':'ok');
      wmsLogLine('面单准备批次完成：'+readyCount+'/'+items.length+' 个波次就绪。', failedCount?'warn':'completed');
    } catch(e) {
      var errorText=String(e&&e.message?e.message:e);
      items.forEach(function(item){labelPrintPreparing.delete(item.wave_no);labelPrintFailed.add(item.wave_no);});
      var isEmptyPending=batchEmpty||errorText.indexOf('待拣货列表为空')>=0;
      if(isEmptyPending){
        labelPrintQueued.forEach(function(wave){labelPrintFailed.add(wave);});
        labelPrintQueued.clear(); labelPrintQueueStartedAt=0;
        wmsLogLine('待拣货列表为空，已停止后续面单准备队列。','failed');
      }
      labelPrintApplyStates();
      status(isEmptyPending?'待拣货列表为空，已停止准备队列。':'面单准备失败：'+errorText,isEmptyPending?'warn':'err');
      wmsLogLine('面单准备失败：'+errorText,'failed');
    } finally {
      labelPrintJob=null;
      labelPrintApplyStates();
      labelPrintCheckPendingPrint();
      if(labelPrintQueued.size&&labelPrintPrepared.size<5) labelPrintScheduleFlush();
    }
  }
  function labelPrintRenderTable() {
    var data=labelPrintData; if(!data) return;
    labelPrintShowMask('','') ;
    $('labelPrintMask').hidden=true;
    $('labelPrintMatrix').hidden=false;
    var totals={hot:0,paper:0,multi:0,mix:0};
    var body=$('labelPrintBody'), html='';
    data.channels.forEach(function(ch){
      var stats={hot:0,paper:0,multi:0,mix:0};
      LABEL_KINDS.forEach(function(def){stats[def[0]]=(ch.waves[def[0]]||[]).length;totals[def[0]]+=stats[def[0]];});
      var statHtml='<div class="label-stat">'+LABEL_KINDS.map(function(def){return '<span>'+def[1]+'<b>'+stats[def[0]]+'</b></span>';}).join('')+'</div>';
      html+='<tr class="label-print-row" data-label-ch="'+esc(ch.channel)+'"><td class="left"><span class="chn label-channel" draggable="true" data-label-ch="'+esc(ch.channel)+'" style="--chc:'+chColor(ch.channel)+'">'+esc(ch.channel)+'</span></td>';
      html+='<td class="label-stat-cell">'+statHtml+'</td>';
      LABEL_KINDS.forEach(function(def){
        var list=ch.waves[def[0]]||[];
        html+='<td class="label-cell">';
        if(list.length){
          html+='<div class="label-wave-list">';
          list.forEach(function(w){html+=labelPrintWaveTag(w,def[0],ch.channel);});
          html+='</div>';
        }
        html+='</td>';
      });
      html+='</tr>';
    });
    body.innerHTML=html;
    document.querySelectorAll('#labelPrintPanel [data-label-count]').forEach(function(el){
      var kind=el.getAttribute('data-label-count'); el.textContent=String(totals[kind]||0);
    });
    labelPrintApplyColumnStates();
    var promptTitle=$('labelPrintPromptTitle'); if(promptTitle) promptTitle.textContent='需要导入规划文件';
    var promptText=$('labelPrintPromptText'); if(promptText) promptText.textContent='请选择已经建立完波次的波次规划 Excel，再查看各渠道、分类的波次。';
  }
  function labelPrintFail(message, filename) {
    labelPrintData=null; labelPrintName=filename||'';
    labelPrintSetLoading(false); labelPrintUpdateQueueButton();
    labelPrintShowMask(filename?'无法使用此波次规划文件':'需要导入规划文件',message);
    status(message,'err');
  }
  async function labelPrintLoadBuffer(buffer, filename) {
    labelPrintName=filename||'波次规划.xlsx';
    labelPrintSetLoading(true);
    labelPrintShowMask('正在读取波次规划文件…', labelPrintName);
    try{
      if(typeof XLSX==='undefined') throw new Error('解析引擎未加载，无法读取波次规划文件');
      var wb=XLSX.read(new Uint8Array(buffer),{type:'array'});
      var parsed=labelPrintParseWorkbook(wb,labelPrintName);
      labelPrintResetRuntime();
      labelPrintData=parsed;
      labelPrintSetLoading(false);
      labelPrintShow();
      labelPrintRenderTable();
      status('已导入面单打印波次规划：'+labelPrintName,'ok');
    }catch(e){labelPrintFail(e&&e.message?e.message:e,labelPrintName);}
  }
  function labelPrintLoadFile(file) {
    if(!file) return;
    var reader=new FileReader();
    reader.onerror=function(){labelPrintFail('波次规划文件读取失败', file.name);};
    reader.onload=function(){labelPrintLoadBuffer(reader.result,file.name);};
    reader.readAsArrayBuffer(file);
  }
  async function labelPrintLoadUrl(href, filename) {
    labelPrintShow();
    labelPrintName=filename||'波次规划.xlsx';
    labelPrintSetLoading(true);
    labelPrintShowMask('正在读取波次规划文件…', labelPrintName);
    try{
      var resp=await fetch(href,{signal:AbortSignal.timeout(30000)});
      if(!resp.ok) throw new Error('文件读取失败：HTTP '+resp.status);
      var buffer=await resp.arrayBuffer();
      await labelPrintLoadBuffer(buffer, filename||labelPrintName);
    }catch(e){labelPrintFail(e&&e.message?e.message:e,labelPrintName);}
  }
  function labelPrintLinkTag(href, filename) {
    var tag=document.createElement('button');
    tag.type='button'; tag.className='label-print-link'; tag.textContent='面单打印';
    tag.title='在面单打印中打开：'+filename;
    tag.onclick=function(event){event.preventDefault();event.stopPropagation();labelPrintLoadUrl(href,filename);};
    return tag;
  }
  /* ---------- 打印选择：顶部标签打印机 + 波次打印菜单 ---------- */
  function labelPrintPrinterName(p){return (p&&(p.name||p.id))||'未命名打印机';}
  function labelPrintPrinterUnavailable(p){return !p||p.available===false||p.accepting===false;}
  function labelPrintRenderPrinterBar(){
    var box=$('labelPrintPrinterList'); if(!box) return;
    var html='';
    if(labelPrintPrinterLoading&&!labelPrintPrinters.length){
      html+='<span class="label-print-printer-loading">正在读取本机打印机…</span>';
    }else if(!labelPrintPrinters.length){
      var msg='未发现标签打印机';
      var diag=labelPrintPrinterDiagnostics;
      if(diag&&diag.errors&&diag.errors.length) msg+=' · '+String(diag.errors[0]).slice(0,120);
      else if(diag&&diag.auto_detect===false) msg+='（自动识别已关闭）';
      html+='<span class="label-print-printer-loading">'+esc(msg)+'</span>';
    }else{
      html+=labelPrintPrinters.map(function(p){
        var selected=labelPrintSelectedPrinters.has(p.id);
        var busy=labelPrintBusyPrinters.has(p.id);
        var unavailable=labelPrintPrinterUnavailable(p);
        var cls='label-print-printer-chip'+(selected?' on':'')+(busy?' busy':'')+(unavailable?' unavailable':'');
        var state=busy?'打印中':(unavailable?'不可用':(selected?'已选':'未选'));
        var tip=p.id+(p.reason?' · '+p.reason:'')+(p.source==='config'?' · 配置':'');
        return '<label class="'+cls+'" title="'+esc(tip)+'"><input type="checkbox" data-label-print-printer="'+esc(p.id)+'"'+(selected?' checked':'')+(busy||unavailable?' disabled':'')+'><span>'+esc(labelPrintPrinterName(p))+'</span><span class="label-print-printer-state">'+esc(state)+'</span></label>';
      }).join('');
    }
    var pdfSelected=labelPrintSelectedPrinters.has(LABEL_PRINT_PDF_ID);
    html+='<label class="label-print-printer-chip pdf'+(pdfSelected?' on':'')+'" title="不经过打印机，直接保存最终面单 PDF"><input type="checkbox" data-label-print-pdf'+(pdfSelected?' checked':'')+'><span>PDF</span><span class="label-print-printer-state">'+(pdfSelected?'存为 PDF':'未选')+'</span></label>';
    box.innerHTML=html;
    box.querySelectorAll('[data-label-print-printer]').forEach(function(input){
      input.onchange=function(){
        var id=input.getAttribute('data-label-print-printer');
        if(input.checked) labelPrintSelectedPrinters.add(id); else labelPrintSelectedPrinters.delete(id);
        try{localStorage.setItem('label-print-printers',JSON.stringify(Array.from(labelPrintSelectedPrinters)));}catch(e){}
        labelPrintRenderPrinterBar();
      };
    });
    var pdfInput=box.querySelector('[data-label-print-pdf]');
    if(pdfInput){
      pdfInput.onchange=function(){
        if(pdfInput.checked) labelPrintSelectedPrinters.add(LABEL_PRINT_PDF_ID); else labelPrintSelectedPrinters.delete(LABEL_PRINT_PDF_ID);
        try{localStorage.setItem('label-print-printers',JSON.stringify(Array.from(labelPrintSelectedPrinters)));}catch(e){}
        labelPrintRenderPrinterBar();
      };
    }
  }
  async function labelPrintLoadPrinters(){
    if(labelPrintPrinterLoading) return;
    labelPrintPrinterLoading=true;
    if(!labelPrintPrinters.length) labelPrintRenderPrinterBar();
    try{
      var resp=await fetch('/api/printers?label_only=1',{signal:AbortSignal.timeout(15000)});
      if(!resp.ok) throw new Error('HTTP '+resp.status);
      var data=await resp.json();
      labelPrintPrinters=data.printers||[];
      labelPrintPrinterDiagnostics=data.diagnostics||null;
      var raw=null, saved=[], parseFailed=false;
      try{raw=localStorage.getItem('label-print-printers');}catch(e){}
      if(raw!==null){try{saved=JSON.parse(raw);}catch(e){saved=[];parseFailed=true;}}
      if(!Array.isArray(saved)){saved=[];parseFailed=true;}
      var selectableSaved=saved.filter(function(id){
        if(id===LABEL_PRINT_PDF_ID) return true;
        var p=labelPrintPrinters.find(function(x){return x.id===id;});
        return !!p&&!labelPrintPrinterUnavailable(p);
      });
      var next=new Set(selectableSaved);
      var availablePrinters=labelPrintPrinters.filter(function(p){return !labelPrintPrinterUnavailable(p);});
      var savedPhysical=saved.filter(function(id){return id!==LABEL_PRINT_PDF_ID;});
      var validSavedPhysical=selectableSaved.filter(function(id){return id!==LABEL_PRINT_PDF_ID;});
      if(raw===null||parseFailed){
        var defaults=availablePrinters.filter(function(p){return p.default;});
        (defaults.length?defaults:availablePrinters).forEach(function(p){next.add(p.id);});
      }else if(savedPhysical.length>0&&!validSavedPhysical.length&&!next.has(LABEL_PRINT_PDF_ID)){
        // Old environment's saved printer IDs no longer exist: do not leave an
        // empty selection. Prefer configured default, then the first usable queue.
        var fallback=availablePrinters.find(function(p){return p.default;})||availablePrinters[0];
        if(fallback) next.add(fallback.id);
        try{localStorage.setItem('label-print-printers',JSON.stringify(Array.from(next)));}catch(e){}
      }
      if(availablePrinters.length===1) next.add(availablePrinters[0].id);
      labelPrintSelectedPrinters=next;
    }catch(e){
      var savedPdf=false;
      try{var savedRaw=JSON.parse(localStorage.getItem('label-print-printers')||'[]');savedPdf=Array.isArray(savedRaw)&&savedRaw.indexOf(LABEL_PRINT_PDF_ID)>=0;}catch(ignore){}
      labelPrintPrinters=[]; labelPrintSelectedPrinters=new Set(savedPdf?[LABEL_PRINT_PDF_ID]:[]);
      labelPrintPrinterDiagnostics={errors:[String(e&&e.message?e.message:e)]};
      status('读取标签打印机失败：'+(e.message||e),'err');
    }finally{
      labelPrintPrinterLoading=false; labelPrintRenderPrinterBar();
    }
  }
  async function labelPrintLoadActiveJobs(){
    try{
      var resp=await fetch('/api/label-print-jobs',{signal:AbortSignal.timeout(10000)});
      if(!resp.ok) return;
      var data=await resp.json();
      labelPrintBusyPrinters=new Map();
      (data.active||[]).forEach(function(active){
        if(!active||!active.printer) return;
        labelPrintBusyPrinters.set(active.printer,{printer:active.printer,wave_no:active.wave_no,status:active.status,job_id:active.job_id});
        if(active.job_id){labelPrintActiveJobs.set(active.job_id,{printer:active.printer,wave:active.wave_no,status:active.status});labelPrintPoll(active.job_id);}
      });
      labelPrintRenderPrinterBar();
    }catch(e){}
  }
  function labelPrintCandidates(){
    var out=labelPrintPrinters.filter(function(p){return labelPrintSelectedPrinters.has(p.id);}).map(function(p){return Object.assign({kind:'printer'},p);});
    if(labelPrintSelectedPrinters.has(LABEL_PRINT_PDF_ID)) out.push({id:LABEL_PRINT_PDF_ID,name:'PDF',kind:'pdf',accepting:true});
    return out;
  }
  function labelPrintClosePicker(){
    var picker=$('labelPrintPicker'); if(picker) picker.hidden=true;
    labelPrintPickerWave='';
    labelPrintPickerSimple=false;
    if($('labelPrintPickerMode')) $('labelPrintPickerMode').hidden=true;
    if($('labelPrintPickerFoot')) $('labelPrintPickerFoot').textContent='忙碌或不可用的打印机不可选';
  }
  function labelPrintPositionPicker(anchor){
    var picker=$('labelPrintPicker'); if(!picker) return;
    picker.hidden=false;
    var width=picker.offsetWidth||310, height=picker.offsetHeight||220;
    var rect=anchor?anchor.getBoundingClientRect():{left:innerWidth/2,right:innerWidth/2,top:innerHeight/2,bottom:innerHeight/2};
    var left=Math.max(8,Math.min(innerWidth-width-8,rect.right-width));
    var top=rect.bottom+8;
    if(top+height>innerHeight-8) top=Math.max(8,rect.top-height-8);
    picker.style.left=left+'px'; picker.style.top=top+'px';
  }
  function labelPrintOpenPicker(wave,anchor,simple){
    simple=!!simple;
    var candidates=labelPrintCandidates();
    if(!candidates.length){status('请先在顶部勾选至少一台标签打印机或 PDF。','warn');return;}
    var available=candidates.filter(function(p){return p.kind==='pdf'||(!labelPrintPrinterUnavailable(p)&&!labelPrintBusyPrinters.has(p.id));});
    if(!available.length){status('已勾选的标签打印机均忙碌或不可用。','warn');return;}
    if(available.length===1){
      if(available[0].kind==='pdf') labelPrintSavePdf(wave,simple); else labelPrintSubmit(wave,available[0].id,simple);
      return;
    }
    labelPrintPickerWave=wave;
    labelPrintPickerSimple=simple;
    var list=$('labelPrintPickerList');
    if(!list) return;
    list.innerHTML=candidates.map(function(p){
      var isPdf=p.kind==='pdf';
      var busy=!isPdf&&labelPrintBusyPrinters.has(p.id), unavailable=!isPdf&&labelPrintPrinterUnavailable(p);
      var state=isPdf?(simple?'存为无插页 PDF':'存为 PDF'):(busy?'打印中':(unavailable?'不可用':(simple?'空闲 · 无插页':'空闲')));
      var cls='label-print-picker-item'+(busy?' busy':'')+(isPdf?' pdf':'');
      return '<button type="button" class="'+cls+'" data-label-print-pick="'+esc(p.id)+'"'+(busy||unavailable?' disabled':'')+'><span>'+esc(isPdf?'PDF':labelPrintPrinterName(p))+'</span><small>'+esc(state)+'</small></button>';
    }).join('');
    if($('labelPrintPickerWave')) $('labelPrintPickerWave').textContent=wave;
    if($('labelPrintPickerMode')){ $('labelPrintPickerMode').hidden=!simple; $('labelPrintPickerMode').textContent=simple?'无插页':''; }
    if($('labelPrintPickerFoot')) $('labelPrintPickerFoot').textContent=simple?'无插页版：跳过 SKU 信息页 · 忙碌或不可用的打印机不可选':'忙碌或不可用的打印机不可选';
    labelPrintPositionPicker(anchor);
  }
  async function labelPrintSavePdf(wave,simple){
    simple=!!simple;
    var prepared=labelPrintPrepared.get(wave);
    if(!prepared||!prepared.jobId){status('面单尚未准备完成：'+wave,'warn');return;}
    labelPrintClosePicker();
    var kind=simple?'simple':'processed';
    var url='/api/jobs/'+encodeURIComponent(prepared.jobId)+'/label-file?wave_no='+encodeURIComponent(wave)+'&kind='+kind+'&inline=0';
    try{
      var resp=await fetch(url,{signal:AbortSignal.timeout(120000)});
      if(!resp.ok){
        var detail='';try{var body=await resp.json();detail=body.detail||'';}catch(ignore){}
        throw new Error(detail||('HTTP '+resp.status));
      }
      var blob=await resp.blob();
      var href=URL.createObjectURL(blob);
      var a=document.createElement('a');
      a.href=href; a.download='面单-'+wave+(simple?'-无插页':'')+'.pdf'; a.rel='noopener';
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(function(){URL.revokeObjectURL(href);},30000);
      wmsLogLine('已导出面单 PDF：'+wave+(simple?'（无插页版）':'')+'。','info');
      status('已保存面单 PDF：'+wave+(simple?'（无插页版）':''),'ok');
    }catch(e){
      status('保存面单 PDF 失败：'+(e.message||e),'err');
      wmsLogLine('保存面单 PDF 失败：'+(e.message||e),'failed');
    }
  }
  async function labelPrintSubmit(wave,printer,simple){
    simple=!!simple;
    if(printer===LABEL_PRINT_PDF_ID){await labelPrintSavePdf(wave,simple);return;}
    var prepared=labelPrintPrepared.get(wave);
    if(!prepared||!prepared.jobId){status('面单尚未准备完成：'+wave,'warn');return;}
    if(labelPrintBusyPrinters.has(printer)){status('该打印机正在忙碌。','warn');return;}
    labelPrintClosePicker();
    labelPrintBusyPrinters.set(printer,{printer:printer,wave_no:wave,status:'printing',job_id:'pending'});
    labelPrintRenderPrinterBar();
    try{
      var resp=await fetch('/api/label-print',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({label_job_id:prepared.jobId,wave_no:wave,printer:printer,simple:simple}),signal:AbortSignal.timeout(30000)});
      var body=await resp.json().catch(function(){return {};});
      if(!resp.ok) throw new Error(typeof body.detail==='string'?body.detail:'打印提交失败');
      var job=body.job;
      labelPrintBusyPrinters.set(printer,{printer:printer,wave_no:wave,status:job.status,job_id:job.id});
      labelPrintActiveJobs.set(job.id,{printer:printer,wave_no:wave,status:job.status});
      labelPrintRenderPrinterBar();
      wmsLogLine('已提交 CUPS 打印：'+wave+(simple?'（无插页版）':'')+' → '+labelPrintPrinterName(labelPrintPrinters.find(function(p){return p.id===printer;})||{id:printer})+'。','info');
      labelPrintPoll(job.id);
    }catch(e){
      labelPrintBusyPrinters.delete(printer);
      labelPrintRenderPrinterBar();
      status('打印提交失败：'+(e.message||e),'err');
      wmsLogLine('打印提交失败：'+(e.message||e),'failed');
    }
  }
  async function labelPrintPoll(jobId){
    if(labelPrintPolling.has(jobId)) return;
    labelPrintPolling.add(jobId);
    var errors=0, started=Date.now();
    for(;;){
      await new Promise(function(r){setTimeout(r,1000);});
      if(Date.now()-started>35*60*1000){
        var stale=labelPrintActiveJobs.get(jobId);
        if(stale){labelPrintBusyPrinters.delete(stale.printer);labelPrintActiveJobs.delete(jobId);labelPrintRenderPrinterBar();}
        status('打印状态超时，已释放本地打印机占用；请检查 CUPS 队列。','err');
        wmsLogLine('打印状态超时：'+jobId,'failed');
        break;
      }
      try{
        var resp=await fetch('/api/label-print/'+encodeURIComponent(jobId),{signal:AbortSignal.timeout(12000)});
        if(!resp.ok) throw new Error('HTTP '+resp.status);
        errors=0;
        var body=await resp.json(), job=body.job;
        if(job.status==='completed'){
          labelPrintBusyPrinters.delete(job.printer);
          labelPrintActiveJobs.delete(jobId);
          labelPrintPrinted.add(job.wave_no);
          labelPrintPrepared.delete(job.wave_no);
          labelPrintApplyStates();
          labelPrintRenderPrinterBar();
          wmsLogLine('CUPS 打印完成：'+job.wave_no+' · '+job.printer+'。','completed');
          status('打印完成：'+job.wave_no,'ok');
          await labelPrintRefreshMemory();
          labelPrintApplyStates();
          if(labelPrintQueued.size) labelPrintScheduleFlush();
          break;
        }
        if(job.status==='failed'){
          labelPrintBusyPrinters.delete(job.printer);
          labelPrintActiveJobs.delete(jobId);
          labelPrintRenderPrinterBar();
          status('打印失败：'+(job.error||job.wave_no),'err');
          wmsLogLine('CUPS 打印失败：'+job.wave_no+' · '+(job.error||'未知错误')+'。','failed');
          if(labelPrintQueued.size) labelPrintScheduleFlush();
          break;
        }
      }catch(e){
        errors++;
        if(errors>=8){
          var active=labelPrintActiveJobs.get(jobId);
          if(active){labelPrintBusyPrinters.delete(active.printer);labelPrintActiveJobs.delete(jobId);labelPrintRenderPrinterBar();}
          status('打印状态读取失败：'+(e.message||e),'err');
          wmsLogLine('打印状态读取失败：'+(e.message||e),'failed');
          break;
        }
      }
    }
    labelPrintPolling.delete(jobId);
  }
  function labelPrintCancelHold(){
    if(!labelPrintHold) return null;
    var hold=labelPrintHold;
    clearTimeout(hold.timer);
    if(hold.btn) hold.btn.classList.remove('holding');
    labelPrintHold=null;
    return hold;
  }
  function labelPrintRequestPrint(tag,anchor,simple){
    simple=!!simple;
    var wave=tag&&tag.dataset?tag.dataset.wave:'';
    if(!wave) return;
    var prepared=labelPrintPrepared.get(wave);
    if(!prepared||!prepared.jobId){
      labelPrintPendingPrintWave=wave;
      labelPrintPendingPrintSimple=simple;
      status('正在准备面单：'+wave+(simple?'（无插页版）':''),'info');
      wmsLogLine('准备面单后打印：'+wave+(simple?'（无插页版）':'')+'。','info');
      labelPrintPrepare(tag);
      return;
    }
    labelPrintOpenPicker(wave,anchor,simple);
  }
  function labelPrintCheckPendingPrint(){
    var wave=labelPrintPendingPrintWave;
    if(!wave) return;
    var tag=document.querySelector('#labelPrintBody .label-wave[data-wave="'+CSS.escape(wave)+'"]');
    if(labelPrintPrepared.has(wave)){
      var btn=tag&&tag.querySelector('.label-wave-print');
      var simple=labelPrintPendingPrintSimple;
      labelPrintPendingPrintWave=''; labelPrintPendingPrintSimple=false;
      labelPrintOpenPicker(wave,btn||null,simple);
    } else if(labelPrintFailed.has(wave)&&!labelPrintPreparing.has(wave)&&!labelPrintQueued.has(wave)){
      labelPrintPendingPrintWave=''; labelPrintPendingPrintSimple=false;
      status('面单准备失败，无法打印：'+wave,'err');
    }
  }
  function labelPrintInit() {
    if(!$('btnLabelPrint')) return;
    $('btnLabelPrint').onclick=function(){
      if($('labelPrintPanel').hidden) labelPrintShow(); else labelPrintHide();
    };
    var importBtn=$('labelPrintImport'), maskImport=$('labelPrintMaskImport'), planInput=$('labelPlanInput'), body=$('labelPrintBody');
    if(!importBtn || !maskImport || !planInput || !body || !body.addEventListener) return;
    importBtn.onclick=function(){planInput.click();};
    maskImport.onclick=function(){planInput.click();};
    var refreshPrintersBtn=$('labelPrintRefreshPrinters');
    if(refreshPrintersBtn) refreshPrintersBtn.onclick=function(){labelPrintPrinterDiagnostics=null;labelPrintLoadPrinters();};
    planInput.onchange=function(){var f=this.files&&this.files[0];this.value='';labelPrintLoadFile(f);};
    var dragChannel=null;
    function clearDropMarks(){
      Array.prototype.forEach.call(body.querySelectorAll('.drop-before,.drop-after'),function(row){row.classList.remove('drop-before','drop-after');});
    }
    body.addEventListener('click',function(event){
      if(labelPrintSuppressClick){labelPrintSuppressClick=false;event.preventDefault();event.stopPropagation();return;}
      var btn=event.target.closest('.label-wave-print');
      var tag=event.target.closest('.label-wave'); if(!tag) return;
      if(!labelPrintSelectedKinds.has(tag.dataset.kind||'')) return;
      if(btn){
        event.preventDefault(); event.stopPropagation();
        labelPrintRequestPrint(tag,btn);
        return;
      }
      labelPrintPrepare(tag);
    });
    // 长按波次打印按钮 3 秒：走无插页版。移动/取消手势不会触发；长按后抑制随后的 click。
    body.addEventListener('pointerdown',function(event){
      var btn=event.target.closest('.label-wave-print');
      if(!btn||btn.disabled) return;
      var tag=btn.closest('.label-wave'); if(!tag) return;
      if(event.pointerType==='mouse'&&event.button!==0) return;
      labelPrintCancelHold();
      labelPrintSuppressClick=false;
      var hold={btn:btn,tag:tag,pointerId:event.pointerId,startX:event.clientX,startY:event.clientY,fired:false,timer:0};
      btn.classList.add('holding');
      hold.timer=setTimeout(function(){
        if(labelPrintHold!==hold) return;
        hold.fired=true;
        btn.classList.remove('holding');
        labelPrintSuppressClick=true;
        labelPrintRequestPrint(tag,btn,true);
      },3000);
      labelPrintHold=hold;
    });
    window.addEventListener('pointermove',function(event){
      if(!labelPrintHold||labelPrintHold.fired) return;
      if(event.pointerId!==undefined&&event.pointerId!==labelPrintHold.pointerId) return;
      if(Math.abs(event.clientX-labelPrintHold.startX)>10||Math.abs(event.clientY-labelPrintHold.startY)>10) labelPrintCancelHold();
    });
    window.addEventListener('pointerup',function(event){
      if(!labelPrintHold) return;
      if(event.pointerId!==undefined&&event.pointerId!==labelPrintHold.pointerId) return;
      var hold=labelPrintCancelHold();
      if(hold&&hold.fired) setTimeout(function(){labelPrintSuppressClick=false;},0);
    });
    window.addEventListener('pointercancel',function(){
      var hold=labelPrintCancelHold();
      if(hold&&hold.fired) setTimeout(function(){labelPrintSuppressClick=false;},0);
    });
    window.addEventListener('blur',function(){labelPrintCancelHold();});
    body.addEventListener('contextmenu',function(event){
      if(event.target.closest('.label-wave-print')) event.preventDefault();
    });
    var picker=$('labelPrintPicker');
    if(picker){
      document.addEventListener('click',function(event){
        if(picker.hidden) return;
        if(picker.contains(event.target)||event.target.closest('.label-wave-print')) return;
        labelPrintClosePicker();
      });
      document.addEventListener('keydown',function(event){if(event.key==='Escape'&&!picker.hidden)labelPrintClosePicker();});
      if($('labelPrintPickerList')) $('labelPrintPickerList').onclick=function(event){
        var btn=event.target.closest('[data-label-print-pick]'); if(!btn||btn.disabled||!labelPrintPickerWave) return;
        var picked=btn.getAttribute('data-label-print-pick');
        if(picked===LABEL_PRINT_PDF_ID) labelPrintSavePdf(labelPrintPickerWave,labelPrintPickerSimple); else labelPrintSubmit(labelPrintPickerWave,picked,labelPrintPickerSimple);
      };
    }
    body.addEventListener('dragstart',function(event){
      var tag=event.target.closest('.label-channel[data-label-ch]'); if(!tag) return;
      dragChannel=tag.dataset.labelCh;
      tag.classList.add('dragging');
      try{event.dataTransfer.effectAllowed='move';event.dataTransfer.setData('text/plain',dragChannel);}catch(e){}
    });
    body.addEventListener('dragover',function(event){
      if(!dragChannel) return;
      var row=event.target.closest('.label-print-row'); if(!row) return;
      event.preventDefault();
      clearDropMarks();
      var rect=row.getBoundingClientRect();
      row.classList.add(event.clientY<rect.top+rect.height/2?'drop-before':'drop-after');
    });
    body.addEventListener('drop',function(event){
      if(!dragChannel) return;
      var row=event.target.closest('.label-print-row'); if(!row||!labelPrintData) return;
      event.preventDefault();
      var targetCh=row.dataset.labelCh;
      var list=labelPrintData.channels;
      var sourceIndex=list.findIndex(function(c){return c.channel===dragChannel;});
      var targetIndex=list.findIndex(function(c){return c.channel===targetCh;});
      if(sourceIndex<0||targetIndex<0||sourceIndex===targetIndex){clearDropMarks();return;}
      var before=event.clientY<row.getBoundingClientRect().top+row.getBoundingClientRect().height/2;
      var moved=list.splice(sourceIndex,1)[0];
      targetIndex=list.findIndex(function(c){return c.channel===targetCh;});
      list.splice(targetIndex+(before?0:1),0,moved);
      clearDropMarks();
      labelPrintRenderTable();
    });
    body.addEventListener('dragend',function(event){
      clearDropMarks();
      var tag=event.target.closest('.label-channel'); if(tag) tag.classList.remove('dragging');
      dragChannel=null;
    });
    labelPrintRestoreKinds();
    document.querySelectorAll('#labelPrintPanel [data-label-kind-toggle]').forEach(function(el){
      el.addEventListener('click',function(){labelPrintToggleKind(el.getAttribute('data-label-kind-toggle'));});
      el.addEventListener('keydown',function(event){
        if(event.key===' '||event.key==='Enter'){event.preventDefault();labelPrintToggleKind(el.getAttribute('data-label-kind-toggle'));}
      });
    });
    if($('labelPrintQueue')) $('labelPrintQueue').onclick=labelPrintQueueSelected;
    labelPrintUpdateQueueButton();
    labelPrintLoadPrinters();
    labelPrintLoadActiveJobs();
  }
  labelPrintInit();

  /* ---------- 文件清理 ---------- */
  var cleanupData = null, cleanupSelected = new Set(), cleanupLoading = false, cleanupInitialized = false;
  function cleanupBytes(n) {
    n = Number(n) || 0;
    if (n >= 1024 ** 3) return (n / 1024 ** 3).toFixed(2) + ' GB';
    if (n >= 1024 ** 2) return (n / 1024 ** 2).toFixed(1) + ' MB';
    if (n >= 1024) return (n / 1024).toFixed(1) + ' KB';
    return n + ' B';
  }
  function cleanupTime(value, short) {
    if (!value) return '—';
    var d = new Date(value);
    if (isNaN(d.getTime())) return '—';
    var text = d.toLocaleString('zh-CN', {hour12:false});
    return short ? text.slice(5, 16) : text;
  }
  function cleanupShow() {
    if (!$('cleanupPanel')) return;
    $('cleanupPanel').hidden=false; $('out').hidden=true;
    $('schedulePanel').hidden=true; $('logDetailsPanel').hidden=true;
    if($('labelPrintPanel')) $('labelPrintPanel').hidden=true;
    $('btnSchedule').setAttribute('aria-expanded','false');
    $('btnLogDetails').setAttribute('aria-expanded','false');
    $('btnLabelPrint').setAttribute('aria-expanded','false');
    $('btnFileCleanup').setAttribute('aria-expanded','true');
    cleanupLoad();
  }
  function cleanupHide() {
    if (!$('cleanupPanel')) return;
    $('cleanupPanel').hidden=true; $('out').hidden=false;
    $('btnFileCleanup').setAttribute('aria-expanded','false');
  }
  function cleanupRenderMeta(data) {
    var next=data.next_run ? cleanupTime(data.next_run) : null;
    $('cleanupNext').textContent=next?'自动清理：'+next:'自动清理：未启用';
    var last=data.last_run;
    var lastText=last?('上次清理：'+(last.trigger==='auto'?'自动':'手动')+' · '+(last.deleted_count||0)+' 个 · '+cleanupBytes(last.deleted_bytes||0)):'上次清理：暂无';
    if(last&&last.skipped) lastText+=' · 任务运行中已跳过';
    else if(last&&last.error) lastText+=' · 失败';
    $('cleanupLast').textContent=lastText;
    $('cleanupBusy').hidden=!data.busy;
    $('cleanupEnabled').checked=!!(data.config&&data.config.enabled);
  }
  function cleanupRender(data) {
    if(!data) return;
    cleanupData=data;
    var pv=data.preview||{categories:[],totals:{}};
    var ids=pv.categories.map(function(c){return c.id;});
    if(!cleanupInitialized){cleanupInitialized=true;cleanupSelected=new Set(ids);}
    cleanupSelected.forEach(function(id){if(ids.indexOf(id)<0)cleanupSelected.delete(id);});
    cleanupRenderMeta(data);
    var eligible=0, bytes=0, skipped=0, oldest=null;
    pv.categories.forEach(function(c){
      if(cleanupSelected.has(c.id)){eligible+=c.eligible_count;bytes+=c.eligible_bytes;skipped+=c.skipped_count;}
      if(c.oldest_mtime&&(!oldest||c.oldest_mtime<oldest)) oldest=c.oldest_mtime;
    });
    $('cleanupEligibleCount').textContent=eligible.toLocaleString();
    $('cleanupEligibleSize').textContent=cleanupBytes(bytes);
    $('cleanupSelectedCount').textContent=cleanupSelected.size;
    if($('cleanupCategoryTotal')) $('cleanupCategoryTotal').textContent='共 '+ids.length+' 类';
    $('cleanupSkippedCount').textContent=(pv.totals&&pv.totals.skipped_count||0).toLocaleString();
    $('cleanupOldest').textContent=oldest?cleanupTime(oldest,true).slice(0,5):'—';
    $('cleanupAll').checked=cleanupSelected.size===ids.length;
    var box=$('cleanupCategories');
    if(!pv.categories.length){box.innerHTML='<div class="cleanup-empty">没有可扫描的目录。</div>';}
    else{
      box.innerHTML=pv.categories.map(function(c){
        return '<div class="cleanup-row"><label class="cleanup-check"><input type="checkbox" data-cleanup-cat="'+esc(c.id)+'"'+(cleanupSelected.has(c.id)?' checked':'')+'></label>'+
          '<span class="cleanup-cat"><b>'+esc(c.name)+'</b><small>'+cleanupCategoryHint(c.id)+(c.record_total?' · 记录 '+c.record_eligible+'/'+c.record_total:'')+'</small></span>'+
          '<span class="cleanup-path">'+esc(c.root)+'/</span><span>'+c.total_count+'</span><span>'+c.eligible_count+'</span><span>'+cleanupBytes(c.eligible_bytes)+'</span><span>'+cleanupTime(c.latest_mtime,true)+'</span></div>';
      }).join('');
    }
    var busy=!!data.busy;
    $('cleanupRun').disabled=busy||!eligible;
    $('cleanupRun').textContent=busy?'有任务执行中':('清理选中项 · '+eligible.toLocaleString()+' 个 / '+cleanupBytes(bytes));
    $('cleanupActionNote').textContent=busy?'有任务正在执行，禁止清理。':(eligible?'永久删除，不进入废纸篓。':'最近 24 小时内没有需要清理的文件。');
  }
  function cleanupCategoryHint(id) {
    return {
      wms_downloads:'ParcelOutbound / 截单 base / delta / 截单订单',
      summary_pdfs:'W*.pdf / 打印节点-*.pdf',
      merged_pdfs:'Paper合并*.pdf',
      custom_pick_pdfs:'自定义拣货单-*.pdf',
      label_pdfs:'面单-*.pdf / 面单插页-*.pdf',
      planning_xlsx:'波次规划*.xlsx',
      other_outputs:'未归入以上分类的文件',
      system_data:'任务记录 / 计划快照 / 日志 / 清单 JSON'
    }[id]||'';
  }
  async function cleanupLoad() {
    if(cleanupLoading||!$('cleanupPanel')||$('cleanupPanel').hidden) return;
    cleanupLoading=true; $('cleanupRun').disabled=true; $('cleanupActionNote').textContent='正在扫描文件统计…';
    try{
      var resp=await fetch('/api/cleanup',{signal:AbortSignal.timeout(15000)});
      if(!resp.ok) throw new Error('扫描失败：HTTP '+resp.status);
      cleanupRender(await resp.json());
    }catch(e){
      $('cleanupCategories').innerHTML='<div class="cleanup-empty">'+esc(e.message||'清理统计读取失败')+'</div>';
      $('cleanupActionNote').textContent='无法读取清理统计：'+(e.message||e);
    }finally{cleanupLoading=false;}
  }
  async function cleanupSetAuto(enabled) {
    try{
      var resp=await fetch('/api/cleanup/config',{method:'PUT',headers:{'Content-Type':'application/json'},body:JSON.stringify({enabled:!!enabled}),signal:AbortSignal.timeout(10000)});
      if(!resp.ok){var d='';try{d=(await resp.json()).detail||'';}catch(e){}throw new Error(d||('HTTP '+resp.status));}
      await cleanupLoad();
      wmsLogLine('文件清理自动任务已'+(enabled?'开启':'关闭')+'。','info');
    }catch(e){
      $('cleanupEnabled').checked=!enabled;
      $('cleanupActionNote').textContent='自动清理设置失败：'+(e.message||e);
      wmsLogLine('文件清理设置失败：'+(e.message||e),'failed');
    }
  }
  async function cleanupRun() {
    if(!cleanupData||!cleanupSelected.size) return;
    var eligible=0, bytes=0;
    (cleanupData.preview&&cleanupData.preview.categories||[]).forEach(function(c){if(cleanupSelected.has(c.id)){eligible+=c.eligible_count;bytes+=c.eligible_bytes;}});
    if(!eligible){status('没有可清理的文件。','warn');return;}
    if(!window.confirm('将永久删除 '+eligible.toLocaleString()+' 个文件（约 '+cleanupBytes(bytes)+'），不进入废纸篓且不可恢复。确认继续？')) return;
    var btn=$('cleanupRun');btn.disabled=true;btn.textContent='正在清理…';
    try{
      var resp=await fetch('/api/cleanup/run',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({categories:Array.from(cleanupSelected),confirm:true}),signal:AbortSignal.timeout(120000)});
      var body=await resp.json().catch(function(){return {};});
      if(!resp.ok) throw new Error(typeof body.detail==='string'?body.detail:JSON.stringify(body.detail||('HTTP '+resp.status)));
      var result=body.result||{};
      wmsLogLine('文件清理完成：删除 '+(result.deleted_count||0)+' 个文件，释放 '+cleanupBytes(result.deleted_bytes||0)+(result.errors&&result.errors.length?'，失败 '+result.errors.length+' 个':'' )+'。',result.errors&&result.errors.length?'warn':'completed');
      status('文件清理完成：删除 '+(result.deleted_count||0)+' 个文件。','ok');
      await cleanupLoad();
    }catch(e){
      $('cleanupActionNote').textContent='清理失败：'+(e.message||e);
      wmsLogLine('文件清理失败：'+(e.message||e),'failed');
    }finally{if(cleanupData) cleanupRender(cleanupData); else btn.disabled=false;}
  }
  function cleanupInit() {
    var categories=$('cleanupCategories');
    if(!$('btnFileCleanup') || !categories || !categories.addEventListener) return;
    $('btnFileCleanup').onclick=function(){
      if($('cleanupPanel').hidden) cleanupShow(); else cleanupHide();
    };
    $('cleanupScan').onclick=cleanupLoad;
    $('cleanupRun').onclick=cleanupRun;
    $('cleanupEnabled').onchange=function(){cleanupSetAuto(this.checked);};
    $('cleanupAll').onchange=function(){
      var checked=this.checked;
      cleanupSelected.clear();
      if(checked&&cleanupData&&cleanupData.preview) cleanupData.preview.categories.forEach(function(c){cleanupSelected.add(c.id);});
      if(cleanupData) cleanupRender(cleanupData);
    };
    $('cleanupCategories').addEventListener('change',function(event){
      var input=event.target.closest('[data-cleanup-cat]');if(!input)return;
      if(input.checked) cleanupSelected.add(input.dataset.cleanupCat); else cleanupSelected.delete(input.dataset.cleanupCat);
      cleanupRender(cleanupData);
    });
  }
  cleanupInit();

  /* 测试钩子 */
  window.__dshTest = {
    handleFile: handleFile,
    cutoffRefresh: cutoffRefresh,
    cutoffLoad: cutoffLoad,
    scheduledLoad: function (force) { return scheduledLoad(force); },
    scheduledData: function () { return scheduledData; },
    sidebarLogCleared: function () { return sidebarLogClearedOnLoad; },
    state: state,
    wms: wms,
    wmsSubmit: wmsSubmit,
    wmsCustomPickItems: wmsCustomPickItems,
    wmsCustomFollowSegments: wmsCustomFollowSegments,
    labelPrintParseWorkbook: labelPrintParseWorkbook,
    labelPrintLoadBuffer: labelPrintLoadBuffer,
    labelPrintShow: labelPrintShow,
    labelPrintLinkTag: labelPrintLinkTag,
    labelPrintPrepared: labelPrintPrepared,
    labelPrintPrinted: labelPrintPrinted,
    labelPrintFailed: labelPrintFailed,
    labelPrintApplyStates: labelPrintApplyStates,
    labelPrintRequestPrint: labelPrintRequestPrint,
    labelPrintLoadPrinters: labelPrintLoadPrinters,
    labelPrintSortWaves: labelPrintSortWaves,
    wmsUpdateRunButton: wmsUpdateRunButton,
    wmsSyncWaveRecords: wmsSyncWaveRecords,
    wmsPollOnce: wmsPollOnce,
    wmsRestore: wmsRestore,
    wmsRetry: wmsRetry,
    curAnalysis: curAnalysis,
    getAnalysis: getAnalysis,
    toggleOrdinaryEvolution: toggleOrdinaryEvolution,
    toggleUspsSubdivision: toggleUspsSubdivision,
    setPaperStrategy: setPaperStrategy,
    setUnifiedParam: setUnified,
    paperLimitState: paperLimitState,
    buildExportBuffer: wmsBuildExportBuffer,
    buildExportNow: function () {
      return currentExportData();
    }
  };
})();
