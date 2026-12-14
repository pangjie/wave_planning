/* 核心逻辑回归测试（Node） */
'use strict';
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
global.XLSX = require(path.join(__dirname, 'vendor', 'xlsx.full.min.js'));
const C = require(path.join(__dirname, 'core.js'));

/* ---- 1. 线性分段 vs 暴力 DP ---- */
function brutePartition(items, k) {
  const n = items.length;
  const jmax = Math.min(k, n);
  const w = items.map(x => x.count);
  const pref = [0]; for (let i = 0; i < n; i++) pref.push(pref[i] + w[i]);
  const dp = Array.from({ length: n + 1 }, () => Array(jmax + 1).fill(Infinity));
  dp[0][0] = 0;
  for (let j = 1; j <= jmax; j++)
    for (let i = j; i <= n; i++)
      for (let m = j - 1; m < i; m++)
        dp[i][j] = Math.min(dp[i][j], Math.max(dp[m][j - 1], pref[i] - pref[m]));
  return dp[n][jmax];
}
function maxPart(parts) {
  return Math.max(...parts.map(p => p.reduce((s, x) => s + x.count, 0)));
}
function randTest() {
  for (let t = 0; t < 400; t++) {
    const n = 1 + Math.floor(Math.random() * 40);
    const k = 1 + Math.floor(Math.random() * 12);
    const items = Array.from({ length: n }, () => ({ count: 1 + Math.floor(Math.random() * 50) }));
    const parts = C.linearPartition(items, k);
    if (parts.length !== k) throw new Error('part count mismatch');
    // 顺序保持
    const flat = [].concat(...parts).map(x => x.count).join(',');
    const orig = items.map(x => x.count).join(',');
    if (flat !== orig) throw new Error('order broken');
    const got = maxPart(parts);
    const exp = brutePartition(items, k);
    if (got !== exp) throw new Error(`min-max mismatch: got ${got}, want ${exp}, items=${orig}, k=${k}`);
  }
  console.log('✔ linearPartition: 400 组随机对照暴力 DP 全部一致');
}
randTest();

/* ---- 2. 样本文件分析 ---- */
const wb = XLSX.read(fs.readFileSync(path.join(__dirname, '..', 'sample', 'synthetic-orders-5700.xlsx')), { type: 'buffer' });
const located = C.locateSheet(wb);
const { rows } = located;
console.log('工作表:', located.sheetName, '行数:', rows.length);
const hm = C.mapHeaders(rows[0]);
const { records, qtyMap } = C.buildRecords(rows.slice(1), hm);
console.log('有效记录:', records.length);

const a = C.analyze(records, qtyMap, 'normal', {});
const byId = {};
a.channels.forEach(c => (byId[c.id] = c));
function typeOrderStr(c) {
  return ['hot', 'paper', 'multi', 'mix'].map(t => c.byType[t].map(s => `${s.name}(${s.orderCount}单/${s.skuCount}SKU)`).join(',') || '-').join(' | ');
}
console.log('渠道:');
a.channels.forEach(c => {
  console.log(`  ${c.id}: 总数${c.total} 单品${c.singleCount} 多件${c.multiCount} 混件${c.mixCount} | 爆品SKU${c.hotSkuCount}/${c.hotOrderCount} 非爆SKU${c.paperSkuCount}/${c.paperOrderCount} | 分段: ` +
    typeOrderStr(c));
});
console.log('汇总:', JSON.stringify(a.totals));
console.log('波次统计:', JSON.stringify(a.waveStats));

/* 断言 */
function assert(cond, msg) { if (!cond) { console.error('✘ 断言失败: ' + msg); process.exit(1); } }
assert(records.length === 5700, '记录数应为 5700，实际 ' + records.length);
assert(a.totals.single === 4965 && a.totals.multi === 536 && a.totals.mix === 199, '类型统计不符');
const expectCh = { SwiftX: 1318, CBT: 1235, Gofo: 921, SpeedX: 796, USPS: 765, UPS: 341, Fedex: 136, YanWen: 125, CBS: 31, UniUni: 20, BFE: 2 };
Object.keys(expectCh).forEach(id => assert(byId[id] && byId[id].total === expectCh[id], `渠道 ${id} 应 ${expectCh[id]}，实际 ${byId[id] ? byId[id].total : '无'}`));
const chSum = a.channels.reduce((s, c) => s + c.total, 0);
assert(chSum === records.length, '渠道订单总数合计必须等于记录总数（不重不漏）: ' + chSum);
const typeSum = a.totals.single + a.totals.multi + a.totals.mix;
assert(typeSum === records.length, '三类合计必须等于记录总数: ' + typeSum);
console.log('✔ 样本文件：不重不漏（渠道合计=类型合计=5700）');

