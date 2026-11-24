/* 扫描优先：波次表上半区单件/混件 + 下半区爆品/多件，waveRefs 与分区顺序一致。 */
'use strict';
const fs=require('fs'), path=require('path');
global.XLSX=require('./vendor/xlsx.full.min.js');
const C=require('./core.js');
const wb=XLSX.read(fs.readFileSync(path.join(__dirname,'..','sample','ParcelOutbound_20260815193913.xlsx')),{type:'buffer'});
const loc=C.locateSheet(wb);const br=C.buildRecords(loc.rows.slice(1),C.mapHeaders(loc.rows[0]));
const a=C.analyze(br.records,br.qtyMap,'normal',()=>C.DEFAULT_UNIFIED,true,'sku',{});
const chSel=new Set(a.channels.map(c=>c.id));const segSel=new Set();
a.channels.forEach(c=>c.segments.forEach(s=>segSel.add(c.id+'|'+s.name)));
const selectedSegs=[];a.channels.forEach(c=>{if(!chSel.has(c.id))return;c.segments.forEach(s=>{if(segSel.has(c.id+'|'+s.name))selectedSegs.push(s);});});
const scan=C.buildExport(a,{channelSelected:chSel,segSelected:segSel,waveNos:null,generationMode:'scan'});
const table=scan.sheets.find(s=>s.name==='波次表');
const refs=table.waveRefs;
if(refs.length!==selectedSegs.length) throw new Error('waveRefs 数量不符');
const kinds=refs.map(r=>r.kind);
const firstLower=kinds.findIndex(k=>k==='hot'||k==='multi');
if(firstLower<0) throw new Error('缺少下半区');
if(kinds.slice(0,firstLower).some(k=>k!=='paper'&&k!=='mix')) throw new Error('上半区混入爆品/多件');
if(kinds.slice(firstLower).some(k=>k!=='hot'&&k!=='multi')) throw new Error('下半区混入单件/混件');
const labels=table.aoa.map(r=>String(r[0]||''));
if(!labels.some(x=>x.indexOf('单件 + 混件（扫描优先）')>=0)) throw new Error('缺上半区标题');
if(!labels.some(x=>x.indexOf('爆品 + 多件（扫描优先）')>=0)) throw new Error('缺下半区标题');
for(const ref of refs){const row=table.aoa[ref.row];if(!row||row[2]!==''||row[6]===undefined) throw new Error('行无效');}
const channel=C.buildExport(a,{channelSelected:chSel,segSelected:segSel,waveNos:null,generationMode:'channel'});
const ctable=channel.sheets.find(s=>s.name==='波次表');
if(ctable.waveRefs.some(r=>r.kind!=='paper'&&r.kind!=='mix'&&r.kind!=='hot'&&r.kind!=='multi')) throw new Error('渠道波次分类异常');
console.log('✔ 扫描优先波次表上下分区、waveRefs 顺序与分类通过');
