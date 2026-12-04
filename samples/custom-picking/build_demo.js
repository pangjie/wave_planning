/* 自定义拣货单 sample：只读取订单文件，在本机汇总 paper/mix 分段并生成 PDF。
 * 不修改规划系统主代码，也不访问 WMS。
 */
'use strict';
const fs = require('fs');
const path = require('path');
const XLSX = require(path.join(__dirname, '..', '..', 'planner', 'vendor', 'xlsx.full.min.js'));
global.XLSX = XLSX;
const C = require(path.join(__dirname, '..', '..', 'planner', 'core.js'));
const T = require(path.join(__dirname, '..', '..', 'planner', 'test-helpers.js'));

const OUT = __dirname;
const SAMPLE = path.join(OUT, 'sample-orders.xlsx');
const INPUT = process.argv[2] ? path.resolve(process.argv[2]) : SAMPLE;
const REAL = INPUT !== SAMPLE;
const HTML_DIR = path.join(OUT, REAL ? 'html-real' : 'html');
const PDF_DIR = path.join(OUT, REAL ? 'outputs-real' : 'outputs');
const QR_DIR = HTML_DIR;
const LOCATION_FILE = path.join(__dirname, '..', '..', 'planner', 'location-priority.local.json');
const LOCATION_PRIORITY = fs.existsSync(LOCATION_FILE) ? (JSON.parse(fs.readFileSync(LOCATION_FILE, 'utf8')).priority || {}) : {};
function locationRank(loc) { return Object.prototype.hasOwnProperty.call(LOCATION_PRIORITY, loc) ? LOCATION_PRIORITY[loc] : Number.MAX_SAFE_INTEGER; }

function esc(v) {
  return String(v == null ? '' : v).replace(/[&<>"']/g, function (c) {
    return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c];
  });
}
function locText(locs) { return locs.length ? locs.join(' / ') : '未指定'; }

function readSample() {
  const wb = XLSX.read(fs.readFileSync(INPUT), { type: 'buffer' });
  const located = C.locateSheet(wb);
  const rows = located.rows;
  const hm = C.mapHeaders(rows[0]);
  const built = C.buildRecords(rows.slice(1), hm);
  C.applyLocationDetails(wb, built.records);
  const analysis = C.analyze(built.records, built.qtyMap, 'normal', {});
  const details = new Map();
  const recordByNo = new Map();
  built.records.forEach(function (r) { recordByNo.set(r.orderNo, r); });

  function addItem(orderNo, sku, qty, locs) {
    if (!sku) return;
    let d = details.get(orderNo);
    if (!d) {
      const rec = recordByNo.get(orderNo);
      d = { orderNo: orderNo, type: rec ? rec.type : '', carrier: rec ? rec.carrier : '', skus: new Map() };
      details.set(orderNo, d);
    }
    let item = d.skus.get(sku);
    if (!item) { item = { sku: sku, qty: 0, locations: new Set() }; d.skus.set(sku, item); }
    item.qty += qty;
    (locs.length ? locs : ['未指定']).forEach(function (loc) { item.locations.add(loc); });
  }

  const detailSheet = wb.Sheets['拣货库位明细'];
  if (detailSheet) {
    const dRows = XLSX.utils.sheet_to_json(detailSheet, { header: 1, raw: true, defval: '' });
    const dh = (dRows[0] || []).map(function (v) { return C.normHeader ? C.normHeader(v) : String(v == null ? '' : v).trim().replace(/\s+/g, '').toLowerCase(); });
    const orderCol = dh.findIndex(function (h) { return h === 'outboundorderno/出库单号'; });
    const skuCols = [];
    dh.forEach(function (h, i) {
      const m = /^sku(\d+)sku$/.exec(h);
      if (m) skuCols.push({ n: Number(m[1]), ci: i });
    });
    skuCols.sort(function (a, b) { return a.n - b.n; });
    for (let ri = 1; ri < dRows.length; ri++) {
      const row = dRows[ri] || [];
      const orderNo = String(row[orderCol] || '').trim();
      if (!orderNo) continue;
      skuCols.forEach(function (entry) {
        const sku = String(row[entry.ci] || '').trim();
        const qtyCol = dh.findIndex(function (h) { return h === 'sku' + entry.n + 'outboundqty/出库数量'; });
        const qty = qtyCol < 0 ? 0 : C.parseQty(row[qtyCol]);
        const locs = [];
        dh.forEach(function (h, i) {
          if (h.indexOf('sku' + entry.n + 'recommendedpickinglocation/') === 0) locs.push(String(row[i] || '').trim());
        });
        addItem(orderNo, sku, qty, locs.filter(Boolean));
      });
    }
  } else {
    for (let ri = 1; ri < rows.length; ri++) {
      const row = rows[ri] || [];
      const orderNo = String(row[hm.map['outboundorderno/出库单号']] || '').trim();
      if (!orderNo) continue;
      hm.skuIdx.forEach(function (entry) {
        const sku = String(row[entry.ci] || '').trim();
        const qtyCol = hm.map['sku' + entry.n + 'outboundqty/出库数量'];
        const qty = qtyCol == null ? 0 : C.parseQty(row[qtyCol]);
        const locs = (hm.locIdx[entry.n] || []).map(function (ci) { return String(row[ci] || '').trim(); }).filter(Boolean);
        addItem(orderNo, sku, qty, locs);
      });
    }
  }

  const byChannel = new Map();
  analysis.channels.forEach(function (ch) { byChannel.set(ch.id, ch); });
  return { analysis: analysis, details: details, byChannel: byChannel };
}

