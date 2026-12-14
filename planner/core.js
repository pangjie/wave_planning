/* =============================================================
 * 波次规划工具 · 核心逻辑（分段计算不依赖 DOM；读表依赖 XLSX，浏览器下载依赖 DOM）
 * ============================================================= */
'use strict';

/* 数据流：Excel 行 → 去重订单 records → 渠道分析 → 激活分段 → 工作表规格 → XLSX。
 * orderNo 是订单身份；count/orderCount 是订单数，qty/pickQty 是商品件数，不能混用。
 * 内部 kind（hot/paper/multi/mix）与页面展示文字不同，业务判断必须使用 kind。
 * 分析结果保留关闭的分段；实际导出及激活统计必须同时检查渠道与分段开关。
 */

/* ---------- 1. 领域常量 ---------- */
var REQUIRED_COLS = [
  'outboundorderno/出库单号',
  'typeofordervariety/订单品种类型',
  'shippingcarrier/物流承运商',
  'package1trackingno./物流跟踪号',
  'sku1sku',
  'totalqtyofsku/总数量'
];
var REQUIRED_COLS_LABEL = {
  'outboundorderno/出库单号': 'Outbound Order No/出库单号',
  'typeofordervariety/订单品种类型': 'Type of order variety/订单品种类型',
  'shippingcarrier/物流承运商': 'Shipping Carrier/物流承运商',
  'package1trackingno./物流跟踪号': 'Package 1 Tracking No./物流跟踪号',
  'sku1sku': 'SKU 1 SKU',
  'totalqtyofsku/总数量': 'Total Qty of SKU/总数量'
};
var CUSTOMER_COL_NAMES = ['client/客户', 'customer/客户', 'customername/客户名称', '客户名称', '客户'];
var SKU_COL_RE = /^sku(\d+)sku$/;
var ABSORB_NAMES = { 1: '关闭', 2: '吸收多件', 3: '全量吸收多件', 4: '全量吸收非爆品' };
/* 第 2 档吸收阈值：已有 SKU 段 ≤70，新增 SKU 段 ≤60（与功能说明文档一致） */
var ABSORB_SAME_SKU_LIMIT = 70;
var ABSORB_NEW_SKU_LIMIT = 60;
var TYPE_ORDER = ['hot', 'paper', 'multi', 'mix'];
var TYPE_LABEL = { hot: '爆品', paper: '单件paper', multi: '多件', mix: '混件' };
var KIND_SHORT = { hot: '爆品', paper: '单件', multi: '多件', mix: '混件' };
var KIND_TYPE = { hot: '单件', paper: '单件paper', multi: '多件', mix: '混件paper' };
var DOMAIN_CHANNELS = ['CBT', 'CBS', 'SwiftX', '0024', 'SpeedX', 'YanWen', 'Gofo', 'UPS', 'USPS', 'Fedex', 'UniUni', 'BFE', '未识别'];
var MERGED_CHANNELS = ['CBT', 'CBS', '0024', '普通'];
/* 固定排序中的 BFE 是系统现有渠道 ID，对应业务清单中的“BEF”位置。 */
var FIXED_CHANNEL_ORDER = ['CBT', '普通', 'YanWen', 'USPS', 'SwiftX', 'UPS', 'Fedex', '0024', 'SpeedX', 'Gofo', 'CBS', 'BFE', 'UniUni'];
var FIXED_MERGED_ORDER = ['CBT', '普通', '0024', 'CBS'];
/* 导出展示用分段名：不编号（爆品1 → 爆品；单件paper-2 → 单件paper） */
function segDisplayName(name) {
  return String(name).replace(/-\d+$/, '').replace(/\d+$/, '');
}
var DEFAULT_UNIFIED = { hotLine: 5, capacity: 500, paperSegs: 1, multiSegs: 1, mixSegs: 1, absorb: 1 };
/* 爆品单SKU分段超过多项搜索单次上限（700 行）时按订单数均分拆分；与波次容量设置无关 */
var HOT_SINGLE_SKU_SPLIT_LIMIT = 700;
var CHANNEL_COLORS = {
  'CBT': 'E9E4F8', 'CBS': 'E2F2E1', 'SwiftX': 'DCE9FA', 'SpeedX': 'FCE9DC',
  'YanWen': 'DDF0ED', 'Gofo': 'DCF0F4', 'UPS': 'E5E7F8', 'USPS': 'E6F4E6',
  'Fedex': 'FBE4E8', '0024': 'FCE7F3', 'UniUni': 'DDEEFC', 'BFE': 'FBF4DB', '未识别': 'EDEDED', '普通': 'E3EAF2'
};
function colorOf(id) { return CHANNEL_COLORS[id] || 'F0F2F5'; }

// USPS subdivision rules, pinned to Service Type Codes 2026-06-24.
var USPS_H_STCS = new Set('037 063 075 116 120 121 166 184 185 186 187 190 191 217 218 219 220 223 323 362 363 365 383 385 388 395 399 483 515 517 628 646 665 667 668 760 761 762 763 764 837 838 839'.split(' '));
CHANNEL_COLORS['USPS-H'] = 'F5E4D4';
CHANNEL_COLORS['USPS-G'] = 'E6F4E6';
function uspsType(raw) {
  // 先校验完整 PIC 的长度和校验位，再读 STC；带 420 邮编前缀时必须唯一解出 PIC。
  // 非文本、校验失败或不在 H 清单内均归 G，不凭不完整号码推测 H。
  if (typeof raw !== 'string') return 'USPS-G';
  function valid(pic) {
    if (!/^9[2345](?:[0-9]{20}|[0-9]{24})$/.test(pic)) return false;
    var sum = Number(pic[pic.length - 1]);
    for (var i = pic.length - 2, weight = 3; i >= 0; i--, weight = 4 - weight) sum += Number(pic[i]) * weight;
    return sum % 10 === 0;
  }
  var text = raw.replace(/\s+/g, ''), pic = null;
  if (valid(text)) pic = text;
  else if (/^420[0-9]+$/.test(text)) {
    var candidates = [text.slice(8), text.slice(12)].filter(valid);
    if (candidates.length === 1) pic = candidates[0];
  }
  return pic && USPS_H_STCS.has(pic.slice(2, 5)) ? 'USPS-H' : 'USPS-G';
}
function applyUspsSubdivision(records, enabled) {
  // 原渠道只记录一次，保证反复切换 H/G 时可恢复 USPS，而非把细分结果当原始渠道。
  records.forEach(function (r) {
    if (!r.baseChannelId) r.baseChannelId = r.channelId;
    r.channelId = enabled && r.baseChannelId === 'USPS' ? (r.uspsType || 'USPS-G') : r.baseChannelId;
  });
}
function uspsChannelList(ids, enabled) {
  return ids.flatMap(function (id) { return enabled && id === 'USPS' ? ['USPS-H', 'USPS-G'] : [id]; });
}

/* ---------- 2. 文本与数字清洗 ---------- */
function normHeader(v) {
  return String(v == null ? '' : v).trim().replace(/\s+/g, '').toLowerCase();
}
function text(v) {
  return String(v == null ? '' : v).trim();
}
function parseQty(v) {
  var s = String(v == null ? '' : v).replace(/,/g, '').trim();
  if (s === '') return 0;
  var n = Number(s);
  if (!isFinite(n) || n < 0) return 0;
  return n;
}
function customerColumnIndex(headerMap) {
  var map = (headerMap && headerMap.map) || {};
  for (var i = 0; i < CUSTOMER_COL_NAMES.length; i++) {
    if (CUSTOMER_COL_NAMES[i] in map) return map[CUSTOMER_COL_NAMES[i]];
  }
  var keys = Object.keys(map);
  for (var k = 0; k < keys.length; k++) {
    if (keys[k].split('/').indexOf('客户') >= 0) return map[keys[k]];
  }
  return -1;
}
function splitCustomer(v) {
  var raw = text(v);
  if (raw === '') return { name: '未填写', code: '' };
  var match = /^(.*?)\s*[（(]\s*([^（）()]*)\s*[）)]\s*$/.exec(raw);
  if (!match) return { name: raw, code: '' };
  return { name: text(match[1]) || '未填写', code: text(match[2]) };
}
/* ---------- 3. 工作表定位与表头识别 ---------- */
function locateSheet(wb) {
  var names = wb.SheetNames || [];
  var exact = null, partial = null;
  for (var i = 0; i < names.length; i++) {
    var n = String(names[i] == null ? '' : names[i]).trim();
    if (exact === null && n === '出库单') exact = i;
    if (partial === null && n.indexOf('出库单') >= 0) partial = i;
  }
  var idx = exact !== null ? exact : partial;
  if (idx === null) throw new Error('工作簿中未找到「出库单」工作表');
  return { sheetName: names[idx], rows: XLSX.utils.sheet_to_json(wb.Sheets[names[idx]], { header: 1, raw: true, defval: '' }) };
}

function mapHeaders(headerRow) {
  var map = {};        // 归一化表头 -> 列索引
  var skuIdx = [];     // 已识别的 SKU n SKU 列（按 n 升序）
  var locIdx = {};     // SKU n -> 推荐拣货库位列索引（按表头顺序）
  var missing = [];
  (headerRow || []).forEach(function (h, ci) {
    var n = normHeader(h);
    if (n === '') return;
    if (!(n in map)) map[n] = ci;
    var m = SKU_COL_RE.exec(n);
    if (m) skuIdx.push({ n: parseInt(m[1], 10), ci: ci });
    var lm = /^sku(\d+)recommendedpickinglocation\/推荐拣货库位\d+$/.exec(n);
    if (lm) {
      var ln = parseInt(lm[1], 10);
      if (!locIdx[ln]) locIdx[ln] = [];
      locIdx[ln].push(ci);
    }
  });
  skuIdx.sort(function (a, b) { return a.n - b.n; });
  for (var i = 0; i < REQUIRED_COLS.length; i++) {
    if (!(REQUIRED_COLS[i] in map)) missing.push(REQUIRED_COLS_LABEL[REQUIRED_COLS[i]]);
  }
  if (missing.length) throw new Error('缺少必需列：' + missing.join('、'));
  return { map: map, skuIdx: skuIdx, locIdx: locIdx };
}

/* ---------- 4. 物流渠道识别 ---------- */
function trackingChannel(t) {
  var s = String(t == null ? '' : t).trim().toUpperCase();
  if (s.indexOf('SWX') === 0 && s.length === 21) return 'SwiftX';
  if (s.indexOf('SP') === 0) return 'SpeedX';
  if (s.indexOf('YW') === 0 && s.length === 17) return 'YanWen';
  if (s.indexOf('GF') === 0 && s.length === 18) return 'Gofo';
  if (s.indexOf('1Z') === 0 && s.length === 18) return 'UPS';
  if (s.indexOf('9') === 0 && s.length === 22) return 'USPS';
  if (s.length === 12 && /^[0-9]+$/.test(s) && (s.charAt(0) === '3' || s.charAt(0) === '8')) return 'Fedex';
  if (s.indexOf('U') === 0 && s.length === 19) return 'UniUni';
  if (s.indexOf('CK') === 0 && s.length === 17) return 'BFE';
  return '未识别';
}

/* ---------- 5. 数据行 -> 订单记录 ---------- */
function buildRecords(dataRows, headerMap) {
  // 同号只保留首次总件数并合并 SKU 集合，不能把重复行的件数再次累加。
  // 缺单号的行暂以 Excel 行号参与分析；这不是可提交到 WMS 的真实订单号。
  var records = [];
  var byOrder = new Map(); // 出库单号 -> 订单记录（多行订单合并）
  var qtyMap = Object.create(null); // 出库单号 -> 总数量（首次遇到，不包含继承键）
  var col = headerMap.map;
  var skuCols = headerMap.skuIdx.map(function (s) { return s.ci; });
  var customerCol = customerColumnIndex(headerMap);
  for (var i = 0; i < dataRows.length; i++) {
    var row = dataRows[i] || [];
    var outNo = text(row[col['outboundorderno/出库单号']]);
    var carrier = text(row[col['shippingcarrier/物流承运商']]);
    var type = text(row[col['typeofordervariety/订单品种类型']]);
    var rawTracking = row[col['package1trackingno./物流跟踪号']];
    var tracking = text(rawTracking);
    var customer = customerCol >= 0 ? text(row[customerCol]) : '';
    var skus = skuCols.map(function (ci) { return text(row[ci]); });
    var qty = parseQty(row[col['totalqtyofsku/总数量']]);
    var allEmpty = [outNo, carrier, type, tracking].concat(skus).every(function (v) { return v === ''; });
    if (allEmpty) continue;
    var carrierUp = carrier.toUpperCase();
    var carrierKey = carrierUp.replace(/\s+/g, ' ');
    var orderNo = outNo !== '' ? outNo : ('第' + (i + 2) + '行');
    if (!(orderNo in qtyMap)) qtyMap[orderNo] = qty;
    /* 同一出库单号跨多行列出 SKU 时合并为一条订单记录，防止订单被拆进不同分段 */
    var rec = byOrder.get(orderNo);
    if (!rec) {
      rec = {
        excelRow: i + 2,
        orderNo: orderNo,
        type: type,
        carrier: carrierKey,
        customer: customer,
        sku1: '',
        skus: [],
        skuLocations: new Map(), // SKU -> Set(推荐拣货库位)；多行同单合并
        skuQty: new Map(),       // SKU -> 出库数量；用于自定义拣货单
        channelId: carrierKey === 'CBT' ? 'CBT' : (carrierKey === 'CBS' ? 'CBS' : (carrierKey === 'USPS 0024' ? '0024' : trackingChannel(tracking))),
        carrierClass: carrierKey === 'CBT' ? 'CBT订单' : (carrierKey === 'CBS' ? 'CBS订单' : (carrierKey === 'USPS 0024' ? '0024订单' : '普通订单')),
        qty: qty
      };
      byOrder.set(orderNo, rec);
      records.push(rec);
    }
    if (rec.uspsType !== 'USPS-H') rec.uspsType = uspsType(rawTracking);
    if (!rec.customer && customer) rec.customer = customer;
    skus.forEach(function (s, si) {
      if (s !== '' && rec.skus.indexOf(s) === -1) {
        rec.skus.push(s);
        if (!rec.sku1) rec.sku1 = s;  // 首个非空 SKU
      }
      if (s === '') return;
      var locs = rec.skuLocations.get(s);
      if (!locs) { locs = new Set(); rec.skuLocations.set(s, locs); }
      var qtyCol = headerMap.skuIdx[si]
        ? col['sku' + headerMap.skuIdx[si].n + 'outboundqty/出库数量']
        : null;
      if (qtyCol != null) {
        var skuQty = parseQty(row[qtyCol]);
        if (skuQty > 0) rec.skuQty.set(s, (rec.skuQty.get(s) || 0) + skuQty);
      }
      var locCols = (headerMap.locIdx && headerMap.skuIdx[si]) ? (headerMap.locIdx[headerMap.skuIdx[si].n] || []) : [];
      for (var li = 0; li < locCols.length; li++) {
        var loc = text(row[locCols[li]]);
        if (loc !== '') locs.add(loc);
      }
    });
  }
  return { records: records, qtyMap: qtyMap };
}