/* 分段不变量 */
a.channels.forEach(c => {
  /* 仅爆品受容量限制（超大 SKU 段除外）。 */
  ['hot'].forEach(t => {
    c.byType[t].forEach(s => {
      if (s.skuCount === 1) return; // 单个 SKU 段允许超容量
      assert(s.orderCount <= c.params.capacity, `${c.id} ${s.name} 超过容量: ${s.orderCount} > ${c.params.capacity}`);
    });
  });
  /* 多件：分段数 ≤ 多件分段数 */
  assert(c.byType.paper.length <= c.params.paperSegs, `${c.id} 单件分段数超限`);
  assert(c.byType.multi.length <= c.params.multiSegs, `${c.id} 多件分段数超限`);
  /* 混件：不同分段 SKU 互斥 */
  const mixSegs = c.byType.mix;
  for (let i = 0; i < mixSegs.length; i++)
    for (let j = i + 1; j < mixSegs.length; j++) {
      const si = new Set(mixSegs[i].skuPool.map(p => p.sku));
      const sj = mixSegs[j].skuPool.map(p => p.sku);
      assert(!sj.some(s => si.has(s)), `${c.id} 混件分段 ${mixSegs[i].name}/${mixSegs[j].name} SKU 有交集`);
    }
  /* 分段订单合计 = 渠道订单总数 */
  const segOrders = new Set();
  c.segments.forEach(s => s.orderNos.forEach(o => segOrders.add(o)));
  assert(segOrders.size === c.total, `${c.id} 分段订单数与总数不符: ${segOrders.size} vs ${c.total}`);
  /* 拣货数量 = 总数量合计 */
  const pick = c.segments.reduce((s, seg) => s + seg.pickQty, 0);
  const recs = records.filter(r => (r.channelId === c.id));
  const qtySum = recs.reduce((s, r) => s + r.qty, 0);
  assert(pick === qtySum, `${c.id} 拣货数量不符: ${pick} vs ${qtySum}`);
});
console.log('✔ 分段不变量：容量上限 / SKU 互斥 / 订单不重不漏 / 拣货数量');

/* ---- 3b. USPS 0024 独立渠道 ---- */
function make0024Row(orderNo, carrier, tracking, type, sku) {
  const row = [];
  row[hm.map['outboundorderno/出库单号']] = orderNo;
  row[hm.map['shippingcarrier/物流承运商']] = carrier;
  row[hm.map['typeofordervariety/订单品种类型']] = type;
  row[hm.map['package1trackingno./物流跟踪号']] = tracking;
  row[hm.skuIdx[0].ci] = sku;
  row[hm.map['totalqtyofsku/总数量']] = 1;
  return row;
}
const rows24 = [
  make0024Row('O24-1', 'USPS 0024', '9261290426365402097197', '单品单件', 'S24-A'),
  make0024Row('O24-2', '  usps   0024 ', '9261290426365402097198', '单品多件', 'S24-B'),
  make0024Row('O24-3', 'USPS 0024', '9261290426365402097199', '多品混合', 'S24-C'),
  make0024Row('O24-OTHER', 'usps', '9200190425895931894477', '单品单件', 'S24-D')
];
const built24 = C.buildRecords(rows24, hm);
const a24 = C.analyze(built24.records, built24.qtyMap, 'normal', {});
const ch24 = a24.channels.find(c => c.id === '0024');
assert(ch24 && ch24.total === 3, 'USPS 0024 应独立为 3 单，实际 ' + (ch24 ? ch24.total : '无'));
assert(built24.records.filter(r => r.orderNo.indexOf('O24-') === 0).every(r => r.orderNo === 'O24-OTHER' || (r.channelId === '0024' && r.carrierClass === '0024订单')), 'USPS 0024 应使用 0024 渠道和 0024订单分类');
assert(built24.records.find(r => r.orderNo === 'O24-2').channelId === '0024', 'USPS 0024 应归一化大小写/空格');
assert(built24.records.find(r => r.orderNo === 'O24-OTHER').channelId === 'USPS', '普通 USPS 不能被并入 0024');
assert(C.channelEnabledByDefault(ch24), '0024 渠道有单时应默认选中');
const order24 = C.sortChannelsForDisplay(a24.channels.slice(), 'normal', 'fixed').map(c => c.id);
assert(order24.indexOf('0024') >= 0 && order24.indexOf('0024') < order24.indexOf('SpeedX'), '0024 应排在 SpeedX 上面: ' + order24.join(','));
const merged24 = C.analyze(built24.records, built24.qtyMap, 'merged', {});
assert(merged24.channels.find(c => c.id === '0024').total === 3, '归并模式 0024 应保持独立');
const absorbed24 = C.collectOrdinaryAbsorbedOrderNos(a24, new Set(['0024']), new Set());
assert(['O24-1','O24-2','O24-3'].every(no => !absorbed24.has(no)), '普通不得吸收关闭的 0024 渠道订单');
const cls24 = a24.classSeq.find(c => c.name === '0024订单');
assert(cls24 && cls24.seq.reduce((n, x) => n + x.count, 0) === 1, '分类SKU序列应包含 0024订单（单件1单）');
const split24 = built24.records.slice(); C.applyUspsSubdivision(split24, true);
assert(split24.every(r => r.orderNo === 'O24-OTHER' || r.channelId === '0024'), 'USPS 细分不能改写 0024');
console.log('✔ USPS 0024：识别、归并独立、排序、普通吸收、分类SKU和USPS细分隔离');