function buildSegment(ch, segment, orderDetails, nth) {
  const skuMap = new Map();
  const orderRows = [];
  segment.orderNos.forEach(function (orderNo) {
    const d = orderDetails.get(orderNo);
    if (!d) throw new Error('订单明细缺失：' + orderNo);
    d.skus.forEach(function (item) {
      const locs = Array.from(item.locations);
      locs.forEach(function (loc) {
        let sku = skuMap.get(item.sku);
        if (!sku) { sku = { sku: item.sku, totalQty: 0, orders: new Set(), locations: new Map() }; skuMap.set(item.sku, sku); }
        sku.totalQty += item.qty;
        sku.orders.add(orderNo);
        let l = sku.locations.get(loc);
        if (!l) { l = { loc: loc, qty: 0, orders: new Set() }; sku.locations.set(loc, l); }
        l.qty += item.qty;
        l.orders.add(orderNo);
      });
      orderRows.push({ orderNo: orderNo, sku: item.sku, locs: locs, qty: item.qty });
    });
  });
  const skuGroups = Array.from(skuMap.values()).map(function (s) {
    const locations = Array.from(s.locations.values()).sort(function (a, b) {
      const delta = locationRank(b.loc) - locationRank(a.loc);
      return delta || a.loc.localeCompare(b.loc, 'zh');
    });
    return { sku: s.sku, locations: locations };
  });
  // 页码按 SKU 分组；SKU 按最靠前库位的系统优先级排序，组内库位也按优先级排序。
  skuGroups.sort(function (a, b) {
    const ar = a.locations.length ? Math.max.apply(null, a.locations.map(function (l) { return locationRank(l.loc); })) : -Infinity;
    const br = b.locations.length ? Math.max.apply(null, b.locations.map(function (l) { return locationRank(l.loc); })) : -Infinity;
    if (ar !== br) return br - ar;
    return a.sku.localeCompare(b.sku, 'zh');
  });
  return {
    waveNo: (REAL ? 'WDEMO2026112600' : 'WDEMO2026112500') + (nth + 1),
    channel: ch.id, segment: segment.name, kind: segment.kind,
    orderCount: segment.orderCount, skuCount: skuGroups.length, pickQty: segment.pickQty,
    locationCount: new Set(skuGroups.flatMap(function (g) { return g.locations.map(function (l) { return l.loc; }); })).size,
    skuGroups: skuGroups,
    orderRows: orderRows.sort(function (a, b) { return a.orderNo.localeCompare(b.orderNo) || a.sku.localeCompare(b.sku); }),
    orderDetails: orderRows.length
  };
}