/* ---------- 5b. 合并独立的“拣货库位明细”工作表 ---------- */
function applyLocationDetails(wb, records) {
  // 第二张表只是主表的补充：能补多少库位补多少，不校验数量、订单或 SKU 完整性。
  // 主表始终是权威；明细缺行、缺 SKU、数量无效、列错位都不能阻断导入。
  if (!wb || !wb.Sheets || !records || !records.length) return records;
  var detailName = '拣货库位明细';
  if (!(wb.SheetNames || []).some(function (name) { return String(name).trim() === detailName; })) return records;
  var rows = XLSX.utils.sheet_to_json(wb.Sheets[detailName], { header: 1, raw: true, defval: '' });
  if (rows.length < 2) return records;
  var header = rows[0] || [];
  var orderCol = -1, hasLocation = false;
  header.forEach(function (h, ci) {
    var n = normHeader(h);
    if (n === '') return;
    if (n === 'outboundorderno/出库单号') orderCol = ci;
    if (/^sku\d+recommendedpickinglocation\/推荐拣货库位\d+$/.test(n)) hasLocation = true;
  });
  if (orderCol < 0 || !hasLocation) return records;
  var details = new Map();
  for (var ri = 1; ri < rows.length; ri++) {
    var row = rows[ri] || [];
    var orderNo = text(row[orderCol]);
    if (orderNo && !details.has(orderNo)) details.set(orderNo, row);
  }
  records.forEach(function (rec) {
    var row = details.get(rec.orderNo);
    if (!row) return;
    var positions = [];
    rec.skus.forEach(function (sku) {
      for (var ci = 0; ci < row.length; ci++) {
        if (ci !== orderCol && text(row[ci]) === sku) {
          positions.push({ sku: sku, index: ci });
          return;
        }
      }
    });
    if (!positions.length) return;
    positions.sort(function (a, b) { return a.index - b.index; });
    var locs = rec.skuLocations || (rec.skuLocations = new Map());
    positions.forEach(function (pos, pi) {
      var end = pi + 1 < positions.length ? positions[pi + 1].index : row.length;
      var values = [];
      for (var ci2 = pos.index + 1; ci2 < end; ci2++) {
        var value = text(row[ci2]);
        if (value !== '') values.push(value);
      }
      // 明细常把数量放在 SKU 后第一格；识别为数量时保存，剩余内容作为库位补充。
      if (values.length && isFinite(Number(String(values[0]).replace(/,/g, '')))) {
        var detailQty = parseQty(values.shift());
        if (detailQty > 0) rec.skuQty.set(pos.sku, detailQty);
      }
      if (!values.length) return;
      var set = locs.get(pos.sku);
      if (!set) { set = new Set(); locs.set(pos.sku, set); }
      values.forEach(function (loc) { if (loc) set.add(loc); });
    });
  });
  return records;
}

/* ---------- 6. 连续均衡分段（Linear Partition，分治优化 DP） ---------- */
/* 输入 items 的权重取 item.count；返回 k 个子序列（保持顺序，尽量使最大段和最轻）。
   k > items.length 时，空段补在末尾。 */
function linearPartition(items, k) {
  // 元素（通常为整个 SKU）不可拆；优化目标是最小化最重分段的订单数，非拣货件数。
  // 保留输入顺序才能让导出的 SKU 序列与分段边界一致。
  var n = items.length;
  if(k===1) return [items.slice()];
  var result = [];
  if (n === 0) { for (var e = 0; e < k; e++) result.push([]); return result; }
  var jmax = Math.min(k, n);
  var w = items.map(function (x) { return x.count; });
  var pref = new Float64Array(n + 1);
  for (var i = 0; i < n; i++) pref[i + 1] = pref[i] + w[i];
  var INF = 1e18;
  var dp = [], opt = [];
  // dp[r][j]：前 r 个元素分成 j 段时的最小“最大段重”；opt 记录最后一段起点。
  // 转移取 max(前 j-1 段最优值, 当前段权重)，再对所有合法切点取最小值。
  for (var r = 0; r <= n; r++) {
    dp.push(new Float64Array(jmax + 1).fill(INF));
    opt.push(new Int32Array(jmax + 1));
  }
  dp[0][0] = 0;
  var j;
  var solve;
  solve = function (l, r, ml, mr) {
    // 利用最优切点的单调性缩窄左右区间；权重来自非负订单数，不能改为带负权指标。
    if (l > r) return;
    var mid = (l + r) >> 1;
    var lo = Math.max(ml, j - 1, 0);
    var hi = Math.min(mr, mid - 1);
    var best = INF, bestM = -1;
    for (var m = lo; m <= hi; m++) {
      if (dp[m][j - 1] >= INF) continue;
      var val = Math.max(dp[m][j - 1], pref[mid] - pref[m]);
      if (val < best) { best = val; bestM = m; }
    }
    dp[mid][j] = best;
    opt[mid][j] = bestM;
    solve(l, mid - 1, ml, bestM);
    solve(mid + 1, r, bestM, mr);
  };
  for (j = 1; j <= jmax; j++) solve(j, n, 0, n);
  var ii = n, jj = jmax;
  while (jj > 0) {
    var mm = opt[ii][jj];
    result.unshift(items.slice(mm, ii));
    ii = mm; jj--;
  }
  while (result.length < k) result.push([]);
  return result;
}

/* 波次容量分段：超大 SKU（count > W）单独成段（允许超容量），
   其余按容量执行连续均衡分段（保持降序顺序）。 */
function partitionByCapacity(items, W) {
  var pieces = [];
  var run = [];
  var flushRun = function () {
    if (!run.length) return;
    var total = 0;
    for (var i = 0; i < run.length; i++) total += run[i].count;
    var k = Math.max(1, Math.ceil(total / W));
    if (k > run.length) k = run.length;
    for (;;) {
      var parts = linearPartition(run, k);
      var bad = parts.some(function (p) {
        if (p.length <= 1) return false;
        var s = 0;
        for (var i = 0; i < p.length; i++) s += p[i].count;
        return s > W;
      });
      if (!bad || k >= run.length) { pieces.push.apply(pieces, parts); break; }
      k++;
    }
    run = [];
  };
  for (var i = 0; i < items.length; i++) {
    if (items[i].count > W) { flushRun(); pieces.push([items[i]]); }
    else run.push(items[i]);
  }
  flushRun();
  return pieces;
}

/* ---------- 7. 混件连通组件 ---------- */
function buildComponents(groups) {
  // 共享任意 SKU 的组具有传递关系：A∩B、B∩C 非空时，A/B/C 必须作为整体分配。
  // 因此不能仅按每个订单的首个 SKU 分组，否则混件的关联 SKU 会被拆散。
  var n = groups.length;
  var parent = [];
  for (var i = 0; i < n; i++) parent.push(i);
  function find(x) {
    while (parent[x] !== x) { parent[x] = parent[parent[x]]; x = parent[x]; }
    return x;
  }
  function union(a, b) {
    var ra = find(a), rb = find(b);
    if (ra !== rb) parent[ra] = rb;
  }
  var skuToGroups = new Map();
  groups.forEach(function (g, gi) {
    for (var s = 0; s < g.set.length; s++) {
      var sku = g.set[s];
      var arr = skuToGroups.get(sku);
      if (!arr) { arr = []; skuToGroups.set(sku, arr); }
      arr.push(gi);
    }
  });
  skuToGroups.forEach(function (arr) {
    for (var i = 1; i < arr.length; i++) union(arr[0], arr[i]);
  });
  var compMap = new Map();
  groups.forEach(function (g, gi) {
    var root = find(gi);
    var comp = compMap.get(root);
    if (!comp) {
      comp = { groups: [], skuSet: new Set(), orderNos: new Set(), skuCounts: new Map(), count: 0 };
      compMap.set(root, comp);
    }
    comp.groups.push(g);
    for (var s = 0; s < g.set.length; s++) comp.skuSet.add(g.set[s]);
    for (var o = 0; o < g.orderNos.length; o++) comp.orderNos.add(g.orderNos[o]);
    for (var s2 = 0; s2 < g.set.length; s2++) {
      var sk = g.set[s2];
      comp.skuCounts.set(sk, (comp.skuCounts.get(sk) || 0) + g.count);
    }
    comp.count += g.count;
  });
  var comps = [];
  compMap.forEach(function (c) {
    c.skus = Array.from(c.skuSet).sort(function (a, b) { return a.localeCompare(b, 'zh'); });
    comps.push(c);
  });
  comps.sort(function (a, b) {
    if (b.count !== a.count) return b.count - a.count;
    return a.skus.join('\u0001').localeCompare(b.skus.join('\u0001'), 'zh');
  });
  return comps;
}

/* 离散均衡分配：组件整体放入当前订单数最少的目标段，并列取最前。 */
function discreteAllocate(components, N) {
  var slots = [];
  for (var i = 0; i < N; i++) {
    slots.push({ index: i, count: 0, skuSet: new Set(), orderNos: new Set(), skuCounts: new Map(), comps: [] });
  }
  components.forEach(function (comp) {
    var best = null;
    for (var i = 0; i < slots.length; i++) {
      if (best === null || slots[i].count < best.count) best = slots[i];
    }
    best.count += comp.count;
    comp.skuSet.forEach(function (sk) { best.skuSet.add(sk); });
    comp.orderNos.forEach(function (o) { best.orderNos.add(o); });
    comp.skuCounts.forEach(function (c, sk) { best.skuCounts.set(sk, (best.skuCounts.get(sk) || 0) + c); });
    best.comps.push(comp);
  });
  return slots;
}

/* ---------- 8. 最终分段 ---------- */
function finalizeSeg(kind, name, orderNos, skuPool, qtyMap) {
  // 最终段统一在这里计算订单数/拣货件数，SKU 池用于展示与导出，不能替代订单清单。
  var pickQty = 0;
  for (var i = 0; i < orderNos.length; i++) pickQty += (qtyMap[orderNos[i]] || 0);
  return {
    kind: kind, name: name, orderNos: orderNos, orderCount: orderNos.length,
    pickQty: pickQty, skuPool: skuPool, skuCount: skuPool.length
  };
}

function segFromItems(kind, prefix, parts, qtyMap) {
  var out = [];
  for (var i = 0; i < parts.length; i++) {
    var part = parts[i];
    if (!part.length) continue;
    var orderNos = [], seen = new Set(), pool = [];
    for (var t = 0; t < part.length; t++) {
      var it = part[t];
      pool.push({ sku: it.sku, count: it.count });
      for (var o = 0; o < it.orderNos.length; o++) {
        if (!seen.has(it.orderNos[o])) { seen.add(it.orderNos[o]); orderNos.push(it.orderNos[o]); }
      }
    }
    out.push(finalizeSeg(kind, prefix + (i + 1), orderNos, pool, qtyMap));
  }
  return out;
}

/* 爆品分段后处理：仅当分段只有一个 SKU 且订单数超过多项搜索单次上限（700）时，
   把订单列表均分成若干体量相当、每段 ≤700 单的分段（单SKU爆品段在容量分段中
   是原子单位，不会因容量拆分，故这里单独处理；多SKU分段保持不动）。
   全部爆品分段按顺序重新编号，保证分段名连续。 */
function splitOversizedHotSegments(hotSegs, qtyMap) {
  var out = [];
  var segNo = 0;
  for (var i = 0; i < hotSegs.length; i++) {
    var seg = hotSegs[i];
    var k = (seg.skuCount === 1 && seg.orderCount > HOT_SINGLE_SKU_SPLIT_LIMIT)
      ? Math.ceil(seg.orderCount / HOT_SINGLE_SKU_SPLIT_LIMIT) : 1;
    var base = Math.floor(seg.orderCount / k);
    var rem = seg.orderCount % k;
    var pos = 0;
    for (var c = 0; c < k; c++) {
      var size = base + (c < rem ? 1 : 0);
      var chunk = seg.orderNos.slice(pos, pos + size);
      pos += size;
      segNo++;
      var pool = k > 1 ? [{ sku: seg.skuPool[0].sku, count: chunk.length }] : seg.skuPool;
      out.push(finalizeSeg('hot', '爆品' + segNo, chunk, pool, qtyMap));
    }
  }
  return out;
}