/* ---- 3. 混件吸收各档位 ---- */
const cbt = byId.CBT;
const p1 = { ...C.DEFAULT_UNIFIED };
const cb1 = C.analyzeChannel('CBT', records.filter(r => r.channelId === 'CBT'), qtyMap, p1);
const cb2 = C.analyzeChannel('CBT', records.filter(r => r.channelId === 'CBT'), qtyMap, { ...p1, absorb: 2 });
const cb3 = C.analyzeChannel('CBT', records.filter(r => r.channelId === 'CBT'), qtyMap, { ...p1, absorb: 3 });
const cb4 = C.analyzeChannel('CBT', records.filter(r => r.channelId === 'CBT'), qtyMap, { ...p1, absorb: 4 });
console.log('CBT 各档位: 1档 多件' + cb1.byType.multi.length + ' 混件' + cb1.byType.mix.length +
  ' | 2档 多件' + cb2.byType.multi.length + ' 混件' + cb2.byType.mix.length +
  ' | 3档 多件' + cb3.byType.multi.length + ' 混件' + cb3.byType.mix.length +
  ' | 4档 多件' + cb4.byType.multi.length + ' paper' + cb4.byType.paper.length + ' 混件' + cb4.byType.mix.length);
assert(cb3.byType.multi.length === 0, '3 档后多件池应为空');
assert(cb4.byType.multi.length === 0 && cb4.byType.paper.length === 0, '4 档后多件/单件paper池应为空');
assert(cb4.byType.hot.length === cb1.byType.hot.length, '4 档爆品不应变化');
/* 2 档上限检查 */
cb2.byType.mix.forEach(s => assert(s.orderCount <= 70 + 200, '2 档混件段订单数异常'));
/* 各档订单总数不丢失 */
[cb1, cb2, cb3, cb4].forEach(cb => {
  const all = new Set();
  cb.segments.forEach(s => s.orderNos.forEach(o => all.add(o)));
  assert(all.size === cbt.total, '吸收后订单丢失');
});
console.log('✔ 混件吸收 4 档：池清空 / 爆品保留 / 订单不丢失');

/* ---- 4. 大类归并 ---- */
const am = C.analyze(records, qtyMap, 'merged', {});
console.log('归并渠道:', am.channels.map(c => `${c.id}:${c.total}`).join(', '));
assert(am.channels.every(c => ['CBT', 'CBS', '0024', '普通'].includes(c.id)), '归并渠道名非法');
const mSum = am.channels.reduce((s, c) => s + c.total, 0);
assert(mSum === 5700, '归并合计应 5700');
const normalCh = am.channels.find(c => c.id === '普通');
assert(normalCh.total === 4434, '普通渠道应 4434，实际 ' + normalCh.total);
console.log('✔ 大类归并：合计 5700，普通=4434');