function html(s) {
  const qrPath = path.join(QR_DIR, 'qr-' + s.waveNo + '.png');
  const qrData = fs.existsSync(qrPath) ? 'data:image/png;base64,' + fs.readFileSync(qrPath).toString('base64') : '';
  const kindLabel = s.kind === 'paper' ? '单件' : '混件';
  const printDate = (function () {
    const d = new Date();
    const pad = function (n) { return String(n).padStart(2, '0'); };
    return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
  })();
  const tableRows = [];
  s.skuGroups.forEach(function (g) {
    Array.from(g.locations).forEach(function (l) {
      tableRows.push({ sku: g.sku, loc: l.loc, qty: l.qty });
    });
  });
  // US Letter 按可用高度分页；所有页面页眉高度一致，正文大致均分，避免最后一页只剩几行。
  const ideal = 21;
  const pageCount = Math.max(1, Math.ceil(tableRows.length / ideal));
  const base = Math.floor(tableRows.length / pageCount);
  const extra = tableRows.length % pageCount;
  const chunks = [];
  let offset = 0;
  for (let i = 0; i < pageCount; i++) {
    const size = base + (i < extra ? 1 : 0);
    chunks.push({ start: offset, rows: tableRows.slice(offset, offset + size) });
    offset += size;
  }
  const pages = chunks.map(function (chunk, pi) {
    const first = pi === 0;
    const rows = chunk.rows.map(function (r, ri) {
      return '<tr><td class="seq">' + (chunk.start + ri + 1) + '</td><td class="loc">' + esc(r.loc) + '</td><td class="sku">' + esc(r.sku) + '</td><td class="qty">' + r.qty + '</td><td class="note"></td></tr>';
    }).join('');
    const side = first && qrData ? '<div class="side qr-side"><img class="qr" src="' + qrData + '" alt="' + esc(s.waveNo) + '"></div>' :
      '<div class="side page-side"><b>第 ' + (pi + 1) + ' 页</b><small>' + (chunk.start + 1) + '–' + (chunk.start + chunk.rows.length) + ' 条</small></div>';
    const header = '<header class="run-head">' + side +
      '<div class="hero"><div class="hero-top">' +
        '<div class="hero-title"><small>波次号</small><b class="hero-wave">' + esc(s.waveNo) + '</b></div>' +
        '<div class="hero-title"><small>渠道</small><b class="hero-channel">' + esc(s.channel) + '</b></div>' +
      '</div>' +
      '<div class="hero-metrics"><div><small>波次属性</small><b>' + esc(kindLabel) + '</b></div><div><small>订单数量</small><b>' + s.orderCount + '</b></div><div><small>SKU数量</small><b>' + s.skuCount + '</b></div><div><small>拣货数量</small><b>' + s.pickQty + '</b></div></div></div></header>';
    const footer = '<footer class="foot"><span>波次号：<b>' + esc(s.waveNo) + '</b></span><span>渠道：<b>' + esc(s.channel) + '</b></span><span>打印日期：<b>' + printDate + '</b></span><span class="pager">第 ' + (pi + 1) + ' / ' + chunks.length + ' 页</span></footer>';
    return '<section class="page' + (pi === chunks.length - 1 ? ' last' : '') + '">' + header +
      '<table><colgroup><col class="seq-col"><col class="loc-col"><col class="sku-col"><col class="qty-col"><col class="note-col"></colgroup><thead><tr><th>序号</th><th>库位</th><th>SKU</th><th>数量</th><th>备注</th></tr></thead><tbody>' + rows + '</tbody></table>' + footer + '</section>';
  }).join('');
  return '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>' + esc(s.waveNo) + '</title><style>' +
    '*{box-sizing:border-box}body{margin:0;color:#000;background:#fff;font-family:"PingFang SC","Hiragino Sans GB","Microsoft YaHei",sans-serif;font-size:16px}' +
    '@page{size:Letter;margin:0}.page{width:8.5in;height:11in;padding:.42in .5in .3in;display:flex;flex-direction:column;break-after:page;page-break-after:always;overflow:hidden}.page.last{break-after:auto;page-break-after:auto}' +
    '.run-head{height:88px;flex:0 0 88px;display:flex;align-items:center;gap:14px;margin-bottom:3px}.side{flex:0 0 82px;height:82px;display:flex;flex-direction:column;align-items:center;justify-content:center}.qr{width:82px;height:82px;display:block;image-rendering:pixelated;border:0;padding:0}.page-side b{font-size:17px;font-weight:900;line-height:1.2}.page-side small{font-size:9px;font-weight:700;margin-top:3px;white-space:nowrap}.hero{flex:1;min-width:0;height:82px;display:flex;flex-direction:column;justify-content:center}.hero-top{display:flex;align-items:flex-start;gap:34px;margin-bottom:7px;white-space:nowrap}.hero-title small{display:block;font-size:9px;font-weight:800;line-height:1.2;margin-bottom:1px}.hero-title b{display:block;font-size:29px;line-height:1;font-weight:900;letter-spacing:.2px}.hero-wave{font-family:Menlo,Consolas,monospace}.hero-channel{font-family:Menlo,Consolas,monospace}.hero-metrics{display:grid;grid-template-columns:1.5fr .8fr .8fr .8fr;gap:9px;align-items:start}.hero-metrics small{display:block;font-size:9px;font-weight:800;line-height:1.25;margin-bottom:1px}.hero-metrics b{display:block;font-size:13px;line-height:1.3;font-weight:900;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}' +
    'table{width:100%;border-collapse:collapse;table-layout:fixed;border:2px solid #000}col.seq-col{width:8%}col.loc-col{width:33%}col.sku-col{width:29%}col.qty-col{width:15%}col.note-col{width:15%}' +
    'th{background:#fff;color:#000;text-align:center;font-size:15px;font-weight:900;padding:6px 7px;border:2px solid #000}' +
    'td{padding:5px 7px;border:2px solid #000;background:#fff;color:#000;vertical-align:middle;text-align:center}.seq{font-size:17px;font-weight:900;text-align:center;font-variant-numeric:tabular-nums}.loc{font-size:16px;font-weight:800;font-family:Menlo,Consolas,monospace;text-align:left}.sku{font-size:17px;font-weight:900;text-align:left}.qty{font-size:20px;font-weight:900;text-align:center;font-variant-numeric:tabular-nums}.note{text-align:center}' +
    '.foot{margin-top:auto;padding-top:3px;display:flex;gap:12px;align-items:baseline;font-size:11px;font-weight:700;white-space:nowrap}.foot b{font-size:12px;font-weight:900}.pager{margin-left:auto}' +
    '</style></head><body>' + pages + '</body></html>';
}

