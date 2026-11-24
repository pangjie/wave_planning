/* 单件库位优先核心回归：不依赖真实订单/库位表，全部合成数据。 */
'use strict';
const fs = require('fs');
const vm = require('vm');
const assert = require('assert');
const path = require('path');
const XLSX = require('./vendor/xlsx.full.min.js');

const core = fs.readFileSync(path.join(__dirname, 'core.js'), 'utf8');
const ctx = {
  console, Map, Set, Array, Object, JSON, Math, Number, String, RegExp, Date,
  XLSX, isFinite, parseInt, parseFloat, Int32Array, Float64Array, Infinity, NaN
};
vm.createContext(ctx);
vm.runInContext(core, ctx);

const HEAD = [
  'Outbound Order No/出库单号', 'Type of order variety/订单品种类型',
  'Shipping Carrier/物流承运商', 'Package 1\nTracking No./物流跟踪号',
  'SKU 1\nSKU', 'SKU 2\nSKU', 'Total Qty of SKU/总数量',
  'SKU 1\nRecommended Picking Location/推荐拣货库位1',
  'SKU 1\nRecommended Picking Location/推荐拣货库位2'
];
const rows = [HEAD];
function add(order, type, sku, loc, qty = '1', sku2 = '') {
  rows.push([order, type, 'CBT', 'SWX801780000226920621', sku, sku2, qty, loc, '']);
}
add('P1-1', '单品单件', 'P1', 'L1');
add('P1-2', '单品单件', 'P1', 'L1');
add('P2-1', '单品单件', 'P2', 'L1');
add('P3-1', '单品单件', 'P3', 'L2');
add('P3-2', '单品单件', 'P3', 'L2');
add('XN-1', '单品单件', 'P4', 'XN-1');
add('MISS-1', '单品单件', 'P5', 'MISSING');
for (let i = 0; i < 3; i++) add('H1-' + i, '单品单件', 'H1', 'L3');
for (let i = 0; i < 2; i++) add('M1-' + i, '单品多件', 'M1', 'L4', '2');
add('X1-1', '多品混合', 'X1', 'L5', '2', 'X2');

const hm = ctx.mapHeaders(rows[0]);
assert.strictEqual(JSON.stringify(hm.locIdx[1]), JSON.stringify([7, 8]), '库位列应被识别');
const br = ctx.buildRecords(rows.slice(1), hm);
assert.strictEqual(br.records.length, 13, '订单合并数');
const p1 = br.records.find(r => r.orderNo === 'P1-1');
assert.strictEqual(JSON.stringify([...p1.skuLocations.get('P1')]), JSON.stringify(['L1']), '订单应保留 SKU 库位');

const params = { hotLine: 3, capacity: 400, paperSegs: 2, multiSegs: 1, mixSegs: 1, absorb: 1 };
const locData = { version: 'test@1', priority: { L1: 300, L2: 200, L3: 100 }, nonPicking: ['XN-1'] };
const A = ctx.analyze(br.records, br.qtyMap, 'normal', () => params, false, 'sku', null);
const B = ctx.analyze(br.records, br.qtyMap, 'normal', () => params, false, 'location', locData);
const chA = A.channels.find(c => c.id === 'CBT');
const chB = B.channels.find(c => c.id === 'CBT');
const aPaper = chA.byType.paper.flatMap(s => s.orderNos).sort();
const bPaper = chB.byType.paper.flatMap(s => s.orderNos).sort();
assert.strictEqual(JSON.stringify(bPaper), JSON.stringify(aPaper), 'B 的单件订单集合必须等于 A');
assert.strictEqual(bPaper.length, 7, '单件订单数');
assert.strictEqual(new Set(bPaper).size, 7, 'B 无重复单件订单');
assert.strictEqual(JSON.stringify(B.warnings), JSON.stringify(['XN-1', 'MISSING']), '异常库位应告警');
// 同库位 L1 的 P1/P2 必须同段；同 SKU P3 两单必须同段。
function segOf(segments, no) {
  return segments.find(s => s.orderNos.indexOf(no) >= 0);
}
const sP1 = segOf(chB.byType.paper, 'P1-1');
const sP2 = segOf(chB.byType.paper, 'P2-1');
assert.strictEqual(sP1.name, sP2.name, '同一库位订单不得拆分');
const sP3a = segOf(chB.byType.paper, 'P3-1');
const sP3b = segOf(chB.byType.paper, 'P3-2');
assert.strictEqual(sP3a.name, sP3b.name, '同一 SKU 订单不得拆分');
// 缺库位/无优先级分量作为最高优先级进入第一段。
const first = chB.byType.paper[0];
assert(first.orderNos.includes('XN-1') && first.orderNos.includes('MISS-1'), '异常订单应进入第一段');