function slotsToMixSegs(slots, qtyMap) {
  var out = [];
  for (var i = 0; i < slots.length; i++) {
    var s = slots[i];
    if (s.orderNos.size === 0) continue;
    var pool = [];
    s.skuCounts.forEach(function (c, sku) { pool.push({ sku: sku, count: c }); });
    pool.sort(function (a, b) { return b.count - a.count || a.sku.localeCompare(b.sku, 'zh'); });
    out.push(finalizeSeg('mix', '混件' + (s.index + 1), Array.from(s.orderNos), pool, qtyMap));
  }
  return out;
}

/* ---------- 9. 单渠道分析 ---------- */
/* ---------- 单件库位优先（策略 B） ---------- */
function paperLocationSegments(paperSeq, records, qtyMap, p, locationData) {
  // 单件订单按 SKU/库位并查集合并；库位与 SKU 都不拆；缺库位/无优先级的无效分量排最顶部。
  var priority = (locationData && locationData.priority) || {};
  var nonPicking = new Set((locationData && locationData.nonPicking) || []);
  function hasPriority(loc) { return Object.prototype.hasOwnProperty.call(priority, loc); }
  var recByOrder = new Map();
  records.forEach(function (r) { recByOrder.set(r.orderNo, r); });
  var items = [];
  paperSeq.forEach(function (g) {
    g.orderNos.forEach(function (no) {
      var rec = recByOrder.get(no);
      var sku = rec && rec.sku1 ? rec.sku1 : g.sku;
      var locs = [];
      if (rec && rec.skuLocations && rec.skuLocations.get(sku)) {
        locs = Array.from(rec.skuLocations.get(sku));
      }
      items.push({ no: no, sku: sku, locs: locs });
    });
  });
  if (!items.length) return { segments: [], warnings: [] };

  var parent = new Map();
  function find(x) {
    if (!parent.has(x)) parent.set(x, x);
    var r = x;
    while (parent.get(r) !== r) r = parent.get(r);
    while (parent.get(x) !== x) { var n = parent.get(x); parent.set(x, r); x = n; }
    return r;
  }
  function union(a, b) { var ra = find(a), rb = find(b); if (ra !== rb) parent.set(ra, rb); }
  items.forEach(function (it) {
    // 不能把所有无库位订单都并到同一个空库位组件；否则缺失优先级时
    // 整个渠道只剩一个原子分量，paperSegs 形同失效。
    var locs = it.locs.filter(Boolean);
    if (!locs.length) { find('S:' + it.sku); return; }
    union('S:' + it.sku, 'L:' + locs[0]);
    for (var i = 1; i < locs.length; i++) union('L:' + locs[0], 'L:' + locs[i]);
  });
  var comps = new Map();
  items.forEach(function (it) {
    var root = find('S:' + it.sku);
    var c = comps.get(root);
    if (!c) { c = { orders: [], skus: new Set(), locs: new Set(), pris: [] }; comps.set(root, c); }
    c.orders.push(it.no);
    c.skus.add(it.sku);
    it.locs.forEach(function (l) {
      c.locs.add(l);
      if (hasPriority(l)) c.pris.push(priority[l]);
    });
  });
  var valid = [], invalid = [];
  comps.forEach(function (c) {
    var locs = Array.from(c.locs);
    var bad = locs.length ? locs.filter(function (l) {
      return !l || !hasPriority(l) || nonPicking.has(l);
    }) : ['(无库位)'];
    var row = {
      orders: c.orders, skus: c.skus, locs: c.locs, bad: bad,
      maxp: c.pris.length ? Math.max.apply(null, c.pris) : -Infinity
    };
    if (bad.length) invalid.push(row); else valid.push(row);
  });
  valid.sort(function (a, b) {
    if (b.maxp !== a.maxp) return b.maxp - a.maxp;
    var al = Array.from(a.locs).sort()[0] || '';
    var bl = Array.from(b.locs).sort()[0] || '';
    return al.localeCompare(bl, 'zh');
  });
  // 缺库位/无优先级/无需拣货库位的分量不丢弃，作为最高优先级放在序列最前。
  var ordered = invalid.concat(valid);
  var k = Math.min(Math.max(1, p.paperSegs), Math.max(1, ordered.length));
  var parts = ordered.length ? linearPartition(ordered.map(function (c) {
    return { count: c.orders.length, comp: c };
  }), k) : [[]];
  if (!parts.length) parts = [[]];

  var segs = [];
  var warnings = [];
  parts.forEach(function (part, index) {
    if (!part.length) return;
    var seen = new Set(), orderNos = [], skuCounts = new Map();
    part.forEach(function (item) {
      item.comp.orders.forEach(function (no) {
        if (seen.has(no)) return;
        seen.add(no);
        orderNos.push(no);
        var rec = recByOrder.get(no);
        var sku = rec && rec.sku1 ? rec.sku1 : '(空SKU)';
        skuCounts.set(sku, (skuCounts.get(sku) || 0) + 1);
      });
    });
    var pool = [];
    skuCounts.forEach(function (count, sku) { pool.push({ sku: sku, count: count }); });
    segs.push(finalizeSeg('paper', '单件paper-' + (index + 1), orderNos, pool, qtyMap));
  });
  invalid.forEach(function (c) {
    c.bad.forEach(function (l) { if (warnings.indexOf(l) < 0) warnings.push(l); });
  });
  return { segments: segs, warnings: warnings };
}

function assertSegmentKinds(id, records, segments, p) {
  // 订单原始类型必须与分段 kind 一致；吸收档位允许的迁移按业务规则放行。
  // 运行期最后一道保护：宁可报错，也不能把性质矛盾的规划交给 WMS。
  var recByOrder = new Map();
  records.forEach(function (r) { recByOrder.set(r.orderNo, r); });
  var singleCounts = new Map();
  records.forEach(function (r) {
    if (r.type === '单品单件') singleCounts.set(r.sku1, (singleCounts.get(r.sku1) || 0) + 1);
  });
  segments.forEach(function (seg) {
    seg.orderNos.forEach(function (no) {
      var r = recByOrder.get(no);
      if (!r) throw new Error(id + ' ' + seg.name + '：订单 ' + no + ' 不属于当前渠道');
      if (seg.kind === 'hot') {
        if (r.type !== '单品单件' || (singleCounts.get(r.sku1) || 0) < p.hotLine) {
          throw new Error(id + ' ' + seg.name + '：订单 ' + no + ' 不是爆品单件');
        }
      } else if (seg.kind === 'paper') {
        if (r.type !== '单品单件' || (singleCounts.get(r.sku1) || 0) >= p.hotLine) {
          throw new Error(id + ' ' + seg.name + '：订单 ' + no + ' 不是单件分段订单');
        }
      } else if (seg.kind === 'multi') {
        if (r.type !== '单品多件') {
          throw new Error(id + ' ' + seg.name + '：订单 ' + no + ' 不是多件订单');
        }
      } else if (seg.kind === 'mix') {
        if (r.type === '多品混合') return;
        if (r.type === '单品单件') {
          if ((singleCounts.get(r.sku1) || 0) >= p.hotLine) {
            throw new Error(id + ' ' + seg.name + '：爆品订单 ' + no + ' 进入混件');
          }
          if (p.absorb !== 4) {
            throw new Error(id + ' ' + seg.name + '：单件订单 ' + no + ' 在未全量吸收时进入混件');
          }
        } else if (r.type === '单品多件') {
          if (p.absorb === 1) {
            throw new Error(id + ' ' + seg.name + '：多件订单 ' + no + ' 在关闭吸收时进入混件');
          }
        } else {
          // 未知品种类型沿用既有“进入混件、绝不丢单”规则，不视为类型矛盾。
          return;
        }
      } else {
        throw new Error(id + ' ' + seg.name + '：未知分段类型 ' + seg.kind);
      }
    });
  });
}