function toggleHtml() {
  return '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>打印波次 · 自定义拣货单开关样稿</title><style>' +
    '*{box-sizing:border-box}body{margin:0;min-height:100vh;background:#0b1020;color:#e8eefc;font-family:"PingFang SC","Hiragino Sans GB","Microsoft YaHei",sans-serif;display:flex;align-items:center;justify-content:center}' +
    '.panel{width:430px;padding:24px;border:1px solid #28324d;border-radius:18px;background:#111831;box-shadow:0 20px 50px #0008}.head{display:flex;justify-content:space-between;align-items:baseline;margin-bottom:18px}.head b{font-size:15px}.head span{font-size:11px;color:#8b9abc}' +
    '.grid{display:grid;grid-template-columns:1fr 1fr;gap:7px}.bb{position:relative;min-height:42px;padding:0 10px;border:1px solid #33415f;border-radius:10px;background:#18233d;color:#e8eefc;font:inherit;font-size:13px;font-weight:750;cursor:pointer}' +
    '.bb.mode{width:100%;text-align:center;color:#aebbd5;background:#18233d}.bb.mode.active{color:#e8eefc;border-color:#64748b;background:#243552}' +
    '.bb.primary{background:#86efac;color:#082018;border-color:transparent}' +
    '.print-wrap{position:relative}.print-wrap>.bb.mode{clip-path:polygon(0 0,calc(100% - 31px) 0,100% 31px,100% 100%,0 100%)}' +
    '.custom-toggle{position:absolute;top:0;right:0;width:29px;height:29px;min-height:0;padding:0;clip-path:polygon(0 0,100% 0,100% 100%);border-radius:0 10px 0 0;border:0;background:#fbbf24;color:#241b07;display:grid;place-items:center;cursor:pointer}' +
    '.custom-toggle svg{position:absolute;top:3px;right:3px;width:12px;height:12px}.custom-toggle[aria-pressed="true"]{background:#fbbf24;color:#241b07}.custom-toggle[aria-pressed="false"]{background:#33415f;color:#9aa8c2}' +
    '.hint{display:flex;gap:8px;align-items:flex-start;margin-top:15px;color:#8b9abc;font-size:11px;line-height:1.6}.dot{width:7px;height:7px;border-radius:50%;background:#fbbf24;margin-top:5px;flex:0 0 auto}' +
    '</style></head><body><div class="panel"><div class="head"><b>WMS 联动</b><span>打印波次 · 样稿</span></div><div class="grid">' +
    '<button class="bb mode">全量分析</button><button class="bb mode">生成波次</button>' +
    '<div class="print-wrap"><button class="bb mode active">打印波次</button><button class="bb custom-toggle" aria-label="自定义拣货单模式" aria-pressed="true" title="自定义拣货单：开启"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linejoin="round"><path d="M5 4h14v16H5zM8 8h8M8 12h8M8 16h5"/></svg></button></div>' +
    '<button class="bb mode">批量拣货</button></div><div class="hint"><span class="dot"></span><span><b style="color:#fbbf24">自定义拣货单已开启</b><br>打印波次不再读取 WMS 站方汇总拣货单，而是根据订单文件生成各分段的 SKU / 库位 / 数量 PDF。</span></div></div></body></html>';
}