// 整个 priority 表缺失时仍应使用库位分段，而不是回退 SKU；所有分量排最顶部并告警。
const noPriority = { version: 'test@empty', priority: {}, nonPicking: [] };
const Bn = ctx.analyze(br.records, br.qtyMap, 'normal', () => params, false, 'location', noPriority);
const chN = Bn.channels.find(c => c.id === 'CBT');
const bnPaper = chN.byType.paper.flatMap(s => s.orderNos);
assert.strictEqual(bnPaper.length, 7, '无 priority 时不得丢失单件订单');
assert.strictEqual(new Set(bnPaper).size, 7, '无 priority 时单件订单不得重复');
assert(Bn.warnings.includes('L1') && Bn.warnings.includes('MISSING'), '无 priority 时所有库位都应告警');
assert(chN.byType.paper.length === 2, '无 priority 时仍按 paperSegs 生成库位分段');

// 所有单件都没有推荐库位时，无库位 SKU 必须彼此独立，不能合并成一个原子分量。
const noLocRows = [
  ['N1-1', '单品单件', 'CBT', 'SWX801780000226920621', 'N1', '', '1', ''],
  ['N2-1', '单品单件', 'CBT', 'SWX801780000226920621', 'N2', '', '1', ''],
  ['N3-1', '单品单件', 'CBT', 'SWX801780000226920621', 'N3', '', '1', ''],
  ['N4-1', '单品单件', 'CBT', 'SWX801780000226920621', 'N4', '', '1', '']
];
const nl = ctx.buildRecords(noLocRows, ctx.mapHeaders(HEAD));
const Bnl = ctx.analyze(nl.records, nl.qtyMap, 'normal', () => params, false, 'location', locData);
const chNl = Bnl.channels.find(c => c.id === 'CBT');
assert.strictEqual(chNl.byType.paper.length, 2, '无库位时仍应按 paperSegs 生成 2 段');
assert.strictEqual(chNl.byType.paper.flatMap(s => s.orderNos).length, 4, '无库位时订单不得丢失');
assert(chNl.byType.paper[0].orderNos.length < 4, '无库位订单不应被合并成一个组件');

assert(chB.byType.hot.some(s => s.orderNos.includes('H1-0')), '爆品应在 hot 段');
assert(!chB.byType.paper.some(s => s.orderNos.includes('H1-0')), '爆品不得进入单件段');

// absorb=4：单件/多件都并入混件，B 不创建 paper/multi。
const p4 = { ...params, absorb: 4 };
const B4 = ctx.analyze(br.records, br.qtyMap, 'normal', () => p4, false, 'location', locData);
const ch4 = B4.channels.find(c => c.id === 'CBT');
assert.strictEqual(ch4.byType.paper.length, 0, 'absorb=4 不应有单件段');
assert.strictEqual(ch4.byType.multi.length, 0, 'absorb=4 不应有多件段');
const mixOrders = ch4.byType.mix.flatMap(s => s.orderNos);
assert(mixOrders.includes('P1-1') && mixOrders.includes('M1-0'), 'absorb=4 单件/多件应进混件');
assert.strictEqual(mixOrders.length, new Set(mixOrders).size, 'absorb=4 混件无重复');

// 类型断言必须拒绝“单件订单混入爆品段”这种矛盾。
const segs = chB.segments;
const hotSeg = chB.byType.hot[0];
const paperOrder = chB.byType.paper[0].orderNos[0];
const forged = [{ ...hotSeg, orderNos: hotSeg.orderNos.concat([paperOrder]) }];
assert.throws(() => ctx.assertSegmentKinds('CBT', chB.records || br.records, forged, chB.params), /不是爆品单件/);

// 独立“拣货库位明细”工作表必须按订单号 + SKU 合并回订单记录。
const splitOrders = [
  ['D1', '单品单件', 'CBT', 'SWX801780000226920621', 'DS1', '', '1', ''],
  ['D2', '单品单件', 'CBT', 'SWX801780000226920621', 'DS2', '', '1', '']
];
const detailRows = [
  ['Outbound Order No/出库单号', 'SKU 1\nSKU', 'SKU 1\nOutbound Qty/出库数量', 'SKU 1\nRecommended Picking Location/推荐拣货库位1'],
  ['D1', 'DS1', '1', 'DL1'],
  ['D2', 'DS2', '1', 'DL2']
];
const splitWb = XLSX.utils.book_new();
XLSX.utils.book_append_sheet(splitWb, XLSX.utils.aoa_to_sheet([HEAD, ...splitOrders]), '出库单');
XLSX.utils.book_append_sheet(splitWb, XLSX.utils.aoa_to_sheet(detailRows), '拣货库位明细');
const split = ctx.buildRecords(splitOrders, ctx.mapHeaders(HEAD));
ctx.applyLocationDetails(splitWb, split.records);
assert.strictEqual(Array.from(split.records[0].skuLocations.get('DS1')).join(','), 'DL1', '明细表 D1 库位未合并');
assert.strictEqual(Array.from(split.records[1].skuLocations.get('DS2')).join(','), 'DL2', '明细表 D2 库位未合并');
console.log('✔ 独立拣货库位明细工作表按订单+SKU合并');