/* ---- 4.5 合成数据：混件吸收边界 ---- */
function mkRecords(list) {
  return list.map((x, i) => ({
    orderNo: 'O' + (i + 1), type: x[0], carrier: '', sku1: x[1] || '', skus: x[2] || [x[1]],
    channelId: 'X', carrierClass: '普通订单', qty: x[3] || 1, excelRow: i + 2
  }));
}
function mkChannel(recs, p) { return C.analyzeChannel('X', recs, {}, p); }
{
  /* 场景 A：已有 SKU 吸收 70 边界；新增 SKU 60 边界（=可吸收，>整组拒绝）
     混件: {A,B}×10 + {B,C}×10 → 组件1(20单,A,B,C)；{F,G}×5 → 组件2(5单,F,G)，mixSegs=2
     多件序列(降序): A×80, D×56, E×55, B×50 —— 处理顺序从末尾: B, E, D, A
     第一阶段: B 已在组件1 → 20+50=70 等于上限 → 吸收(混件1=70)；A 已在组件1 → 70+80>70 → 拒绝
     第二阶段: E 新SKU → 最轻非空段为组件2(5) → 5+55=60 等于上限 → 吸收(混件2=60)；D → 60+56>60 → 拒绝 */
  const mix = [];
  for (let i = 0; i < 10; i++) mix.push(['多品混合', '', ['A', 'B']]);
  for (let i = 0; i < 10; i++) mix.push(['多品混合', '', ['B', 'C']]);
  for (let i = 0; i < 5; i++) mix.push(['多品混合', '', ['F', 'G']]);
  const multi = [];
  for (let i = 0; i < 80; i++) multi.push(['单品多件', 'A', [], 3]);
  for (let i = 0; i < 56; i++) multi.push(['单品多件', 'D', [], 3]);
  for (let i = 0; i < 55; i++) multi.push(['单品多件', 'E', [], 3]);
  for (let i = 0; i < 50; i++) multi.push(['单品多件', 'B', [], 3]);
  const ch2 = mkChannel(mkRecords(mix.concat(multi)), { ...C.DEFAULT_UNIFIED, multiSegs: 2, mixSegs: 2, absorb: 2 });
  assert(ch2.byType.mix.length === 2, `场景A 混件应 2 段，实际 ${ch2.byType.mix.length}`);
  const m1 = ch2.byType.mix[0], m2 = ch2.byType.mix[1];
  assert(m1.orderCount === 70, `场景A 混件1 应 70（20+50 等于上限），实际 ${m1.orderCount}`);
  assert(m2.orderCount === 60, `场景A 混件2 应 60（5+55 等于上限），实际 ${m2.orderCount}`);
  assert(m1.skuPool.map(p => p.sku).sort().join(',') === 'A,B,C', '场景A 混件1 SKU 应为 A,B,C');
  assert(m2.skuPool.map(p => p.sku).sort().join(',') === 'E,F,G', '场景A 混件2 SKU 应为 E,F,G');
  const bCnt = m1.skuPool.find(p => p.sku === 'B').count;
  assert(bCnt === 70, `场景A B 出现数应 70（20混件+50多件），实际 ${bCnt}`);
  const multiRemain = ch2.byType.multi.reduce((s, x) => s + x.orderCount, 0);
  assert(multiRemain === 80 + 56, `场景A 剩余多件应 136（A80+D56），实际 ${multiRemain}`);
  const multiSkus = [].concat(...ch2.byType.multi.map(s => s.skuPool.map(p => p.sku))).sort();
  assert(multiSkus.join(',') === 'A,D', '场景A 剩余多件 SKU 应为 A,D（整组不拆分）');
  console.log('✔ 合成：第2档 70/60 边界（=吸收，>整组拒绝，先已有SKU后新增SKU，选最轻段）');
}
{
  /* 场景 B：没有混件分段时第 2 档不吸收 */
  const multi = [];
  for (let i = 0; i < 10; i++) multi.push(['单品多件', 'A', [], 2]);
  const ch2 = mkChannel(mkRecords(multi), { ...C.DEFAULT_UNIFIED, mixSegs: 2, absorb: 2 });
  assert(ch2.byType.mix.length === 0 && ch2.byType.multi.length === 1, '场景B 无混件时不吸收');
  console.log('✔ 合成：无原始混件段时第 2 档不凭空建池');
}
{
  /* 场景 C：第 3 档全量吸收多件并重建（共享 SKU 合并组件） */
  const mix = [['多品混合', '', ['A', 'B']]];
  const multi = [['单品多件', 'B', [], 2], ['单品多件', 'B', [], 2], ['单品多件', 'D', [], 2]];
  const ch3 = mkChannel(mkRecords(mix.concat(multi)), { ...C.DEFAULT_UNIFIED, multiSegs: 3, mixSegs: 4, absorb: 3 });
  assert(ch3.byType.multi.length === 0, '场景C 多件池应空');
  assert(ch3.byType.mix.length === 2, `场景C 应 2 个混件段（B 并入 {A,B} 组件，D 独立），实际 ${ch3.byType.mix.length}`);
  const all = new Set(); ch3.segments.forEach(s => s.orderNos.forEach(o => all.add(o)));
  assert(all.size === 4, '场景C 4 单全部保留');
  console.log('✔ 合成：第 3 档重建混件池（共享 SKU 并组件）');
}
{
  /* 场景 D：第 4 档全量吸收非爆品 */
  const mix = [['多品混合', '', ['X']]];
  const paper = [['单品单件', 'P1', [], 1], ['单品单件', 'P1', [], 1], ['单品单件', 'P2', [], 1]];
  const hot = [];
  for (let i = 0; i < 10; i++) hot.push(['单品单件', 'H1', [], 1]);
  const multi = [['单品多件', 'M1', [], 5]];
  const ch4 = mkChannel(mkRecords(mix.concat(paper, hot, multi)), { hotLine: 5, capacity: 400, multiSegs: 2, mixSegs: 3, absorb: 4 });
  assert(ch4.byType.paper.length === 0 && ch4.byType.multi.length === 0, '场景D paper/多件池应空');
  assert(ch4.byType.hot.length === 1 && ch4.byType.hot[0].orderCount === 10, '场景D 爆品保留');
  const mixOrders = ch4.byType.mix.reduce((s, x) => s + x.orderCount, 0);
  assert(mixOrders === 1 + 3 + 1, `场景D 混件应 5 单，实际 ${mixOrders}`);
  const skusInMix = new Set(); ch4.byType.mix.forEach(s => s.skuPool.forEach(p => skusInMix.add(p.sku)));
  assert([...skusInMix].sort().join(',') === 'M1,P1,P2,X', '场景D 混件 SKU 应 M1,P1,P2,X');
  assert(ch4.singleSegMap.get('P1') && ch4.singleSegMap.get('P1').indexOf('混件') === 0, '场景D P1 应映射到混件段');
  assert(ch4.singleSegMap.get('H1').indexOf('爆品') === 0, '场景D H1 应映射到爆品段');
  console.log('✔ 合成：第 4 档全量吸收非爆品（paper/多件清空、爆品保留、SKU 映射正确）');
}