function printPdfs(files) {
  return T.withChrome({}, async function (chrome) {
    const d = T.createDriver(await T.connectCdp({ chrome }), { pollTries: 240 });
    const { send } = d;
    await d.enablePage();
    for (const item of files) {
      await send('Page.navigate', { url: 'file://' + item.html });
      await d.poll('document.readyState', 'complete');
      await new Promise(function (r) { setTimeout(r, 250); });
      const res = await send('Page.printToPDF', {
        printBackground: true,
        preferCSSPageSize: true,
        marginTop: 0, marginBottom: 0, marginLeft: 0, marginRight: 0
      });
      fs.writeFileSync(item.pdf, Buffer.from(res.data, 'base64'));
      console.log('PDF', path.relative(OUT, item.pdf));
    }
  });
}

(async function () {
  fs.mkdirSync(HTML_DIR, { recursive: true });
  fs.mkdirSync(PDF_DIR, { recursive: true });
  const sample = readSample();
  let wanted;
  if (REAL) {
    // 实际文件可能全部是混件；优先展示 CBT 与 0024，各取第一个混件分段。
    wanted = [];
    ['CBT', '0024', 'Gofo', 'USPS', 'SpeedX', 'SwiftX'].forEach(function (id) {
      if (wanted.length >= 2) return;
      const ch = sample.byChannel.get(id);
      const seg = ch && ch.segments.filter(function (s) { return s.kind === 'mix' || s.kind === 'paper'; })[0];
      if (seg) wanted.push([id, seg.name]);
    });
    if (wanted.length < 2) throw new Error('实际文件不足两个 paper/mix 分段');
  } else {
    wanted = [
      ['SwiftX', '单件paper-1'],
      ['CBT', '混件1'],
      ['0024', '混件1']
    ];
  }
  const segments = [];
  wanted.forEach(function (pair) {
    const ch = sample.byChannel.get(pair[0]);
    const seg = ch && ch.segments.filter(function (s) { return s.name === pair[1]; })[0];
    if (!seg) throw new Error('找不到分段：' + pair.join('/'));
    segments.push({ ch: ch, seg: seg });
  });
  const files = [];
  segments.forEach(function (item, i) {
    const s = buildSegment(item.ch, item.seg, sample.details, i);
    const base = s.waveNo + '-' + s.channel + '-' + s.segment.replace(/[\\/:*?"<>|]/g, '');
    const htmlPath = path.join(HTML_DIR, base + '.html');
    const pdfPath = path.join(PDF_DIR, base + '.pdf');
    fs.writeFileSync(htmlPath, html(s));
    files.push({ html: htmlPath, pdf: pdfPath });
  });
  fs.writeFileSync(path.join(HTML_DIR, 'toggle-mockup.html'), toggleHtml());
  await printPdfs(files);
  await T.withChrome({}, async function (chrome) {
    const d = T.createDriver(await T.connectCdp({ chrome }), { pollTries: 240 });
    const { send } = d;
    await d.enablePage();
    await send('Emulation.setDeviceMetricsOverride', { width: 560, height: 440, deviceScaleFactor: 1, mobile: false });
    await send('Page.navigate', { url: 'file://' + path.join(HTML_DIR, 'toggle-mockup.html') });
    await d.poll('document.readyState', 'complete');
    await new Promise(function (r) { setTimeout(r, 200); });
    const shot = await send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(path.join(OUT, 'toggle-mockup.png'), Buffer.from(shot.data, 'base64'));
    console.log('PNG', path.relative(OUT, path.join(OUT, 'toggle-mockup.png')));
  });
  console.log('segments', segments.map(function (x) { return x.ch.id + '/' + x.seg.name; }).join(', '));
})().catch(function (e) { console.error(e); process.exitCode = 1; });