function analyzeChannel(id, records, qtyMap, p, paperStrategy, locationData) {
  // 先按原始品种类型建池，再按吸收档位迁移订单；迁移后才生成最终分段和索引。
  // 返回的原始分类统计与最终分段统计口径不同：被吸收的多件仍是原始多件订单。
  p=Object.assign({},DEFAULT_UNIFIED,p);
  if(!Number.isSafeInteger(p.paperSegs) || p.paperSegs<1) p.paperSegs=1;
  var singleMap = new Map(), multiMap = new Map(), mixGroups = new Map();
  var singleCount = 0, multiCount = 0, mixCount = 0;
  records.forEach(function (r) {
    if (r.type === '单品单件') {
      singleCount++;
      var sku = r.sku1 !== '' ? r.sku1 : '(空SKU)';
      var g = singleMap.get(sku);
      if (!g) { g = { sku: sku, count: 0, orderNos: new Set() }; singleMap.set(sku, g); }
      g.count++;
      g.orderNos.add(r.orderNo);
    } else if (r.type === '单品多件') {
      multiCount++;
      var sku2 = r.sku1 !== '' ? r.sku1 : '(空SKU)';
      var g2 = multiMap.get(sku2);
      if (!g2) { g2 = { sku: sku2, orderNos: new Set() }; multiMap.set(sku2, g2); }
      g2.orderNos.add(r.orderNo);
    } else {
      /* 多品混合及任何未识别的品种类型：全部进入混件池，绝不丢单 */
      mixCount++;
      var set = [], seen = new Set();
      for (var s = 0; s < r.skus.length; s++) {
        if (r.skus[s] !== '' && !seen.has(r.skus[s])) { seen.add(r.skus[s]); set.push(r.skus[s]); }
      }
      set.sort(function (a, b) { return a.localeCompare(b, 'zh'); });
      if (!set.length) set = ['(空SKU)'];
      var key = set.join('\u0001');
      var g3 = mixGroups.get(key);
      if (!g3) { g3 = { set: set, key: key, orderNos: new Set() }; mixGroups.set(key, g3); }
      g3.orderNos.add(r.orderNo);
    }
  });

  var cmpSku = function (a, b) { return b.count - a.count || a.sku.localeCompare(b.sku, 'zh'); };
  var singleSeq = [];
  singleMap.forEach(function (g) { singleSeq.push({ sku: g.sku, count: g.count, orderNos: Array.from(g.orderNos) }); });
  singleSeq.sort(cmpSku);
  var multiSeq = [];
  multiMap.forEach(function (g) { multiSeq.push({ sku: g.sku, count: g.orderNos.size, orderNos: Array.from(g.orderNos) }); });
  multiSeq.sort(cmpSku);
  var mixSeq = [];
  mixGroups.forEach(function (g) { mixSeq.push({ set: g.set, key: g.key, count: g.orderNos.size, orderNos: Array.from(g.orderNos) }); });
  mixSeq.sort(function (a, b) {
    if (b.count !== a.count) return b.count - a.count;
    return a.set.join('\u0001').localeCompare(b.set.join('\u0001'), 'zh');
  });

  var hotSeq = singleSeq.filter(function (g) { return g.count >= p.hotLine; });
  var paperSeq = singleSeq.filter(function (g) { return g.count < p.hotLine; });
  var hotOrderCount = 0, paperOrderCount = 0;
  hotSeq.forEach(function (g) { hotOrderCount += g.count; });
  paperSeq.forEach(function (g) { paperOrderCount += g.count; });

  /* 容量仅作用于爆品；单件按指定段数连续均衡，SKU 不拆散。 */
  var hotSegs = splitOversizedHotSegments(
    segFromItems('hot', '爆品', partitionByCapacity(hotSeq, p.capacity), qtyMap),
    qtyMap
  );
  var paperResult = {
    segments: segFromItems('paper', '单件paper-', linearPartition(paperSeq, Math.min(p.paperSegs,Math.max(1,paperSeq.length))), qtyMap),
    warnings: []
  };
  if (paperStrategy === 'location' && p.absorb !== 4 && paperSeq.length && locationData) {
    paperResult = paperLocationSegments(paperSeq, records, qtyMap, p, locationData);
  }
  var paperSegs = paperResult.segments;
  var paperWarnings = paperResult.warnings || [];

  /* 原始混件组件与离散分段 */
  var mixComponents = buildComponents(mixSeq);
  var slots = discreteAllocate(mixComponents, p.mixSegs);
  var rawGroupSegMap = new Map(); // 原始混件集合对象 -> 最终分段名（仅 1/2 档由 slots 构建；3/4 档重建）
  var mixSeqExtra = []; // 被吸收/重建进混件段的 SKU（sku, count, segName），供混件SKU序列补全
  var singleSegMap = new Map(); // 单品单件 SKU -> 最终分段名
  var multiSegMap = new Map();  // 多件 SKU -> 最终分段名
  hotSegs.forEach(function (seg) { seg.skuPool.forEach(function (sp) { singleSegMap.set(sp.sku, seg.name); }); });
  paperSegs.forEach(function (seg) { seg.skuPool.forEach(function (sp) { singleSegMap.set(sp.sku, seg.name); }); });

  var finalMixSegs, finalMultiSegs, finalPaperSegs;

  function absorbIntoSlot(s, it) {
    s.count += it.count;
    s.skuSet.add(it.sku);
    for (var o = 0; o < it.orderNos.length; o++) s.orderNos.add(it.orderNos[o]);
    s.skuCounts.set(it.sku, (s.skuCounts.get(it.sku) || 0) + it.count);
  }

  if (p.absorb === 1 || p.absorb === 2) {
    slots.forEach(function (s) {
      for (var ci = 0; ci < s.comps.length; ci++) {
        var comp = s.comps[ci];
        for (var gi = 0; gi < comp.groups.length; gi++) {
          rawGroupSegMap.set(comp.groups[gi], '混件' + (s.index + 1));
        }
      }
    });
  }
  if (p.absorb === 1) {
    finalPaperSegs = paperSegs;
    finalMultiSegs = segFromItems('multi', '多件', linearPartition(multiSeq, p.multiSegs), qtyMap);
    finalMixSegs = slotsToMixSegs(slots, qtyMap);
  } else if (p.absorb === 2) {
    finalPaperSegs = paperSegs;
    var mixSlots = slots.filter(function (s) { return s.orderNos.size > 0; });
    var absorbed = new Set();
    if (mixSlots.length) {
      /* 第一阶段：已有 SKU，吸收后不超过 70 */
      for (var i = multiSeq.length - 1; i >= 0; i--) {
        var it = multiSeq[i];
        var target = null;
        for (var si = 0; si < mixSlots.length; si++) {
          if (mixSlots[si].skuSet.has(it.sku)) { target = mixSlots[si]; break; }
        }
        if (!target) continue;
        if (target.count + it.count <= ABSORB_SAME_SKU_LIMIT) {
          absorbIntoSlot(target, it);
          absorbed.add(it.sku);
          mixSeqExtra.push({ sku: it.sku, count: it.count, segName: '混件' + (target.index + 1) });
        }
      }
      /* 第二阶段：新增 SKU，吸收后不超过 60，选当前最轻的非空分段 */
      for (var i2 = multiSeq.length - 1; i2 >= 0; i2--) {
        var it2 = multiSeq[i2];
        if (absorbed.has(it2.sku)) continue;
        var exists = mixSlots.some(function (s) { return s.skuSet.has(it2.sku); });
        if (exists) continue;
        var best = null;
        for (var si2 = 0; si2 < mixSlots.length; si2++) {
          var s2 = mixSlots[si2];
          if (s2.count + it2.count <= ABSORB_NEW_SKU_LIMIT && (best === null || s2.count < best.count)) best = s2;
        }
        if (best) {
          absorbIntoSlot(best, it2);
          absorbed.add(it2.sku);
          mixSeqExtra.push({ sku: it2.sku, count: it2.count, segName: '混件' + (best.index + 1) });
        }
      }
    }
    var remaining = multiSeq.filter(function (it) { return !absorbed.has(it.sku); });
    finalMultiSegs = segFromItems('multi', '多件', linearPartition(remaining, p.multiSegs), qtyMap);
    finalMixSegs = slotsToMixSegs(mixSlots, qtyMap);
  } else {
    /* 第 3 / 4 档：重建混件订单池 */
    var poolGroups = mixSeq.slice();
    multiSeq.forEach(function (it) { poolGroups.push({ set: [it.sku], orderNos: it.orderNos, count: it.count }); });
    if (p.absorb === 4) {
      paperSeq.forEach(function (it) { poolGroups.push({ set: [it.sku], orderNos: it.orderNos, count: it.count }); });
    }
    var comps2 = buildComponents(poolGroups);
    var slots2 = discreteAllocate(comps2, p.mixSegs);
    var skuToSeg = new Map();
    slots2.forEach(function (s) {
      var name = '混件' + (s.index + 1);
      s.skuSet.forEach(function (sk) { if (!skuToSeg.has(sk)) skuToSeg.set(sk, name); });
      for (var ci = 0; ci < s.comps.length; ci++) {
        for (var gi = 0; gi < s.comps[ci].groups.length; gi++) {
          var grp = s.comps[ci].groups[gi];
          if (mixSeq.indexOf(grp) >= 0) rawGroupSegMap.set(grp, name);
        }
      }
    });
    finalMixSegs = slotsToMixSegs(slots2, qtyMap);
    finalMultiSegs = [];
    finalPaperSegs = p.absorb === 4 ? [] : paperSegs;
    multiSeq.forEach(function (it) {
      var sn = skuToSeg.get(it.sku);
      if (sn) mixSeqExtra.push({ sku: it.sku, count: it.count, segName: sn });
    });
    if (p.absorb === 4) {
      paperSeq.forEach(function (it) {
        var sn2 = skuToSeg.get(it.sku) || '';
        singleSegMap.set(it.sku, sn2);
        if (sn2) mixSeqExtra.push({ sku: it.sku, count: it.count, segName: sn2 });
      });
    }
  }

  finalMultiSegs.forEach(function (seg) { seg.skuPool.forEach(function (sp) { multiSegMap.set(sp.sku, seg.name); }); });

  var segments = hotSegs.concat(finalPaperSegs, finalMultiSegs, finalMixSegs);
  // 最后一道守恒检查：本渠道每个订单必须且只能出现一次，不能只比较总数。
  // 总数相等仍可能同时发生漏单和重单；集合成员检查也能发现跨渠道混入。
  var expectedOrders=new Set(records.map(function(r){return r.orderNo;})), assignedOrders=new Set();
  segments.forEach(function(seg){seg.orderNos.forEach(function(no){
    if(!expectedOrders.has(no)||assignedOrders.has(no)) throw new Error(id+' 分段订单重复或不属于当前渠道：'+no);
    assignedOrders.add(no);
  });});
  if(assignedOrders.size!==expectedOrders.size) throw new Error(id+' 分段订单不完整，请检查规划参数');
  assertSegmentKinds(id, records, segments, p);
  var segByName = new Map();
  segments.forEach(function (s) { segByName.set(s.name, s); });
  var byType = { hot: hotSegs, paper: finalPaperSegs, multi: finalMultiSegs, mix: finalMixSegs };

  return {
    id: id, name: id,
    total: records.length,
    singleCount: singleCount, multiCount: multiCount, mixCount: mixCount,
    params: { hotLine: p.hotLine, capacity: p.capacity, paperSegs: p.paperSegs, multiSegs: p.multiSegs, mixSegs: p.mixSegs, absorb: p.absorb },
    hotSeq: hotSeq, paperSeq: paperSeq, singleSeq: singleSeq, multiSeq: multiSeq, mixSeq: mixSeq,
    hotSkuCount: hotSeq.length, hotOrderCount: hotOrderCount,
    paperSkuCount: paperSeq.length, paperOrderCount: paperOrderCount,
    segments: segments, byType: byType, segByName: segByName,
    singleSegMap: singleSegMap, multiSegMap: multiSegMap, rawGroupSegMap: rawGroupSegMap,
    paperWarnings: paperWarnings,
    mixSeqExtra: mixSeqExtra
  };
}

/* ---------- 10. 渠道默认排序 ---------- */
function sortByDefault(chans) {
  chans.sort(function (a, b) {
    if (a.id === '未识别' && b.id !== '未识别') return 1;
    if (b.id === '未识别' && a.id !== '未识别') return -1;
    if (b.total !== a.total) return b.total - a.total;
    return a.id.localeCompare(b.id, 'zh');
  });
  return chans;
}
function sortByFixed(chans, mode) {
  // 固定业务顺序与“空渠道沉底”同时生效；普通固定在 CBT 之后、YanWen 之前；未识别仅退化时置底。
  var fixed = mode === 'merged' ? FIXED_MERGED_ORDER : uspsChannelList(FIXED_CHANNEL_ORDER, chans.some(function (ch) { return ch.id === 'USPS-H' || ch.id === 'USPS-G'; }));
  var rank = new Map();
  fixed.forEach(function (id, i) { rank.set(id, i); });
  chans.sort(function (a, b) {
    if (a.id === '未识别' && b.id !== '未识别') return 1;
    if (b.id === '未识别' && a.id !== '未识别') return -1;
    var aZero = a.total === 0, bZero = b.total === 0;
    if (aZero !== bZero) return aZero ? 1 : -1;
    var ar = rank.has(a.id) ? rank.get(a.id) : Infinity;
    var br = rank.has(b.id) ? rank.get(b.id) : Infinity;
    if (ar !== br) return ar - br;
    if (b.total !== a.total) return b.total - a.total;
    return a.id.localeCompare(b.id, 'zh');
  });
  return chans;
}
function sortChannelsForDisplay(chans, mode, sortMode) {
  return sortMode === 'desc' ? sortByDefault(chans) : sortByFixed(chans, mode);
}

/* ---------- 11. 分类 SKU 序列（固定口径） ---------- */
function buildClassSeq(records) {
  var classes = { '普通订单': new Map(), 'CBT订单': new Map(), 'CBS订单': new Map(), '0024订单': new Map() };
  records.forEach(function (r) {
    if (r.type !== '单品单件') return;
    var m = classes[r.carrierClass];
    var sku = r.sku1 !== '' ? r.sku1 : '(空SKU)';
    m.set(sku, (m.get(sku) || 0) + 1);
  });
  var out = [];
  ['普通订单', 'CBT订单', 'CBS订单', '0024订单'].forEach(function (cls) {
    var seq = [];
    classes[cls].forEach(function (c, sku) { seq.push({ sku: sku, count: c }); });
    seq.sort(function (a, b) { return b.count - a.count || a.sku.localeCompare(b.sku, 'zh'); });
    out.push({ name: cls, id: '', seq: seq });
  });
  return out;
}

/* ---------- 12. 全量分析 ---------- */
function analyze(records, qtyMap, mode, paramsFor, uspsSplit, paperStrategy, locationData) {
  // 拆分保留识别渠道；归并将 CBT/CBS/0024 外的订单放入普通（包含 USPS-H/G）。
  // 常驻渠道即使无单也保留，以便界面稳定展示和参数调整。
  var resolver = typeof paramsFor === 'function' ? paramsFor : function (id) {
    return (paramsFor && paramsFor[id]) || {
      hotLine: DEFAULT_UNIFIED.hotLine, capacity: DEFAULT_UNIFIED.capacity,
      paperSegs: DEFAULT_UNIFIED.paperSegs,
      multiSegs: DEFAULT_UNIFIED.multiSegs, mixSegs: DEFAULT_UNIFIED.mixSegs, absorb: DEFAULT_UNIFIED.absorb
    };
  };
  var byChan = new Map();
  records.forEach(function (r) {
    var id = mode === 'merged' ? (r.carrier === 'CBT' ? 'CBT' : (r.carrier === 'CBS' ? 'CBS' : (r.carrier === 'USPS 0024' ? '0024' : '普通'))) : r.channelId;
    var arr = byChan.get(id);
    if (!arr) { arr = []; byChan.set(id, arr); }
    arr.push(r);
  });
  /* 空渠道（订单 0）也列入，与参照一致 */
  (mode === 'merged' ? MERGED_CHANNELS : uspsChannelList(DOMAIN_CHANNELS, uspsSplit)).forEach(function (id) {
    if (!byChan.has(id)) byChan.set(id, []);
  });
  var chans = [];
  var warnings = [];
  byChan.forEach(function (recs, id) {
    var ch = analyzeChannel(id, recs, qtyMap, resolver(id), paperStrategy, locationData);
    (ch.paperWarnings || []).forEach(function (loc) { if (warnings.indexOf(loc) < 0) warnings.push(loc); });
    chans.push(ch);
  });
  sortByDefault(chans);
  var totals = { all: records.length, single: 0, multi: 0, mix: 0 };
  chans.forEach(function (c) { totals.single += c.singleCount; totals.multi += c.multiCount; totals.mix += c.mixCount; });
  var waveStats = { hot: { waves: 0, orders: 0 }, paper: { waves: 0, orders: 0 }, multi: { waves: 0, orders: 0 }, mix: { waves: 0, orders: 0 } };
  chans.forEach(function (c) {
    TYPE_ORDER.forEach(function (t) {
      c.byType[t].forEach(function (s) { waveStats[t].waves++; waveStats[t].orders += s.orderCount; });
    });
  });
  return {
    mode: mode, uspsSplit: !!uspsSplit, channels: chans, totals: totals, waveStats: waveStats,
    paperStrategy: paperStrategy === 'location' ? 'location' : 'sku',
    warnings: warnings,
    classSeq: buildClassSeq(records), records: records, qtyMap: qtyMap
  };
}