/* ---- 5. 导出工作簿 ---- */
const exportState = {
  channelSelected: new Set(a.channels.map(c => c.id)),
  segSelected: new Set()
};
a.channels.forEach(c => c.segments.forEach(s => exportState.segSelected.add(c.id + '|' + s.name)));
const exportData = C.buildExport(a, exportState);
assert(exportData && exportData.sheets.length === 9, '应导出 9 个工作表');
assert(exportData.sheets.map(s => s.name).join(',') ===
  '分组结果,分组结果SKU池,波次表,渠道统计,客户统计,单件SKU序列,多件SKU序列,混件SKU序列,分类SKU序列',
  '工作表顺序不符');
console.log('工作表顺序:', exportData.sheets.map(s => s.name).join(' → '));
const exportDate = new Date();
const localYmd = String(exportDate.getFullYear()) + String(exportDate.getMonth() + 1).padStart(2, '0') + String(exportDate.getDate()).padStart(2, '0');
assert(exportData.filename === '波次规划' + localYmd + '.xlsx', '文件名应使用本地日期');
function parseZipEntries(buf) {
  let p = 0, entries = [];
  while (p + 30 <= buf.length && buf.readUInt32LE(p) === 0x04034b50) {
    const method = buf.readUInt16LE(p + 8);
    const csize = buf.readUInt32LE(p + 18);
    const usize = buf.readUInt32LE(p + 22);
    const nlen = buf.readUInt16LE(p + 26), elen = buf.readUInt16LE(p + 28);
    const name = buf.toString('utf8', p + 30, p + 30 + nlen);
    const start = p + 30 + nlen + elen;
    entries.push({ name, method, csize, usize, data: buf.subarray(start, start + csize) });
    p = start + csize;
  }
  return entries;
}
const exportBuffer = Buffer.from(C.buildXlsxBuffer(exportData.sheets));
const zipEntries = parseZipEntries(exportBuffer);
assert(zipEntries.length >= 9, '导出 ZIP 条目数异常: ' + zipEntries.length);
assert(zipEntries.every(e => e.method === 8), '导出工作簿应全部使用 ZIP Deflate(method 8): ' + zipEntries.filter(e => e.method !== 8).map(e => e.name).join(','));
assert(zipEntries.some(e => e.csize < e.usize), 'Deflate 后应存在压缩收益的条目');
zipEntries.forEach(e => {
  const raw = zlib.inflateRawSync(e.data);
  assert(raw.length === e.usize, 'ZIP 条目解压长度不一致: ' + e.name);
  if (e.name.startsWith('xl/worksheets/')) assert(raw.toString('utf8').includes('<worksheet'), '工作表 XML 解压异常: ' + e.name);
});
const roundtripWorkbook = XLSX.read(exportBuffer, { type: 'buffer' });
assert(roundtripWorkbook.SheetNames.join(',') === exportData.sheets.map(s => s.name).join(','),
  'XLSX 内存读回后的工作表名称和顺序必须一致');
console.log('✔ 导出工作簿使用 Deflate 压缩并可在内存中读回（' + exportData.filename + '，' + exportBuffer.length + ' bytes）');
// 浏览器/运行环境缺少 raw Deflate 时，导出必须平滑回退 STORE，不能损坏 ZIP。
const rawDeflate = XLSX.CFB.utils._deflateRaw;
try {
  XLSX.CFB.utils._deflateRaw = undefined;
  const storedBuffer = Buffer.from(C.buildXlsxBuffer(exportData.sheets));
  const storedEntries = parseZipEntries(storedBuffer);
  assert(storedEntries.every(e => e.method === 0), '缺少 raw Deflate 时应回退 ZIP STORE');
  const storedBook = XLSX.read(storedBuffer, { type: 'buffer' });
  assert(storedBook.SheetNames.join(',') === exportData.sheets.map(s => s.name).join(','), 'STORE 回退后仍应正确读回');
} finally {
  XLSX.CFB.utils._deflateRaw = rawDeflate;
}
console.log('✔ 缺少 raw Deflate 时可回退 ZIP STORE');

/* 导出过滤 */
const filtered = C.buildExport(a, { channelSelected: new Set(['CBT']), segSelected: new Set([...exportState.segSelected].filter(k => k.startsWith('CBT|爆品'))) });
assert(filtered && filtered.sheets.length === 9, '过滤后仍应有 9 个 sheet');
assert(C.buildExport(a, { channelSelected: new Set(), segSelected: exportState.segSelected }) === null, '未选渠道应返回 null');
console.log('✔ 三层导出过滤行为正确');