// 数量差异只告警；订单/SKU 集合差异仍是结构错误。
const qtyRows = [
  ['Q1', '单品单件', 'CBT', 'SWX801780000226920621', 'QS1', '', '2', ''],
  ['Q2', '单品单件', 'CBT', 'SWX801780000226920621', 'QS2', '', '1', '']
];
const qtyDetail = [
  ['Outbound Order No/出库单号', 'SKU 1\nSKU', 'SKU 1\nOutbound Qty/出库数量', 'SKU 1\nRecommended Picking Location/推荐拣货库位1'],
  ['Q1', 'QS1', '1', 'QL1'],
  ['Q2', 'QS2', '1', 'QL2']
];
const qtyWb = XLSX.utils.book_new();
XLSX.utils.book_append_sheet(qtyWb, XLSX.utils.aoa_to_sheet([HEAD, ...qtyRows]), '出库单');
XLSX.utils.book_append_sheet(qtyWb, XLSX.utils.aoa_to_sheet(qtyDetail), '拣货库位明细');
const qtyRecords = ctx.buildRecords(qtyRows, ctx.mapHeaders(HEAD));
const qtyWarnings = [];
ctx.applyLocationDetails(qtyWb, qtyRecords.records, qtyWarnings);
assert.strictEqual(qtyWarnings.length, 0, '第二张表只是补充，不应因数量差异失败或告警');
const badDetail = qtyDetail.slice(0, 2); // 缺少 Q2
const badWb = XLSX.utils.book_new();
XLSX.utils.book_append_sheet(badWb, XLSX.utils.aoa_to_sheet([HEAD, ...qtyRows]), '出库单');
XLSX.utils.book_append_sheet(badWb, XLSX.utils.aoa_to_sheet(badDetail), '拣货库位明细');
const badRecords = ctx.buildRecords(qtyRows, ctx.mapHeaders(HEAD)).records;
ctx.applyLocationDetails(badWb, badRecords, []);
assert.strictEqual(Array.from(badRecords[0].skuLocations.get('QS1')).join(','), 'QL1', '已有明细仍应补充');
assert.strictEqual(badRecords[1].skuLocations.get('QS2').size, 0, '缺失明细不应伪造库位');

// 真实 WMS 双 SKU 行可能把第二个 SKU 写进“数量”列；必须按主表 SKU 锚定。
const shiftMain = [['SH1', '多品混合', 'CBT', 'SWX801780000226920621', 'SA', 'SB', '2', '']];
const shiftDetail = [
  ['Outbound Order No/出库单号', 'SKU 1\nSKU', 'SKU 1\nOutbound Qty/出库数量', 'SKU 1\nRecommended Picking Location/推荐拣货库位1',
   'SKU 2\nSKU', 'SKU 2\nOutbound Qty/出库数量', 'SKU 2\nRecommended Picking Location/推荐拣货库位1',
   'SKU 2\nRecommended Picking Location/推荐拣货库位2'],
  ['SH1', 'SA', '1', 'SL1', '', 'SB', '1', 'SL2']
];
const shiftWb = XLSX.utils.book_new();
XLSX.utils.book_append_sheet(shiftWb, XLSX.utils.aoa_to_sheet([HEAD, ...shiftMain]), '出库单');
XLSX.utils.book_append_sheet(shiftWb, XLSX.utils.aoa_to_sheet(shiftDetail), '拣货库位明细');
const shiftRecords = ctx.buildRecords(shiftMain, ctx.mapHeaders(HEAD));
const shiftWarnings = [];
ctx.applyLocationDetails(shiftWb, shiftRecords.records, shiftWarnings);
assert.strictEqual(Array.from(shiftRecords.records[0].skuLocations.get('SA')).join(','), 'SL1', '移位行 SA 库位错误');
assert.strictEqual(Array.from(shiftRecords.records[0].skuLocations.get('SB')).join(','), 'SL2', '移位行 SB 库位错误');
assert.strictEqual(shiftWarnings.length, 0, '移位行数量一致不应告警');

console.log('✔ 双 SKU 列错位行按主表 SKU 锚定合并');
console.log('✔ 第二张表缺数量/缺订单/SKU 不阻断，能补多少补多少');

console.log('✔ 库位列识别与订单库位保留');
console.log('✔ B 单件集合与 A 一致、无重复');
console.log('✔ 同库位/同 SKU 不拆、异常库位排最顶部并告警');
console.log('✔ 整个 priority 表缺失时仍保留库位分段并排最顶部');
console.log('✔ 无推荐库位时 SKU 分量独立并可继续分段');
console.log('✔ absorb=4 不创建单件/多件段，订单进混件');
console.log('✔ 类型断言拒绝矛盾分段');
console.log('单件库位优先核心测试全部通过 ✅');