/* ---------- 当前选择下的有效订单统计 ---------- */
function selectedOrderCountForChannel(ch, channelSelected, segSelected) {
  if (!ch || !channelSelected.has(ch.id)) return 0;
  return ch.segments.reduce(function (sum, seg) {
    return sum + (segSelected.has(ch.id + '|' + seg.name) ? seg.orderCount : 0);
  }, 0);
}
function selectedOrderCount(analysis, channelSelected, segSelected) {
  return analysis.channels.reduce(function (sum, ch) {
    return sum + selectedOrderCountForChannel(ch, channelSelected, segSelected);
  }, 0);
}
function selectedSkuCount(analysis, records, channelSelected, segSelected) {
  // 先得到激活订单集合，再遍历订单的全部 SKU 去重；不能累加分段 SKU 数，
  // 也不能只取 sku1，因为跨分段共享 SKU 和混件中的额外 SKU 都会影响结果。
  var orderNos = new Set();
  analysis.channels.forEach(function (ch) {
    if (!channelSelected.has(ch.id)) return;
    ch.segments.forEach(function (seg) {
      if (!segSelected.has(ch.id + '|' + seg.name)) return;
      seg.orderNos.forEach(function (orderNo) { orderNos.add(orderNo); });
    });
  });
  var skus = new Set();
  records.forEach(function (record) {
    if (!orderNos.has(record.orderNo)) return;
    (record.skus || []).forEach(function (sku) {
      sku = String(sku == null ? '' : sku).trim();
      if (sku !== '') skus.add(sku);
    });
  });
  return skus.size;
}
function residentChannels(analysis) {
  return analysis.channels.filter(function (ch) {
    return analysis.mode !== 'normal' || ch.id !== '未识别';
  });
}
function channelEnabledByDefault(ch) {
  return Boolean(ch && ch.total > 0 && ch.id !== '未识别');
}
function collectOrdinaryAbsorbedOrderNos(baseAnalysis, channelSelected, segSelected) {
  // 来源必须是未进化的分析结果。渠道关闭或分段关闭任一成立即可被普通吸收；
  // CBT/CBS/0024 永不参与，USPS-H/G 与其他拆分渠道遵循同一规则。
  var absorbed = new Set();
  baseAnalysis.channels.forEach(function (ch) {
    if (ch.id === 'CBT' || ch.id === 'CBS' || ch.id === '0024' || ch.id === '未识别' || ch.id === '普通') return;
    var channelOn = channelSelected.has(ch.id);
    ch.segments.forEach(function (seg) {
      if (channelOn && segSelected.has(ch.id + '|' + seg.name)) return;
      seg.orderNos.forEach(function (orderNo) { absorbed.add(orderNo); });
    });
  });
  return absorbed;
}
function buildOrdinaryEvolvedAnalysis(baseAnalysis, records, qtyMap, paramsFor, channelSelected, segSelected, paperStrategy, locationData) {
  // 只重建普通的订单池，不从源分析中物理删除订单。源分段关闭后不参与导出，
  // 普通再分段后参与导出；这样退化时恢复源数据，不需要反向修改原始订单。
  var absorbed = collectOrdinaryAbsorbedOrderNos(baseAnalysis, channelSelected, segSelected);
  var ordinaryRecords = records.filter(function (record) {
    return record.channelId === '未识别' || absorbed.has(record.orderNo);
  });
  var ordinaryParams = typeof paramsFor === 'function' ? paramsFor('普通') : DEFAULT_UNIFIED;
  var ordinary = analyzeChannel('普通', ordinaryRecords, qtyMap, ordinaryParams, paperStrategy, locationData);
  var channels = baseAnalysis.channels.filter(function (ch) { return ch.id !== '未识别'; });
  channels.push(ordinary);
  var warnings = (baseAnalysis.warnings || []).slice();
  (ordinary.paperWarnings || []).forEach(function (loc) { if (warnings.indexOf(loc) < 0) warnings.push(loc); });
  return Object.assign({}, baseAnalysis, { channels: channels, warnings: warnings });
}

/* =============================================================
 * 13. 导出：9 个工作表
 * ============================================================= */
function collectBlocks(channels, selected, segSelected) {
  // 工作簿各表共用此激活口径；只关分段或只关渠道都会排除对应订单。
  var blocks = [];
  channels.forEach(function (ch) {
    if (!selected.has(ch.id)) return;
    var segs = ch.segments.filter(function (s) { return segSelected.has(ch.id + '|' + s.name); });
    if (segs.length) blocks.push({ ch: ch, segs: segs });
  });
  return blocks;
}
function segInfoText(seg) {
  return segDisplayName(seg.name) + '\nSKU数量：' + seg.skuCount + '\n订单数量：' + seg.orderCount + '\n拣货数量：' + seg.pickQty;
}
function fillOf(id) {
  return { patternType: 'solid', fgColor: { rgb: 'FF' + colorOf(id) } };
}

/* ---- 工作表一：分组结果 ---- */
function sheetGroupResult(blocks) {
  var cols = [], blockRanges = [];
  blocks.forEach(function (b, bi) {
    var from = cols.length;
    b.segs.forEach(function (seg) { cols.push({ kind: 'seg', ch: b.ch, seg: seg }); });
    blockRanges.push({ ch: b.ch, from: from, to: cols.length - 1 });
    if (bi < blocks.length - 1) cols.push({ kind: 'gap' });
  });
  var maxOrders = 0;
  cols.forEach(function (c) { if (c.kind === 'seg' && c.seg.orderNos.length > maxOrders) maxOrders = c.seg.orderNos.length; });
  var aoa = [], merges = [], styles = [];
  var r0 = cols.map(function () { return ''; });
  blockRanges.forEach(function (br) {
    r0[br.from] = br.ch.name;
    merges.push({ s: { r: 0, c: br.from }, e: { r: 0, c: br.to } });
  });
  aoa.push(r0);
  aoa.push(cols.map(function (c) { return c.kind === 'seg' ? segInfoText(c.seg) : ''; }));
  aoa.push(cols.map(function (c) {
    return c.kind === 'seg' ? 'start\n' + c.seg.orderNos.join('\n') + '\nend' : '';
  }));
  for (var i = 0; i < maxOrders; i++) {
    aoa.push(cols.map(function (c) { return c.kind === 'seg' ? (i < c.seg.orderNos.length ? c.seg.orderNos[i] : '') : ''; }));
  }
  cols.forEach(function (c, ci) {
    if (c.kind === 'gap') {
      for (var r = 0; r < aoa.length; r++) styles.push({ r: r, c: ci, s: { border: {} } });
      return;
    }
    var fill = fillOf(c.ch.id);
    styles.push({ r: 0, c: ci, s: { fill: fill, font: { sz: 16, bold: true }, alignment: { horizontal: 'center', vertical: 'center', wrapText: true } } });
    styles.push({ r: 1, c: ci, s: { fill: fill, font: { sz: 16 }, alignment: { horizontal: 'center', vertical: 'center', wrapText: true } } });
    styles.push({ r: 2, c: ci, s: { fill: fill, alignment: { horizontal: 'left', vertical: 'top', wrapText: true } } });
    for (var r2 = 3; r2 < aoa.length; r2++) styles.push({ r: r2, c: ci, s: { fill: fill, alignment: { horizontal: 'left', vertical: 'center' } } });
  });
  return {
    name: '分组结果',
    aoa: aoa, merges: merges, styles: styles,
    rows: [{ hpt: 28 }, { hpt: 92 }, { hpt: 75 }],
    cols: cols.map(function (c) { return { wch: c.kind === 'gap' ? 2 : 18 }; })
  };
}

/* ---- 工作表二：分组结果SKU池 ---- */
function sheetGroupSkuPool(blocks) {
  var cols = [], blockRanges = [], segRanges = [];
  blocks.forEach(function (b, bi) {
    var from = cols.length;
    b.segs.forEach(function (seg) {
      var s = cols.length;
      cols.push({ kind: 'sku', seg: seg }, { kind: 'qty', seg: seg });
      segRanges.push({ seg: seg, from: s, to: s + 1 });
    });
    blockRanges.push({ ch: b.ch, from: from, to: cols.length - 1 });
    if (bi < blocks.length - 1) cols.push({ kind: 'gap' });
  });
  var maxPool = 0;
  cols.forEach(function (c) { if (c.kind !== 'gap' && c.seg.skuPool.length > maxPool) maxPool = c.seg.skuPool.length; });
  var aoa = [], merges = [], styles = [];
  var r0 = cols.map(function () { return ''; });
  blockRanges.forEach(function (br) {
    r0[br.from] = br.ch.name;
    merges.push({ s: { r: 0, c: br.from }, e: { r: 0, c: br.to } });
  });
  aoa.push(r0);
  var r1 = cols.map(function () { return ''; });
  segRanges.forEach(function (sr) {
    r1[sr.from] = segInfoText(sr.seg);
    merges.push({ s: { r: 1, c: sr.from }, e: { r: 1, c: sr.to } });
  });
  aoa.push(r1);
  aoa.push(cols.map(function (c) { return c.kind === 'sku' ? 'SKU' : (c.kind === 'qty' ? '数量' : ''); }));
  for (var i = 0; i < maxPool; i++) {
    aoa.push(cols.map(function (c) {
      if (c.kind === 'sku') return i < c.seg.skuPool.length ? c.seg.skuPool[i].sku : '';
      if (c.kind === 'qty') return i < c.seg.skuPool.length ? c.seg.skuPool[i].count : '';
      return '';
    }));
  }
  var ownerBySeg = new Map();
  blocks.forEach(function (b) {
    b.segs.forEach(function (seg) { ownerBySeg.set(seg, b.ch); });
  });
  cols.forEach(function (c, ci) {
    if (c.kind === 'gap') {
      for (var r = 0; r < aoa.length; r++) styles.push({ r: r, c: ci, s: { border: {} } });
      return;
    }
    var fill = fillOf(ownerBySeg.get(c.seg).id);
    styles.push({ r: 0, c: ci, s: { fill: fill, font: { sz: 16, bold: true }, alignment: { horizontal: 'center', vertical: 'center', wrapText: true } } });
    styles.push({ r: 1, c: ci, s: { fill: fill, font: { sz: 16 }, alignment: { horizontal: 'center', vertical: 'center', wrapText: true } } });
    styles.push({ r: 2, c: ci, s: { fill: fill, font: { bold: true }, alignment: { horizontal: 'center', vertical: 'center' } } });
    for (var r2 = 3; r2 < aoa.length; r2++) styles.push({ r: r2, c: ci, s: { fill: fill, alignment: { horizontal: 'left', vertical: 'center' } } });
  });
  return {
    name: '分组结果SKU池',
    aoa: aoa, merges: merges, styles: styles,
    rows: [{ hpt: 28 }, { hpt: 92 }],
    cols: cols.map(function (c) { return { wch: c.kind === 'gap' ? 2 : (c.kind === 'qty' ? 8 : 20) }; })
  };
}

/* ---- 工作表三：波次表 ---- */
function sheetWaveTable(blocks, waveNos, scanMode) {
  // waveRefs 保留内部渠道、分段身份及行号用于回填；USPS-H/G 是独立渠道，
  // 波次表也必须显示各自的渠道标号，不能重新合并成 USPS。
  var header = ['渠道类型', '姓名', '波次号', '类型', '分发时间', 'SKU数量', '应拣单数', '应拣件数', '结束时间'];
  var aoa = [header.slice()], styles = [], waveRefs = [];
  for (var c = 0; c < 9; c++) styles.push({ r: 0, c: c, s: { font: { bold: true }, alignment: { horizontal: 'center', vertical: 'center' } } });
  var lastSection = null;
  blocks.forEach(function (b, bi) {
    if (scanMode && b.section && b.section !== lastSection) {
      var sr0 = aoa.length;
      var sectionRow = [b.section, '', '', '', '', '', '', '', ''];
      aoa.push(sectionRow);
      for (var sc0 = 0; sc0 < 9; sc0++) {
        styles.push({ r: sr0, c: sc0, s: { fill: { patternType: 'solid', fgColor: { rgb: 'FFF2F5FA' } }, font: { bold: true }, alignment: { horizontal: 'left', vertical: 'center' } } });
      }
      lastSection = b.section;
    }
    b.segs.forEach(function (seg) {
      var r = aoa.length;
      waveRefs.push({ channel: b.ch.id, seg_name: seg.name, row: r, kind: seg.kind });
      var waveNo = waveNos ? (waveNos.get(b.ch.id + '|' + seg.name) || '') : '';
      aoa.push([
        b.ch.name + KIND_SHORT[seg.kind], '', waveNo, KIND_TYPE[seg.kind], '',
        seg.skuCount, seg.orderCount, seg.pickQty, ''
      ]);
      /* 数据行按渠道着色，颜色与分组结果一致；表头/分隔行不填充 */
      var fill = fillOf(b.ch.id);
      for (var cc = 0; cc < 9; cc++) {
        var align = cc === 0 ? 'left' : (cc >= 5 && cc <= 7 ? 'center' : 'left');
        styles.push({ r: r, c: cc, s: { fill: fill, alignment: { horizontal: align, vertical: 'center' } } });
      }
    });
    if (bi < blocks.length - 1) {
      var sr = aoa.length;
      aoa.push(['---', '---', '---', '---', '---', '---', '---', '---', '---']);
      for (var sc = 0; sc < 9; sc++) {
        styles.push({ r: sr, c: sc, s: { alignment: { horizontal: 'center', vertical: 'center' } } });
      }
    }
  });
  return {
    name: '波次表',
    aoa: aoa, styles: styles, waveRefs: waveRefs,
    cols: [14, 12, 16, 11, 12, 10, 10, 10, 12].map(function (w) { return { wch: w }; }),
    autofilter: 'A1:I' + aoa.length
  };
}