/* ---- 5.5 识别规则边界 ---- */
(function () {
  const tc = C.trackingChannel;
  assert(tc('SWX685110000141468083') === 'SwiftX', 'SWX21 应 SwiftX');
  assert(tc('swx68511000014146808') === '未识别', 'SWX 长度20 应未识别');
  assert(tc('SPXM123456789012345678901') === 'SpeedX', 'SP 任意长度应 SpeedX');
  assert(tc('YWNJC010168464270') === 'YanWen', 'YW17 应 YanWen');
  assert(tc('GFUS01058361007617') === 'Gofo', 'GF18 应 Gofo');
  assert(tc('1Z16E1H50317060838') === 'UPS', '1Z18 应 UPS');
  assert(tc('9200190419690867973789') === 'USPS', '9开头22位应 USPS');
  assert(tc('383100000001') === 'Fedex', '3开头12位数字应 Fedex');
  assert(tc('875700000001') === 'Fedex', '8开头12位数字应 Fedex');
  assert(tc('575700000001') === '未识别', '5开头12位应未识别');
  assert(tc('UUS68D7070532666053') === 'UniUni', 'U开头19位应 UniUni');
  assert(tc('CK123456789012345') === 'BFE', 'CK17 应 BFE');
  assert(tc('') === '未识别', '空跟踪号应未识别');
  console.log('✔ 物流跟踪号识别规则边界');

  /* 工作表定位 */
  const mk = (names) => ({ SheetNames: names, Sheets: {} });
  assert(C.locateSheet(mk(['拣货库位明细', '出库单'])).sheetName === '出库单', '精确匹配应优先');
  assert(C.locateSheet(mk(['出库单备份'])).sheetName === '出库单备份', '包含匹配应生效');
  let threw = false;
  try { C.locateSheet(mk(['订单明细'])); } catch (e) { threw = true; }
  assert(threw, '无出库单工作表应报错');
  console.log('✔ 出库单工作表定位规则');

  /* 表头变体：空格 / 换行 / 大小写 */
  const hdr = [' Outbound Order No/出库单号 ', 'Package 1\nTracking No./物流跟踪号', 'SKU 1\nSKU', 'SKU 2 SKU', 'SKU 12 SKU', 'Total Qty of SKU/总数量', 'Type of order variety/订单品种类型', 'Shipping Carrier/物流承运商'];
  const hm2 = C.mapHeaders(hdr);
  const idx = (n) => hm2.map[n];
  assert(idx('outboundorderno/出库单号') === 0, '带空格表头应识别');
  assert(idx('package1trackingno./物流跟踪号') === 1, '带换行表头应识别');
  assert(hm2.skuIdx.length === 3, '应识别 3 个 SKU 列，实际 ' + hm2.skuIdx.length);
  assert(hm2.skuIdx.map(s => s.n).join(',') === '1,2,12', 'SKU 列编号顺序应为 1,2,12');
  const customerHdr = ['Outbound Order No/出库单号', 'Client/客户', 'SKU 1 SKU', 'Shipping Carrier/物流承运商', 'Package 1 Tracking No./物流跟踪号', 'Total Qty of SKU/总数量', 'Type of order variety/订单品种类型'];
  const customerMap = C.mapHeaders(customerHdr);
  const customerRows = C.buildRecords([
    ['OUT-CUSTOMER-1', '测试客户', 'SKU-CUSTOMER', 'NORMAL', '9200190417705115343541', 1, '单品单件']
  ], customerMap);
  assert(customerRows.records.length === 1, '新增客户列后应正常解析订单');
  assert(customerRows.records[0].orderNo === 'OUT-CUSTOMER-1' && customerRows.records[0].sku1 === 'SKU-CUSTOMER', '客户列不得造成订单与 SKU 列错位');
  assert(customerRows.records[0].customer === '测试客户', '客户列应写入订单记录');
  assert(JSON.stringify(C.splitCustomer('北美客户（CUS-001）')) === JSON.stringify({ name: '北美客户', code: 'CUS-001' }), '全角括号客户应拆分名称与代码');
  assert(JSON.stringify(C.splitCustomer('欧洲客户(EU-02)')) === JSON.stringify({ name: '欧洲客户', code: 'EU-02' }), '半角括号客户应拆分名称与代码');
  assert(JSON.stringify(C.splitCustomer('无代码客户')) === JSON.stringify({ name: '无代码客户', code: '' }), '无括号客户应保留名称并留空代码');
  const customerStats = C.buildCustomerStats([
    { orderNo: 'C1', customer: '北美客户（CUS-001）', qty: 1, type: '单品单件', channelId: 'CBT', skus: ['N1'] },
    { orderNo: 'C2', customer: '北美客户(CUS-001)', qty: 3, type: '单品多件', channelId: 'USPS', skus: ['N1', 'N2'] },
    { orderNo: 'C3', customer: '北美客户（CUS-001）', qty: 4, type: '多品混合', channelId: '未识别', skus: ['N3', 'N4'] },
    { orderNo: 'C4', customer: '欧洲客户（EU-02）', qty: 2, type: '单品单件', channelId: 'USPS', skus: ['E1'] },
    { orderNo: 'C5', customer: '欧洲客户（EU-02）', qty: 5, type: '单品单件', channelId: 'SwiftX', skus: ['E1', 'E2'] },
    { orderNo: 'C6', customer: '不应导出（NO）', qty: 99, type: '单品单件', channelId: 'CBT', skus: ['NO'] }
  ], [{ segs: [{ orderNos: ['C1', 'C2', 'C3', 'C4', 'C5'] }] }]);
  assert(JSON.stringify(customerStats) === JSON.stringify([
    {
      name: '北美客户', code: 'CUS-001', orderCount: 3, pickQty: 8, skuCount: 4,
      singleCount: 1, multiCount: 1, mixCount: 1, recognizedOrderCount: 3,
      channelCounts: { CBT: 1, USPS: 1, '普通': 1 }
    },
    {
      name: '欧洲客户', code: 'EU-02', orderCount: 2, pickQty: 7, skuCount: 2,
      singleCount: 2, multiCount: 0, mixCount: 0, recognizedOrderCount: 2,
      channelCounts: { USPS: 1, SwiftX: 1 }
    }
  ]), '客户统计应按实际导出订单聚合、分类并按订单总量降序');
  assert(C.customerChannelIds(customerStats).join(',') === C.FIXED_CHANNEL_ORDER.join(','), '客户渠道列应完整采用固定渠道顺序且不含未识别');
  let threw2 = false;
  try { C.mapHeaders(['只有一列']); } catch (e) { threw2 = true; }
  assert(threw2, '缺列应报错');
  console.log('✔ 表头识别：空格/换行/SKU n SKU 自动发现/客户列兼容/缺列报错');

  /* 数量解析 */
  assert(C.parseQty('1,234') === 1234, '逗号应移除');
  assert(C.parseQty('') === 0 && C.parseQty('abc') === 0 && C.parseQty('-3') === 0, '非法数量按 0');
  assert(C.parseQty(1) === 1, '数字类型直接解析');
  console.log('✔ 总数量解析规则');

  /* 空出库单号占位 */
  const recs = C.buildRecords([['', 'CBT', '单品单件', '9200190417705115343541', 'S1', 1]], {
    map: { 'outboundorderno/出库单号': 0, 'shippingcarrier/物流承运商': 1, 'typeofordervariety/订单品种类型': 2, 'package1trackingno./物流跟踪号': 3, 'sku1sku': 4, 'totalqtyofsku/总数量': 5 },
    skuIdx: [{ n: 1, ci: 4 }]
  });
  assert(recs.records.length === 1 && recs.records[0].orderNo === '第2行', '空出库单号应使用第N行占位');
  console.log('✔ 空出库单号占位（第N行）');

  /* 订单号可能与 Object 的继承属性重名，仍须按普通订单读取首次数量。 */
  const specialOrders = ['NORMAL', 'constructor', 'toString', '__proto__', 'hasOwnProperty'];
  const specialRows = specialOrders.flatMap((orderNo, i) => [
    [orderNo, 'CBT', '多品混合', '', 'SKU-A', i + 3],
    [orderNo, 'CBT', '多品混合', '', 'SKU-B', 99]
  ]);
  const special = C.buildRecords(specialRows, {
    map: { 'outboundorderno/出库单号': 0, 'shippingcarrier/物流承运商': 1, 'typeofordervariety/订单品种类型': 2, 'package1trackingno./物流跟踪号': 3, 'sku1sku': 4, 'totalqtyofsku/总数量': 5 },
    skuIdx: [{ n: 1, ci: 4 }]
  });
  assert(special.records.length === 5 && Object.keys(special.qtyMap).length === 5,
    '特殊订单号与普通订单号均应合并重复行，数量字典应有 5 条记录');
  specialOrders.forEach((orderNo, i) => {
    assert(Object.prototype.hasOwnProperty.call(special.qtyMap, orderNo), orderNo + ' 应有独立的数量记录');
    assert(special.qtyMap[orderNo] === i + 3, orderNo + ' 应保留首次总数量，不能读取继承属性或累加重复行');
    const record = special.records.find(r => r.orderNo === orderNo);
    assert(record.qty === i + 3 && record.skus.join(',') === 'SKU-A,SKU-B', orderNo + ' 合并后数量及 SKU 不符');
  });
  const specialAnalysis = C.analyze(special.records, special.qtyMap, 'normal', () => ({ ...C.DEFAULT_UNIFIED }));
  const specialSegments = specialAnalysis.channels.find(ch => ch.id === 'CBT').segments;
  assert(specialSegments.reduce((sum, seg) => sum + seg.orderCount, 0) === 5, '特殊订单号不能增加或丢失订单');
  assert(specialSegments.reduce((sum, seg) => sum + seg.pickQty, 0) === 25, '特殊订单号的拣货总件数应为 3+4+5+6+7=25');
  console.log('✔ 特殊订单号及重复行合并：首次数量、SKU 并集与拣货合计');

  /* 大类归并解析器（函数参数） */
  const am2 = C.analyze(records, qtyMap, 'merged', (id) => ({ hotLine: 7, capacity: 300, multiSegs: 2, mixSegs: 3, absorb: 2 }));
  assert(am2.channels.every(c => c.params.hotLine === 7 && c.params.capacity === 300), '解析器参数应生效');
  console.log('✔ 参数解析器（统一参数回退）');

  /* ---- 爆品单SKU超700拆分 ---- */
  const mkHot = (n, skuCount) => {
    const orderNos = Array.from({ length: n }, (_, i) => 'O' + i);
    const pool = Array.from({ length: skuCount }, (_, i) => ({ sku: 'SKU' + i, count: Math.ceil(n / skuCount) }));
    return { kind: 'hot', name: 'x', orderNos, orderCount: n, pickQty: n, skuPool: pool, skuCount };
  };
  const names = segs => segs.map(s => s.name + '(' + s.orderCount + ')').join(',');
  const flat = segs => segs.flatMap(s => s.orderNos);
  const qm = {};
  for (let i = 0; i < 1600; i++) qm['O' + i] = 1;

  // 独立边界期望：子段 SKU 池必须统计该子段订单，不能复用母段总数。
  [[701, [351, 350]], [800, [400, 400]], [1401, [467, 467, 467]]].forEach(([total, sizes]) => {
    const original = mkHot(total, 1);
    const children = C.splitOversizedHotSegments([original], qm);
    assert(children.length === sizes.length, total + ' 单的拆分段数不符');
    let offset = 0;
    children.forEach((seg, i) => {
      const expectedOrders = Array.from({ length: sizes[i] }, (_, index) => 'O' + (offset + index));
      assert(JSON.stringify(seg.orderNos) === JSON.stringify(expectedOrders), total + ' 单的第 ' + (i + 1) + ' 段订单顺序/边界不符');
      assert(seg.orderCount === sizes[i] && seg.pickQty === sizes[i], total + ' 单的子段订单/拣货统计不符');
      assert(JSON.stringify(seg.skuPool) === JSON.stringify([{ sku: 'SKU0', count: sizes[i] }]),
        total + ' 单的第 ' + (i + 1) + ' 段 SKU 池应为 ' + sizes[i] + ' 单');
      offset += sizes[i];
    });
    assert(original.skuPool[0].count === total, '拆分不能修改输入母段的 SKU 池');
  });

  // 800 单 单SKU → 2 段（400/400），每段 ≤700
  let hs = C.splitOversizedHotSegments([mkHot(800, 1)], qm);
  assert(names(hs) === '爆品1(400),爆品2(400)', '800单应拆成 400/400: ' + names(hs));
  assert(new Set(flat(hs)).size === 800, '拆分后订单不重不漏');

  // 1500 单 → 3 段（500/500/500）
  hs = C.splitOversizedHotSegments([mkHot(1500, 1)], qm);
  assert(names(hs) === '爆品1(500),爆品2(500),爆品3(500)', '1500单应拆成 3×500: ' + names(hs));

  // 1401 单 → 3 段（467/467/467）
  hs = C.splitOversizedHotSegments([mkHot(1401, 1)], qm);
  assert(names(hs) === '爆品1(467),爆品2(467),爆品3(467)', '1401单应拆成 3×467: ' + names(hs));
  assert(new Set(flat(hs)).size === 1401, '拆分后订单不重不漏');

  // 700 单 → 不拆；600 单（容量500场景）→ 不拆
  hs = C.splitOversizedHotSegments([mkHot(700, 1)], qm);
  assert(names(hs) === '爆品1(700)', '700单不应拆: ' + names(hs));
  hs = C.splitOversizedHotSegments([mkHot(600, 1)], qm);
  assert(names(hs) === '爆品1(600)', '600单（容量500）不应拆: ' + names(hs));

  // 800 单 但多SKU → 不拆
  const multi = mkHot(800, 2);
  hs = C.splitOversizedHotSegments([multi], qm);
  assert(hs.length === 1 && hs[0].orderCount === 800 && hs[0].skuCount === 2, '多SKU爆品段不应拆');
  assert(JSON.stringify(hs[0].skuPool) === JSON.stringify([{ sku: 'SKU0', count: 400 }, { sku: 'SKU1', count: 400 }]),
    '多 SKU 爆品段须保留各自 400 单，不能把整段 800 单赋给每个 SKU');

  // 混合序列重编号连续：600 / 800 / 500 → 爆品1(600), 爆品2(400), 爆品3(400), 爆品4(500)
  hs = C.splitOversizedHotSegments([mkHot(600, 1), mkHot(800, 1), mkHot(500, 1)], qm);
  assert(names(hs) === '爆品1(600),爆品2(400),爆品3(400),爆品4(500)', '混合序列编号应连续: ' + names(hs));
  assert(hs.every(s => s.orderCount <= 700), '拆分后每段都应 ≤700');
  console.log('✔ 爆品单SKU超700拆分（600/700/701/800/1401/1500/子段SKU池/多SKU/混合编号）');
})();

console.log('\n全部核心测试通过 ✅');