/* ---- 工作表四：渠道统计 ---- */
function sheetChannelStats(channels, selected, segSelected, records) {
  var selChans = channels.filter(function (c) { return selected.has(c.id); });
  var recordByNo = new Map();
  (records || []).forEach(function (r) { recordByNo.set(r.orderNo, r); });
  // 按本次选中的分段重算，不能把“普通吸收前的源渠道总量”和“普通”重复计入。
  var effective = new Map();
  selChans.forEach(function (c) {
    var selectedSegs = c.segments.filter(function (seg) {
      return segSelected.has(c.id + '|' + seg.name);
    });
    var orderNos = new Set(), hotSkus = new Set(), paperSkus = new Set();
    var hotOrders = 0, paperOrders = 0;
    selectedSegs.forEach(function (seg) {
      seg.orderNos.forEach(function (no) { orderNos.add(no); });
      if (seg.kind === 'hot') {
        hotOrders += seg.orderCount;
        (seg.skuPool || []).forEach(function (it) { if (it && it.sku) hotSkus.add(it.sku); });
      } else if (seg.kind === 'paper') {
        paperOrders += seg.orderCount;
        (seg.skuPool || []).forEach(function (it) { if (it && it.sku) paperSkus.add(it.sku); });
      }
    });
    var single = 0, multi = 0, mix = 0;
    orderNos.forEach(function (no) {
      var record = recordByNo.get(no);
      var type = record && record.type;
      if (type === '单品单件') single++;
      else if (type === '单品多件') multi++;
      else mix++;
    });
    effective.set(c.id, {
      total: orderNos.size, singleCount: single, multiCount: multi, mixCount: mix,
      hotSkuCount: hotSkus.size, hotOrderCount: hotOrders,
      paperSkuCount: paperSkus.size, paperOrderCount: paperOrders
    });
  });
  var rows = [];
  function push(label, fn) {
    rows.push([label].concat(selChans.map(fn)));
  }
  push('订单总数', function (c) { return effective.get(c.id).total; });
  push('单品单件', function (c) { return effective.get(c.id).singleCount; });
  push('多件', function (c) { return effective.get(c.id).multiCount; });
  push('混件', function (c) { return effective.get(c.id).mixCount; });
  push('爆品线', function (c) { return c.params.hotLine; });
  push('爆品容量', function (c) { return c.params.capacity; });
  push('单件分段数', function (c) { return c.params.paperSegs; });
  push('多件分段数', function (c) { return c.params.multiSegs; });
  push('混件分段数', function (c) { return c.params.mixSegs; });
  push('混件吸收', function (c) { return c.params.absorb + '-' + ABSORB_NAMES[c.params.absorb]; });
  push('爆品SKU数', function (c) { return effective.get(c.id).hotSkuCount; });
  push('爆品订单数', function (c) { return effective.get(c.id).hotOrderCount; });
  push('非爆品SKU数', function (c) { return effective.get(c.id).paperSkuCount; });
  push('非爆品订单数', function (c) { return effective.get(c.id).paperOrderCount; });
  TYPE_ORDER.forEach(function (t) {
    var hasAny = selChans.some(function (c) {
      return c.byType[t].some(function (s) { return segSelected.has(c.id + '|' + s.name); });
    });
    if (!hasAny) return;
    push(TYPE_LABEL[t], function (c) {
      return c.byType[t].filter(function (s) { return segSelected.has(c.id + '|' + s.name); })
        .map(function (s) { return segDisplayName(s.name) + '（订单 ' + s.orderCount + '，SKU ' + s.skuCount + '）'; })
        .join('\n');
    });
  });
  var aoa = [['统计项目'].concat(selChans.map(function (c) { return c.name; }))].concat(rows);
  var styles = [];
  for (var cc = 0; cc < aoa[0].length; cc++) {
    styles.push({ r: 0, c: cc, s: { fill: { patternType: 'solid', fgColor: { rgb: 'FFF2F5FA' } }, font: { bold: true }, alignment: { horizontal: 'center', vertical: 'center' } } });
  }
  selChans.forEach(function (c, i) {
    var fill = fillOf(c.id);
    for (var r = 1; r < aoa.length; r++) {
      styles.push({ r: r, c: i + 1, s: { fill: fill, alignment: { horizontal: 'center', vertical: 'center', wrapText: true } } });
    }
  });
  for (var r2 = 1; r2 < aoa.length; r2++) {
    styles.push({ r: r2, c: 0, s: { font: { bold: true }, alignment: { horizontal: 'left', vertical: 'center' } } });
  }
  var widths = [{ wch: 12 }];
  selChans.forEach(function () { widths.push({ wch: 24 }); });
  return { name: '渠道统计', aoa: aoa, styles: styles, cols: widths };
}

/* ---- 工作表五：客户统计（仅统计本次实际导出的订单） ---- */
function buildCustomerStats(records, blocks, hasOrdinary) {
  // 仅统计实际导出的订单；客户身份由名称和代码共同确定，SKU 按客户全局去重。
  // 已知承运商保留原物流来源；未识别仅在普通视图计入普通，退化视图不伪造普通列。
  if (hasOrdinary === undefined) hasOrdinary = true;
  var selectedOrderNos = new Set();
  blocks.forEach(function (block) {
    block.segs.forEach(function (seg) {
      seg.orderNos.forEach(function (orderNo) { selectedOrderNos.add(orderNo); });
    });
  });
  var stats = new Map();
  var seenOrders = new Set();
  (records || []).forEach(function (record) {
    if (!selectedOrderNos.has(record.orderNo) || seenOrders.has(record.orderNo)) return;
    seenOrders.add(record.orderNo);
    var customer = splitCustomer(record.customer);
    var key = customer.name + '\u0001' + customer.code;
    var item = stats.get(key);
    if (!item) {
      item = {
        name: customer.name, code: customer.code,
        orderCount: 0, pickQty: 0, skuCount: 0,
        singleCount: 0, multiCount: 0, mixCount: 0,
        recognizedOrderCount: 0, channelCounts: {}, skuSet: new Set()
      };
      stats.set(key, item);
    }
    item.orderCount++;
    item.pickQty += parseQty(record.qty);
    (record.skus || []).forEach(function (sku) {
      sku = text(sku);
      if (sku !== '') item.skuSet.add(sku);
    });
    if (record.type === '单品单件') item.singleCount++;
    else if (record.type === '单品多件') item.multiCount++;
    else item.mixCount++;
    var channelId = text(record.channelId);
    if (channelId === '未识别' && hasOrdinary) channelId = '普通';
    if (channelId !== '' && channelId !== '未识别') {
      item.recognizedOrderCount++;
      item.channelCounts[channelId] = (item.channelCounts[channelId] || 0) + 1;
    }
  });
  var out = Array.from(stats.values());
  out.forEach(function (item) {
    item.skuCount = item.skuSet.size;
    delete item.skuSet;
  });
  return out.sort(function (a, b) {
    return b.orderCount - a.orderCount ||
      a.name.localeCompare(b.name, 'zh') || a.code.localeCompare(b.code, 'zh');
  });
}
function customerChannelIds(stats, uspsSplit, hasOrdinary) {
  /* 固定列保证同一视图结构一致；退化视图不保留空的普通列。 */
  if (hasOrdinary === undefined) hasOrdinary = true;
  var split = uspsSplit || stats.some(function (item) { return Object.keys(item.channelCounts || {}).some(function (id) { return /^USPS-[HG]$/.test(id); }); });
  var fixed = uspsChannelList(FIXED_CHANNEL_ORDER, split);
  if (!hasOrdinary) fixed = fixed.filter(function (id) { return id !== '普通'; });
  var ids = new Set(fixed);
  stats.forEach(function (item) {
    Object.keys(item.channelCounts || {}).forEach(function (id) {
      if (id !== '未识别') ids.add(id);
    });
  });
  var rank = new Map();
  fixed.forEach(function (id, i) { rank.set(id, i); });
  return Array.from(ids).sort(function (a, b) {
    var ar = rank.has(a) ? rank.get(a) : Infinity;
    var br = rank.has(b) ? rank.get(b) : Infinity;
    return ar - br || a.localeCompare(b, 'zh');
  });
}
function sheetCustomerStats(records, blocks, uspsSplit, hasOrdinary) {
  var stats = buildCustomerStats(records, blocks, hasOrdinary);
  var channelIds = customerChannelIds(stats, uspsSplit, hasOrdinary);
  var header = ['客户名称', '客户代码', '订单总量', '拣货总件数', 'SKU激活数量', '单件', '多件', '混件'];
  channelIds.forEach(function (id) { header.push(id + '订单', id + '占比'); });
  var aoa = [header];
  stats.forEach(function (item) {
    var row = [
      item.name, item.code, item.orderCount, item.pickQty,
      item.skuCount, item.singleCount, item.multiCount, item.mixCount
    ];
    channelIds.forEach(function (id) {
      var count = item.channelCounts[id] || 0;
      row.push(count, item.recognizedOrderCount ? count / item.recognizedOrderCount : 0);
    });
    aoa.push(row);
  });
  var styles = [];
  for (var c = 0; c < 8; c++) {
    styles.push({
      r: 0, c: c,
      s: {
        fill: { patternType: 'solid', fgColor: { rgb: 'FFDDEBFA' } },
        font: { bold: true },
        alignment: { horizontal: 'center', vertical: 'center' }
      }
    });
  }
  channelIds.forEach(function (id, i) {
    var fill = fillOf(id);
    for (var offset = 0; offset < 2; offset++) {
      styles.push({
        r: 0, c: 8 + i * 2 + offset,
        s: { fill: fill, font: { bold: true }, alignment: { horizontal: 'center', vertical: 'center' } }
      });
    }
  });
  for (var r = 1; r < aoa.length; r++) {
    var rowFill = r % 2 === 0 ? { patternType: 'solid', fgColor: { rgb: 'FFF6F9FD' } } : null;
    for (var c2 = 0; c2 < aoa[r].length; c2++) {
      var style = { alignment: { horizontal: c2 < 2 ? 'left' : 'center', vertical: 'center' } };
      if (c2 >= 9 && (c2 - 9) % 2 === 0) style.numFmt = '0.0%';
      if (rowFill) style.fill = rowFill;
      styles.push({ r: r, c: c2, s: style });
    }
  }
  var widths = [28, 18, 12, 14, 14, 10, 10, 10];
  channelIds.forEach(function () { widths.push(12, 11); });
  return {
    name: '客户统计', aoa: aoa, styles: styles,
    cols: widths.map(function (w) { return { wch: w }; }),
    autofilter: 'A1:' + colName(header.length - 1) + Math.max(1, aoa.length),
    freezeRows: 1, freezeCols: 2
  };
}

/* ---- 工作表六/七/八 骨架 ---- */
function seqSheetBase(name, selChans, colCount, headers) {
  var cols = [], blockRanges = [];
  selChans.forEach(function (ch) {
    var from = cols.length;
    for (var i = 0; i < colCount; i++) cols.push({ ch: ch });
    blockRanges.push({ ch: ch, from: from, to: cols.length - 1 });
  });
  var aoa = [], merges = [], styles = [];
  var r0 = cols.map(function () { return ''; });
  blockRanges.forEach(function (br) {
    r0[br.from] = br.ch.name;
    merges.push({ s: { r: 0, c: br.from }, e: { r: 0, c: br.to } });
  });
  aoa.push(r0);
  var r1 = [];
  selChans.forEach(function () { r1 = r1.concat(headers); });
  aoa.push(r1);
  cols.forEach(function (c, ci) {
    var fill = fillOf(c.ch.id);
    styles.push({ r: 0, c: ci, s: { fill: fill, font: { bold: true }, alignment: { horizontal: 'center', vertical: 'center' } } });
    styles.push({ r: 1, c: ci, s: { fill: fill, font: { bold: true }, alignment: { horizontal: 'center', vertical: 'center' } } });
  });
  function addRows(rowsByCh) {
    var maxRows = 0;
    rowsByCh.forEach(function (rows) { if (rows.length > maxRows) maxRows = rows.length; });
    for (var i = 0; i < maxRows; i++) {
      var row = [];
      rowsByCh.forEach(function (rows) {
        row = row.concat(rows[i] || new Array(colCount).fill(''));
      });
      aoa.push(row);
    }
    var colFills = cols.map(function (c) { return fillOf(c.ch.id); });
    for (var r = 2; r < aoa.length; r++) {
      for (var cc = 0; cc < cols.length; cc++) {
        styles.push({ r: r, c: cc, s: { fill: colFills[cc], alignment: { horizontal: 'center', vertical: 'center', wrapText: true } } });
      }
    }
  }
  return { name: name, aoa: aoa, merges: merges, styles: styles, addRows: addRows };
}

/* ---- 工作表六：单件SKU序列 ---- */
function sheetSingleSeq(channels, selected, segSelected) {
  var selChans = channels.filter(function (c) { return selected.has(c.id); });
  var sheet = seqSheetBase('单件SKU序列', selChans, 5, ['排序', 'SKU', '出现数量', '分段', '分段总订单数']);
  var rowsByCh = selChans.map(function (ch) {
    var rows = [], rank = 1;
    var selectedSegments = ch.segments.filter(function (seg) { return segSelected.has(ch.id + '|' + seg.name); });
    var orderSegment = new Map();
    selectedSegments.forEach(function (seg) {
      seg.orderNos.forEach(function (no) { orderSegment.set(no, seg.name); });
    });
    ch.singleSeq.forEach(function (it) {
      // 只统计原始单件订单与最终选中段的交集，不能混入同 SKU 的多件/混件。
      var counts = new Map();
      it.orderNos.forEach(function (no) {
        var name = orderSegment.get(no);
        if (name) counts.set(name, (counts.get(name) || 0) + 1);
      });
      selectedSegments.forEach(function (seg) {
        var count = counts.get(seg.name);
        if (count) rows.push([rank++, it.sku, count, segDisplayName(seg.name), seg.orderCount]);
      });
    });
    return rows;
  });
  sheet.addRows(rowsByCh);
  sheet.cols = [{ wch: 6 }, { wch: 24 }, { wch: 10 }, { wch: 16 }, { wch: 14 }];
  return sheet;
}

/* ---- 工作表七：多件SKU序列 ---- */
function sheetMultiSeq(channels, selected, segSelected) {
  var selChans = channels.filter(function (c) { return selected.has(c.id); });
  var sheet = seqSheetBase('多件SKU序列', selChans, 3, ['排序', 'SKU', '订单数量']);
  var rowsByCh = selChans.map(function (ch) {
    var rows = [], rank = 1;
    ch.multiSeq.forEach(function (it) {
      var segName = ch.multiSegMap.get(it.sku);
      if (!segName) return;
      if (!segSelected.has(ch.id + '|' + segName)) return;
      rows.push([rank++, it.sku, it.count]);
    });
    return rows;
  });
  sheet.addRows(rowsByCh);
  sheet.cols = [{ wch: 6 }, { wch: 24 }, { wch: 10 }];
  return sheet;
}

/* ---- 工作表八：混件SKU序列 ---- */
function sheetMixSeq(channels, selected, segSelected) {
  var selChans = channels.filter(function (c) { return selected.has(c.id); });
  var sheet = seqSheetBase('混件SKU序列', selChans, 3, ['排序', 'SKU集合', '订单数量']);
  var rowsByCh = selChans.map(function (ch) {
    var rows = [];
    var included = ch.mixSeq.filter(function (g) {
      var sn = ch.rawGroupSegMap.get(g);
      return sn && segSelected.has(ch.id + '|' + sn);
    });
    var extras = (ch.mixSeqExtra || []).filter(function (it) {
      return segSelected.has(ch.id + '|' + it.segName);
    });
    if (included.length || extras.length) {
      var union = [];
      var uSet = new Set();
      included.forEach(function (g) { g.set.forEach(function (sk) { uSet.add(sk); }); });
      extras.forEach(function (it) { uSet.add(it.sku); });
      union = Array.from(uSet).sort(function (a, b) { return a.localeCompare(b, 'zh'); });
      rows.push([0, union.join('\n'), '']);
      included.forEach(function (g, i) { rows.push([i + 1, g.set.join('\n'), g.count]); });
      extras.forEach(function (it, i) { rows.push([included.length + i + 1, it.sku, it.count]); });
    }
    return rows;
  });
  sheet.addRows(rowsByCh);
  sheet.cols = [{ wch: 6 }, { wch: 40 }, { wch: 10 }];
  return sheet;
}

/* ---- 工作表九：分类SKU序列 ---- */
function sheetClassSeq(classSeq) {
  var sheet = seqSheetBase('分类SKU序列', classSeq, 3, ['排序', 'SKU', '出现数量']);
  var rowsByCh = classSeq.map(function (cls) {
    return cls.seq.map(function (it, i) { return [i + 1, it.sku, it.count]; });
  });
  sheet.addRows(rowsByCh);
  sheet.cols = [{ wch: 6 }, { wch: 24 }, { wch: 10 }];
  return sheet;
}

/* ---- 扫描优先：波次表上下分区 ---- */
function scanWaveBlocks(blocks) {
  var upper = [], lower = [];
  blocks.forEach(function (b) {
    var u = b.segs.filter(function (seg) { return seg.kind === 'paper' || seg.kind === 'mix'; });
    var l = b.segs.filter(function (seg) { return seg.kind === 'hot' || seg.kind === 'multi'; });
    if (u.length) upper.push({ ch: b.ch, segs: u, section: '单件 + 混件（扫描优先）' });
    if (l.length) lower.push({ ch: b.ch, segs: l, section: '爆品 + 多件（扫描优先）' });
  });
  return upper.concat(lower);
}

/* ---- 汇总导出数据 ---- */
function buildExport(analysis, exportState) {
  // 返回工作表规格而不是立即下载。提交任务时会深拷贝此结果作为不可变计划，
  // 后续即使用户修改页面，也只能向原计划的 waveRefs 回填已确认波次。
  var selected = exportState.channelSelected;
  var segSelected = exportState.segSelected;
  var blocks = collectBlocks(analysis.channels, selected, segSelected);
  if (!blocks.length) return null;
  var scanMode = exportState.generationMode === 'scan';
  var waveBlocks = scanMode ? scanWaveBlocks(blocks) : blocks;
  var sheets = [
    sheetGroupResult(blocks),
    sheetGroupSkuPool(blocks),
    sheetWaveTable(waveBlocks, exportState.waveNos || null, scanMode),
    sheetChannelStats(analysis.channels, selected, segSelected, analysis.records),
    sheetCustomerStats(analysis.records || [], blocks, analysis.uspsSplit,
      analysis.channels.some(function (ch) { return ch.id === '普通'; })),
    sheetSingleSeq(analysis.channels, selected, segSelected),
    sheetMultiSeq(analysis.channels, selected, segSelected),
    sheetMixSeq(analysis.channels, selected, segSelected),
    sheetClassSeq(analysis.classSeq)
  ];
  var d = new Date();
  var ymd = '' + d.getFullYear() +
    String(d.getMonth() + 1).padStart(2, '0') +
    String(d.getDate()).padStart(2, '0');
  return { sheets: sheets, filename: '波次规划' + ymd + '.xlsx' };
}

/* ---- 工作簿写出：自建 OOXML + STORE ZIP（全量样式支持） ---- */
function sanitizeSheetName(name) {
  var n = String(name).replace(/[\[\]\*\/\\\?:]/g, ' ').trim();
  return n.length > 31 ? n.slice(0, 31) : n;
}
function xmlEsc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/\r/g, '').replace(/\n/g, '&#10;');
}
var CRC_TABLE = (function () {
  var t = new Uint32Array(256);
  for (var n = 0; n < 256; n++) {
    var c = n;
    for (var k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(u8) {
  var crc = 0xFFFFFFFF;
  for (var i = 0; i < u8.length; i++) crc = (crc >>> 8) ^ CRC_TABLE[(crc ^ u8[i]) & 0xFF];
  return (crc ^ 0xFFFFFFFF) >>> 0;
}
function rawDeflate(u8) {
  // SheetJS（已随包内置）提供同步 raw Deflate（RFC 1951），可直接用于 ZIP method 8。
  // 不依赖浏览器 CompressionStream，离线 HTML 与 Node 测试保持同步导出。
  try {
    var utils = typeof XLSX !== 'undefined' && XLSX && XLSX.CFB && XLSX.CFB.utils;
    var fn = utils && utils._deflateRaw;
    if (typeof fn !== 'function') return null;
    var out = fn(u8);
    return out && out.length ? out : null;
  } catch (e) {
    return null;
  }
}
function zipPackage(files) {
  // 使用 ZIP Deflate（method 8）封装 OOXML；不支持 raw Deflate 时逐条目回退 STORE。
  // CRC、压缩/未压缩长度和偏移均按 UTF-8 字节计算，不能用 JS 字符串长度替代。
  var enc = new TextEncoder();
  var parts = [], offset = 0, central = [];
  function pushU16(v) { var b = new Uint8Array(2); b[0] = v & 255; b[1] = (v >>> 8) & 255; parts.push(b); offset += 2; }
  function pushU32(v) { var b = new Uint8Array(4); b[0] = v & 255; b[1] = (v >>> 8) & 255; b[2] = (v >>> 16) & 255; b[3] = (v >>> 24) & 255; parts.push(b); offset += 4; }
  files.forEach(function (f) {
    var nameB = enc.encode(f.name);
    var crc = crc32(f.data);
    var compressed = rawDeflate(f.data);
    var method = compressed ? 8 : 0;
    var payload = compressed || f.data;
    var localOff = offset;
    pushU32(0x04034b50); pushU16(20); pushU16(0x0800); pushU16(method); pushU16(0); pushU16(0);
    pushU32(crc); pushU32(payload.length); pushU32(f.data.length);
    pushU16(nameB.length); pushU16(0);
    parts.push(nameB); offset += nameB.length;
    parts.push(payload); offset += payload.length;
    central.push({ nameB: nameB, crc: crc, size: f.data.length, compSize: payload.length, method: method, off: localOff });
  });
  var cdStart = offset;
  central.forEach(function (c) {
    pushU32(0x02014b50); pushU16(20); pushU16(20); pushU16(0x0800); pushU16(c.method); pushU16(0); pushU16(0);
    pushU32(c.crc); pushU32(c.compSize); pushU32(c.size);
    pushU16(c.nameB.length); pushU16(0); pushU16(0); pushU16(0); pushU16(0);
    pushU32(0); pushU32(c.off);
    parts.push(c.nameB); offset += c.nameB.length;
  });
  var cdSize = offset - cdStart;
  pushU32(0x06054b50); pushU16(0); pushU16(0);
  pushU16(central.length); pushU16(central.length);
  pushU32(cdSize); pushU32(cdStart); pushU16(0);
  var out = new Uint8Array(offset), p = 0;
  parts.forEach(function (b) { out.set(b, p); p += b.length; });
  return out;
}
function colName(n) {
  var s = '';
  n++;
  while (n > 0) { var m = (n - 1) % 26; s = String.fromCharCode(65 + m) + s; n = Math.floor((n - 1) / 26); }
  return s;
}

/* 样式注册表：字体 / 填充 / 边框 / XF */
function StyleRegistry() {
  this.numFmts = [];
  this.numFmtKeys = new Map();
  this.fonts = ['<font><sz val="12"/><name val="Calibri"/><family val="2"/></font>'];
  this.fontKeys = new Map([['12,0', 0]]);
  this.fills = ['<fill><patternFill patternType="none"/></fill>', '<fill><patternFill patternType="gray125"/></fill>'];
  this.fillKeys = new Map();
  this.borders = [
    /* 索引 0 必须是空边框（WPS/Excel 约定：0 = 无边框）；细线边框从索引 1 起 */
    '<border><left/><right/><top/><bottom/><diagonal/></border>',
    '<border><left style="thin"/><right style="thin"/><top style="thin"/><bottom style="thin"/><diagonal/></border>'
  ];
  this.xfs = ['<xf numFmtId="0" fontId="0" fillId="0" borderId="1" xfId="0" applyBorder="1"/>'];
  this.xfKeys = new Map();
}
StyleRegistry.prototype.numFmtId = function (code) {
  code = String(code == null ? '' : code);
  if (!code) return 0;
  if (this.numFmtKeys.has(code)) return this.numFmtKeys.get(code);
  var id = 164 + this.numFmts.length;
  this.numFmts.push('<numFmt numFmtId="' + id + '" formatCode="' + xmlEsc(code) + '"/>');
  this.numFmtKeys.set(code, id);
  return id;
};
StyleRegistry.prototype.fontId = function (f) {
  var sz = (f && f.sz) || 12;
  var bold = f && f.bold ? 1 : 0;
  var key = sz + ',' + bold;
  if (this.fontKeys.has(key)) return this.fontKeys.get(key);
  var id = this.fonts.length;
  this.fonts.push('<font>' + (bold ? '<b/>' : '') + '<sz val="' + sz + '"/><name val="Calibri"/><family val="2"/></font>');
  this.fontKeys.set(key, id);
  return id;
};
StyleRegistry.prototype.fillId = function (fill) {
  var rgb = fill && fill.fgColor && fill.fgColor.rgb ? String(fill.fgColor.rgb).replace('#', '').toUpperCase() : '';
  if (!rgb) return 0;
  if (this.fillKeys.has(rgb)) return this.fillKeys.get(rgb);
  var id = this.fills.length;
  this.fills.push('<fill><patternFill patternType="solid"><fgColor rgb="' + rgb + '"/><bgColor indexed="64"/></patternFill></fill>');
  this.fillKeys.set(rgb, id);
  return id;
};
StyleRegistry.prototype.borderId = function (s) {
  if (!s || !s.border) return 1; /* 默认细线 */
  var b = s.border;
  return (b.top || b.bottom || b.left || b.right) ? 1 : 0; /* 空边框(间隔列) → 0 */
};
StyleRegistry.prototype.xfId = function (s) {
  var numFmtId = this.numFmtId(s && s.numFmt);
  var fontId = s && s.font ? this.fontId(s.font) : 0;
  var fillId = s && s.fill ? this.fillId(s.fill) : 0;
  var borderId = this.borderId(s);
  var al = s && s.alignment ? s.alignment : null;
  var h = al && al.horizontal ? al.horizontal : '';
  var v = al && al.vertical ? al.vertical : '';
  var w = al && al.wrapText ? '1' : '';
  var key = numFmtId + ',' + fontId + ',' + fillId + ',' + borderId + ',' + h + '|' + v + '|' + w;
  if (this.xfKeys.has(key)) return this.xfKeys.get(key);
  var id = this.xfs.length;
  var attrs = 'numFmtId="' + numFmtId + '" fontId="' + fontId + '" fillId="' + fillId + '" borderId="' + borderId + '" xfId="0"';
  if (numFmtId) attrs += ' applyNumberFormat="1"';
  if (fontId) attrs += ' applyFont="1"';
  if (fillId) attrs += ' applyFill="1"';
  attrs += ' applyBorder="1"';
  if (h || v || w) {
    attrs += ' applyAlignment="1"';
    var aAttrs = '';
    if (h) aAttrs += ' horizontal="' + h + '"';
    if (v) aAttrs += ' vertical="' + v + '"';
    if (w) aAttrs += ' wrapText="1"';
    this.xfs.push('<xf ' + attrs + '><alignment' + aAttrs + '/></xf>');
  } else {
    this.xfs.push('<xf ' + attrs + '/>');
  }
  this.xfKeys.set(key, id);
  return id;
};
StyleRegistry.prototype.registerSheet = function (spec) {
  var nRows = spec.aoa.length;
  var nCols = 0;
  spec.aoa.forEach(function (r) { if (r.length > nCols) nCols = r.length; });
  var grid = new Uint32Array(nRows * nCols);
  (spec.styles || []).forEach(function (st) {
    if (st.r < nRows && st.c < nCols) grid[st.r * nCols + st.c] = this.xfId(st.s);
  }, this);
  return { grid: grid, nCols: nCols, nRows: nRows };
};
StyleRegistry.prototype.stylesXml = function () {
  var o = ['<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
    '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">',
    (this.numFmts.length ? '<numFmts count="' + this.numFmts.length + '">' + this.numFmts.join('') + '</numFmts>' : ''),
    '<fonts count="' + this.fonts.length + '">' + this.fonts.join('') + '</fonts>',
    '<fills count="' + this.fills.length + '">' + this.fills.join('') + '</fills>',
    '<borders count="' + this.borders.length + '">' + this.borders.join('') + '</borders>',
    '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="1"/></cellStyleXfs>',
    '<cellXfs count="' + this.xfs.length + '">' + this.xfs.join('') + '</cellXfs>',
    '<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>',
    '<dxfs count="0"/>',
    '<tableStyles count="0" defaultTableStyle="TableStyleMedium9" defaultPivotStyle="PivotStyleMedium4"/>',
    '</styleSheet>'];
  return o.join('');
};

/* 内联字符串（t="str"，与参照文件的写出格式一致，兼容 WPS 渲染） */
function strEsc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function sheetToXml(spec, reg) {
  // reg 是本表已注册的样式网格（grid/nRows/nCols），不是 StyleRegistry 本体。
  // 网格中的样式 ID 来自跨表共享注册表；先收集所有表，再输出最终 styles.xml。
  var aoa = spec.aoa;
  var out = ['<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
    '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'];
  out.push('<dimension ref="A1:' + colName(reg.nCols - 1) + reg.nRows + '"/>');
  var freezeRows = Math.max(0, Number(spec.freezeRows) || 0);
  var freezeCols = Math.max(0, Number(spec.freezeCols) || 0);
  if (freezeRows || freezeCols) {
    var pane = freezeRows && freezeCols ? 'bottomRight' : (freezeRows ? 'bottomLeft' : 'topRight');
    var paneAttrs = '';
    if (freezeCols) paneAttrs += ' xSplit="' + freezeCols + '"';
    if (freezeRows) paneAttrs += ' ySplit="' + freezeRows + '"';
    paneAttrs += ' topLeftCell="' + colName(freezeCols) + (freezeRows + 1) + '" activePane="' + pane + '" state="frozen"';
    out.push('<sheetViews><sheetView workbookViewId="0"><pane' + paneAttrs + '/></sheetView></sheetViews>');
  } else {
    out.push('<sheetViews><sheetView workbookViewId="0"/></sheetViews>');
  }
  out.push('<sheetFormatPr defaultRowHeight="15"/>');
  if (spec.cols && spec.cols.length) {
    out.push('<cols>');
    for (var c = 0; c < reg.nCols; c++) {
      var w = (spec.cols[c] && spec.cols[c].wch) || 9;
      out.push('<col min="' + (c + 1) + '" max="' + (c + 1) + '" width="' + w + '" customWidth="1"/>');
    }
    out.push('</cols>');
  }
  out.push('<sheetData>');
  for (var r = 0; r < reg.nRows; r++) {
    var ht = spec.rows && spec.rows[r] && spec.rows[r].hpt;
    out.push('<row r="' + (r + 1) + '"' + (ht ? ' ht="' + ht + '" customHeight="1"' : '') + '>');
    var rowArr = aoa[r] || [];
    for (var cc = 0; cc < reg.nCols; cc++) {
      var v = rowArr[cc];
      var addr = colName(cc) + (r + 1);
      var xi = reg.grid[r * reg.nCols + cc];
      if (typeof v === 'number' && isFinite(v)) {
        out.push('<c r="' + addr + '" s="' + xi + '"><v>' + v + '</v></c>');
      } else if (v != null && v !== '') {
        out.push('<c r="' + addr + '" s="' + xi + '" t="str" xml:space="preserve"><v xml:space="preserve">' + strEsc(v) + '</v></c>');
      } else {
        out.push('<c r="' + addr + '" s="' + xi + '" t="str"><v></v></c>');
      }
    }
    out.push('</row>');
  }
  out.push('</sheetData>');
  if (spec.autofilter) out.push('<autoFilter ref="' + spec.autofilter + '"/>');
  if (spec.merges && spec.merges.length) {
    out.push('<mergeCells count="' + spec.merges.length + '">');
    spec.merges.forEach(function (m) {
      out.push('<mergeCell ref="' + colName(m.s.c) + (m.s.r + 1) + ':' + colName(m.e.c) + (m.e.r + 1) + '"/>');
    });
    out.push('</mergeCells>');
  }
  out.push('</worksheet>');
  return out.join('');
}

var THEME1_XML = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
'<a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" name="Office">' +
'<a:themeElements><a:clrScheme name="Office">' +
'<a:dk1><a:sysClr val="windowText" lastClr="000000"/></a:dk1>' +
'<a:lt1><a:sysClr val="window" lastClr="FFFFFF"/></a:lt1>' +
'<a:dk2><a:srgbClr val="44546A"/></a:dk2><a:lt2><a:srgbClr val="E7E6E6"/></a:lt2>' +
'<a:accent1><a:srgbClr val="4472C4"/></a:accent1><a:accent2><a:srgbClr val="ED7D31"/></a:accent2>' +
'<a:accent3><a:srgbClr val="A5A5A5"/></a:accent3><a:accent4><a:srgbClr val="FFC000"/></a:accent4>' +
'<a:accent5><a:srgbClr val="5B9BD5"/></a:accent5><a:accent6><a:srgbClr val="70AD47"/></a:accent6>' +
'<a:hlink><a:srgbClr val="0563C1"/></a:hlink><a:folHlink><a:srgbClr val="954F72"/></a:folHlink>' +
'</a:clrScheme><a:fontScheme name="Office">' +
'<a:majorFont><a:latin typeface="等线 Light"/><a:ea typeface=""/><a:cs typeface=""/></a:majorFont>' +
'<a:minorFont><a:latin typeface="等线"/><a:ea typeface=""/><a:cs typeface=""/></a:minorFont>' +
'</a:fontScheme><a:fmtScheme name="Office">' +
'<a:fillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill>' +
'<a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:fillStyleLst>' +
'<a:lnStyleLst><a:ln w="6350" cap="flat" cmpd="sng" algn="ctr"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:prstDash val="solid"/></a:ln>' +
'<a:ln w="12700" cap="flat" cmpd="sng" algn="ctr"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:prstDash val="solid"/></a:ln>' +
'<a:ln w="19050" cap="flat" cmpd="sng" algn="ctr"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:prstDash val="solid"/></a:ln></a:lnStyleLst>' +
'<a:effectStyleLst><a:effectStyle><a:effectLst/></a:effectStyle><a:effectStyle><a:effectLst/></a:effectStyle><a:effectStyle><a:effectLst/></a:effectStyle></a:effectStyleLst>' +
'<a:bgFillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill>' +
'<a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:bgFillStyleLst>' +
'</a:fmtScheme></a:themeElements><a:objectDefaults/><a:extraClrSchemeLst/></a:theme>';

function contentTypesXml(nSheets) {
  var o = ['<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">',
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>',
    '<Default Extension="xml" ContentType="application/xml"/>',
    '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>',
    '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>',
    '<Override PartName="/xl/theme/theme1.xml" ContentType="application/vnd.openxmlformats-officedocument.theme+xml"/>',
    '<Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>',
    '<Override PartName="/docProps/app.xml" ContentType="application/vnd.openxmlformats-officedocument.extended-properties+xml"/>'];
  for (var i = 1; i <= nSheets; i++) {
    o.push('<Override PartName="/xl/worksheets/sheet' + i + '.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>');
  }
  o.push('</Types>');
  return o.join('');
}
function rootRelsXml() {
  return '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>' +
    '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/>' +
    '<Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/extended-properties" Target="docProps/app.xml"/>' +
    '</Relationships>';
}
function workbookXml(sheets) {
  var o = ['<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
    '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">',
    '<fileVersion appName="xl" lastEdited="6" lowestEdited="6" rupBuild="14420"/>',
    '<workbookPr defaultThemeVersion="166925"/>',
    '<bookViews><workbookView xWindow="0" yWindow="0" windowWidth="24000" windowHeight="12000"/></bookViews>',
    '<sheets>'];
  sheets.forEach(function (s, i) {
    o.push('<sheet name="' + xmlEsc(sanitizeSheetName(s.name)) + '" sheetId="' + (i + 1) + '" r:id="rId' + (i + 1) + '"/>');
  });
  o.push('</sheets><calcPr calcId="171027"/></workbook>');
  return o.join('');
}
function workbookRelsXml(nSheets) {
  var o = ['<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'];
  for (var i = 1; i <= nSheets; i++) {
    o.push('<Relationship Id="rId' + i + '" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet' + i + '.xml"/>');
  }
  o.push('<Relationship Id="rId' + (nSheets + 1) + '" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>');
  o.push('<Relationship Id="rId' + (nSheets + 2) + '" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/theme" Target="theme/theme1.xml"/>');
  o.push('</Relationships>');
  return o.join('');
}
function corePropsXml() {
  var now = new Date().toISOString();
  return '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" ' +
    'xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" ' +
    'xmlns:dcmitype="http://purl.org/dc/dcmitype/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">' +
    '<dc:creator>波次规划工具</dc:creator><cp:lastModifiedBy>波次规划工具</cp:lastModifiedBy>' +
    '<dcterms:created xsi:type="dcterms:W3CDTF">' + now + '</dcterms:created>' +
    '<dcterms:modified xsi:type="dcterms:W3CDTF">' + now + '</dcterms:modified>' +
    '</cp:coreProperties>';
}
function appPropsXml(sheets) {
  var o = ['<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
    '<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties" ' +
    'xmlns:vt="http://schemas.openxmlformats.org/officeDocument/2006/docPropsVTypes">',
    '<Application>波次规划工具</Application><DocSecurity>0</DocSecurity><ScaleCrop>false</ScaleCrop>',
    '<HeadingPairs><vt:vector size="2" baseType="variant"><vt:variant><vt:lpstr>工作表</vt:lpstr></vt:variant>' +
    '<vt:variant><vt:i4>' + sheets.length + '</vt:i4></vt:variant></vt:vector></HeadingPairs>',
    '<TitlesOfParts><vt:vector size="' + sheets.length + '" baseType="lpstr">'];
  sheets.forEach(function (s) { o.push('<vt:lpstr>' + xmlEsc(sanitizeSheetName(s.name)) + '</vt:lpstr>'); });
  o.push('</vt:vector></TitlesOfParts>');
  o.push('<Company></Company><LinksUpToDate>false</LinksUpToDate><SharedDoc>false</SharedDoc>' +
    '<HyperlinksChanged>false</HyperlinksChanged><AppVersion>16.0300</AppVersion></Properties>');
  return o.join('');
}

function buildXlsxBuffer(sheets) {
  var enc = new TextEncoder();
  var reg = new StyleRegistry();
  var files = [];
  var sheetParts = sheets.map(function (spec, i) {
    var grid = reg.registerSheet(spec);
    return { name: 'xl/worksheets/sheet' + (i + 1) + '.xml', data: enc.encode(sheetToXml(spec, grid)) };
  });
  files.push({ name: '[Content_Types].xml', data: enc.encode(contentTypesXml(sheets.length)) });
  files.push({ name: '_rels/.rels', data: enc.encode(rootRelsXml()) });
  files.push({ name: 'docProps/core.xml', data: enc.encode(corePropsXml()) });
  files.push({ name: 'docProps/app.xml', data: enc.encode(appPropsXml(sheets)) });
  files.push({ name: 'xl/workbook.xml', data: enc.encode(workbookXml(sheets)) });
  files.push({ name: 'xl/_rels/workbook.xml.rels', data: enc.encode(workbookRelsXml(sheets.length)) });
  files.push({ name: 'xl/styles.xml', data: enc.encode(reg.stylesXml()) });
  files.push({ name: 'xl/theme/theme1.xml', data: enc.encode(THEME1_XML) });
  sheetParts.forEach(function (f) { files.push(f); });
  return zipPackage(files);
}
function downloadWorkbook(exportData) {
  var u8 = buildXlsxBuffer(exportData.sheets);
  var blob = new Blob([u8], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
  var url = URL.createObjectURL(blob);
  /* 保活：防止大 blob 在下载完成前被垃圾回收导致下载被取消 */
  var keep = (window.__dshBlobKeep = window.__dshBlobKeep || []);
  keep.push({ url: url, blob: blob });
  while (keep.length > 5) {
    var old = keep.shift();
    URL.revokeObjectURL(old.url);
  }
  var a = document.createElement('a');
  a.href = url;
  a.download = exportData.filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  return exportData.filename;
}

/* ---------- Node 测试钩子 ---------- */
if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    uspsType: uspsType, applyUspsSubdivision: applyUspsSubdivision, USPS_H_STCS: USPS_H_STCS,
    parseQty: parseQty, locateSheet: locateSheet, mapHeaders: mapHeaders,
    buildRecords: buildRecords, applyLocationDetails: applyLocationDetails, trackingChannel: trackingChannel,
    linearPartition: linearPartition, analyzeChannel: analyzeChannel,
    analyze: analyze, buildExport: buildExport, buildXlsxBuffer: buildXlsxBuffer,
    splitCustomer: splitCustomer, buildCustomerStats: buildCustomerStats,
    customerChannelIds: customerChannelIds,
    selectedOrderCountForChannel: selectedOrderCountForChannel,
    selectedOrderCount: selectedOrderCount,
    selectedSkuCount: selectedSkuCount,
    residentChannels: residentChannels,
    channelEnabledByDefault: channelEnabledByDefault,
    collectOrdinaryAbsorbedOrderNos: collectOrdinaryAbsorbedOrderNos,
    buildOrdinaryEvolvedAnalysis: buildOrdinaryEvolvedAnalysis,
    sortByDefault: sortByDefault,
    sortByFixed: sortByFixed,
    sortChannelsForDisplay: sortChannelsForDisplay,
    FIXED_CHANNEL_ORDER: FIXED_CHANNEL_ORDER,
    FIXED_MERGED_ORDER: FIXED_MERGED_ORDER,
    splitOversizedHotSegments: splitOversizedHotSegments,
    HOT_SINGLE_SKU_SPLIT_LIMIT: HOT_SINGLE_SKU_SPLIT_LIMIT,
    DEFAULT_UNIFIED: DEFAULT_UNIFIED,
    /* 测试与界面共用的展示映射（避免多份拷贝） */
    ABSORB_NAMES: ABSORB_NAMES, TYPE_LABEL: TYPE_LABEL,
    KIND_SHORT: KIND_SHORT, KIND_TYPE: KIND_TYPE,
    segDisplayName: segDisplayName
  };
}
