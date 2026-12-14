/* 面单打印页面：空蒙板、导入真实波次规划、渠道/分类/波次与打印按钮渲染。 */
'use strict';
const fs=require('fs');
const path=require('path');
const T=require('./test-helpers.js');
const {createMockServer}=require('./mock-wms-server.js');
const P=T.paths(__dirname);
const PLAN=process.env.WAVE_PLAN || T.paths(__dirname).labelPlanFixture;
const mock=createMockServer({samplePath:P.sample,htmlSource:path.join(__dirname,'..','波次规划工具.html')});
(async()=>{const site=await mock.listen();try{await T.withChrome({allowedOrigins:[site]},async chrome=>{
 const d=T.createDriver(await T.connectCdp({chrome}),{pollTries:300});const {evalJs,poll,send}=d;await d.enablePage();
 await send('Emulation.setDeviceMetricsOverride',{width:1500,height:1000,deviceScaleFactor:1,mobile:false});
 await send('Page.navigate',{url:site+'/'});await poll('document.readyState','complete');await poll('!!window.__dshTest',true);
 await evalJs(`document.getElementById('btnLabelPrint').click();true`);
 await poll(`document.getElementById('labelPrintPanel').hidden`,false);
 await poll(`document.getElementById('out').hidden`,true);
 await poll(`document.getElementById('labelPrintMask').hidden`,false);
 T.assert(await evalJs(`document.getElementById('labelPrintMatrix').hidden`),'空状态不应显示表格');
 const b64=fs.readFileSync(PLAN).toString('base64');
 await evalJs(`window.__dshTest.labelPrintLoadBuffer(Uint8Array.from(atob('${b64}'),c=>c.charCodeAt(0)).buffer,'波次规划_2026-11-25_0700_自定义拣货单.xlsx')`);
 await poll(`document.getElementById('labelPrintMask').hidden`,true,300,50);
 await poll(`document.querySelectorAll('#labelPrintBody .label-wave-print').length`,49,300,50);
 const info=await evalJs(`({rows:document.querySelectorAll('#labelPrintBody tr').length, waves:document.querySelectorAll('#labelPrintBody .label-wave').length, printers:document.querySelectorAll('#labelPrintBody .label-wave-print').length, channels:[...document.querySelectorAll('#labelPrintBody .label-channel')].map(e=>e.textContent), first:document.querySelector('#labelPrintBody tr td:last-child .label-wave-no').textContent, checks:document.querySelectorAll('#labelPrintBody input,#labelPrintBody .tog,#labelPrintBody .stepper,#labelPrintBody .aval,#labelPrintBody #headerModeToggle').length})`);
 T.assert(info.rows>0,'无渠道行');T.assert(info.waves===49&&info.printers===49,'波次数/按钮数错误: '+JSON.stringify(info));
 T.assert(info.channels.includes('普通')&&info.channels.includes('YanWen'),'渠道错误: '+info.channels.join(','));
 T.assert(info.channels[0]==='CBT'&&info.channels[1]==='普通'&&info.channels[2]==='YanWen'&&info.channels[3]==='USPS','固定渠道顺序错误: '+info.channels.join(','));
 T.assert(info.checks===0,'面单打印不应渲染配置/勾选/归并控件');
 // 分类列勾选：取消暴品后整列灰且打印按钮禁用，再恢复。
 await evalJs(`document.querySelector('[data-label-kind-toggle="hot"]').click();true`);
 await poll(`document.querySelectorAll('#labelPrintBody .label-wave.kind-off').length>0`,true,100,50);
 T.assert(await evalJs(`document.querySelectorAll('#labelPrintBody .label-wave.kind-off .label-wave-print:disabled').length===document.querySelectorAll('#labelPrintBody .label-wave.kind-off').length`),'取消分类后整列打印按钮应禁用');
 await evalJs(`document.querySelector('[data-label-kind-toggle="hot"]').click();true`);
 await poll(`document.querySelectorAll('#labelPrintBody .label-wave.kind-off').length`,0,100,50);
 T.assert(!(await evalJs(`document.getElementById('labelPrintQueue').disabled`)),'导入后队列打印应可用');
 T.assert(/^W009261125/.test(info.first),'波次号位置错误: '+info.first);
 const uspsOrder=JSON.parse(await evalJs(`(function(){
   var wb=XLSX.utils.book_new();
   var rows=[['渠道类型','波次号','类型','SKU数量','应拣单数','应拣件数'],
     ['普通单件','W0092611250101','单件paper',1,1,1],
     ['USPS-H单件','W0092611250102','单件paper',1,1,1],
     ['USPS-G单件','W0092611250103','单件paper',1,1,1],
     ['CBT单件','W0092611250104','单件paper',1,1,1]];
   XLSX.utils.book_append_sheet(wb,XLSX.utils.aoa_to_sheet(rows),'波次表');
   return JSON.stringify(window.__dshTest.labelPrintParseWorkbook(wb,'usps.xlsx').channels.map(function(c){return c.channel;}));
 })()`));
 T.assert(uspsOrder.join(',')==='CBT,普通,USPS-H,USPS-G','USPS-H/G 固定渠道顺序错误: '+uspsOrder.join(','));
 const styleInfo=await evalJs(`(function(){
   var tags=[...document.querySelectorAll('#labelPrintBody .label-wave')];var tag=tags.find(function(t){return t.querySelector('.label-wave-no').textContent==='W0092611250012';});
   var cell=tag.closest('td'), ch=document.querySelector('#labelPrintBody .label-channel');
   var ps=getComputedStyle(tag.querySelector('.label-wave-print'));
   var tr=tag.getBoundingClientRect(),cr=cell.getBoundingClientRect(),pr=tag.querySelector('.label-wave-print').getBoundingClientRect();
   var waveNo=tag.querySelector('.label-wave-no');
   return JSON.stringify({tagW:tr.width,cellW:cr.width,centerDelta:(tr.left+tr.width/2)-(cr.left+cr.width/2),chW:ch.getBoundingClientRect().width,chc:getComputedStyle(ch).getPropertyValue('--chc'),clip:ps.clipPath,border:ps.borderLeftWidth,printW:pr.width,nativeTitle:waveNo.hasAttribute('title'),waveSize:parseFloat(getComputedStyle(waveNo).fontSize),metrics:[...tag.querySelectorAll('.label-wave-metric')].map(function(m){return m.innerText.replace(/\\s+/g,' ').trim();}),hrule:tag.querySelectorAll('.label-wave-hrule').length,vrules:tag.querySelectorAll('.label-wave-vrule').length,hasTip:!!document.getElementById('labelWaveTip')});
 })()`);
 const si=JSON.parse(styleInfo);
 T.assert(si.tagW < si.cellW-8,'波次标签不应顶满列宽: '+styleInfo);
 T.assert(Math.abs(si.centerDelta)<2,'波次标签应水平居中: '+styleInfo);
 T.assert(Math.abs(si.chW-92)<1,'渠道标签宽度应与规划页一致: '+styleInfo);
 T.assert(si.chc!=='#8b949e','渠道标签应使用渠道色: '+styleInfo);
 T.assert(si.clip==='none'&&si.border==='0px','打印按钮应为窄图标且无左竖栏: '+styleInfo);
 T.assert(si.printW>=18&&si.printW<=22,'打印按钮应约 20px 宽: '+styleInfo);
 T.assert(si.waveSize===15,'波次号字号应为 15px: '+styleInfo);
 T.assert(si.hrule===1&&si.vrules===2,'横线/三围竖线结构错误: '+styleInfo);
 T.assert(si.metrics.length===3&&/ORDERS 39/.test(si.metrics[0])&&/SKUs 48/.test(si.metrics[1])&&/PICKS 96/.test(si.metrics[2]),'三围文字/数字错误: '+styleInfo);
 T.assert(!si.hasTip,'不应再渲染悬浮三围 tag: '+styleInfo);
 T.assert(!si.nativeTitle,'波次号不应使用浏览器原生 title: '+styleInfo);
 // 拖动第一个渠道到第二行后，顺序应立即变化。
 await evalJs(`(function(){var body=document.getElementById('labelPrintBody'),rows=body.querySelectorAll('.label-print-row'),from=rows[0].querySelector('.label-channel'),to=rows[1],dt=new DataTransfer();from.dispatchEvent(new DragEvent('dragstart',{bubbles:true,dataTransfer:dt}));var r=to.getBoundingClientRect();to.dispatchEvent(new DragEvent('dragover',{bubbles:true,clientY:r.top+r.height-2,dataTransfer:dt}));to.dispatchEvent(new DragEvent('drop',{bubbles:true,clientY:r.top+r.height-2,dataTransfer:dt}));from.dispatchEvent(new DragEvent('dragend',{bubbles:true,dataTransfer:dt}));return true;})()`);
 await poll(`document.querySelector('#labelPrintBody .label-channel').textContent`,'普通');
 T.assert(await evalJs(`document.querySelectorAll('#labelPrintBody .label-channel')[1].textContent`)==='CBT','渠道拖动后顺序错误');
 // 日志中的“面单打印”标签：用同一份规划 Blob 触发标签加载路径。
 await evalJs(`(function(){var b=Uint8Array.from(atob('${b64}'),c=>c.charCodeAt(0));var u=URL.createObjectURL(new Blob([b],{type:'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'}));var line=document.createElement('div');line.className='ev link';var a=document.createElement('a');a.href=u;a.textContent='下载波次规划：test.xlsx';line.appendChild(a);line.appendChild(window.__dshTest.labelPrintLinkTag(u,'test.xlsx'));document.getElementById('wmsLog').appendChild(line);document.querySelector('#wmsLog .label-print-link').click();return true;})()`);
 await poll(`document.getElementById('labelPrintMask').hidden`,true,300,50);
 T.assert(await evalJs(`document.querySelectorAll('#labelPrintBody .label-wave-print').length`)===49,'日志面单打印标签导入后波次数量错误');


 // 已打印且被清退：保留已打印标记，标签进入灰色未准备状态。
 await evalJs(`(function(){
   var wave='W0092611250013';
   window.__dshTest.labelPrintPrepared.delete(wave);
   window.__dshTest.labelPrintPrinted.add(wave);
   window.__dshTest.labelPrintApplyStates();
   return true;
 })()`);
 const evictedVisual=JSON.parse(await evalJs(`(function(){var tag=[...document.querySelectorAll('#labelPrintBody .label-wave')].find(function(t){return t.dataset.wave==='W0092611250013';});return JSON.stringify({gray:tag.classList.contains('printed-evicted'),ready:tag.classList.contains('ready'),mark:!!tag.querySelector('.label-printed-mark')});})()`));
 T.assert(evictedVisual.gray&&!evictedVisual.ready&&evictedVisual.mark,'已打印清退样式错误: '+JSON.stringify(evictedVisual));
 // 当前 CUPS 交互：点击打印按钮打开可用打印机列表，不打开 PDF。
 await poll(`document.querySelectorAll('#labelPrintPanel [data-label-print-printer]').length`,2,200,50);
 await evalJs(`(function(){
   var wave='W0092611250012';
   window.__dshTest.labelPrintPrepared.set(wave,{jobId:'job-test'});
   window.__dshTest.labelPrintApplyStates();
   document.querySelector('#labelPrintBody .label-wave[data-wave="'+wave+'"] .label-wave-print').click();
   return true;
 })()`);
 await poll(`document.getElementById('labelPrintPicker').hidden`,false,100,50);
 T.assert(await evalJs(`document.querySelectorAll('[data-label-print-pick]').length`)===2,'打印机选择列表数量错误');
 T.assert(await evalJs(`Array.from(document.querySelectorAll('[data-label-print-pick]')).every(function(b){return !b.disabled;})`),'空闲打印机应可选');
 await evalJs(`document.body.click();true`);
 await poll(`document.getElementById('labelPrintPicker').hidden`,true,100,50);
 // PDF 是虚拟输出项：勾选后进入打印机候选，但不占用 CUPS 打印机。
 T.assert(await evalJs(`document.querySelectorAll('[data-label-print-pdf]').length`)===1,'顶部应有 PDF 选项');
 await evalJs(`document.querySelector('[data-label-print-pdf]').click();true`);
 await poll(`document.querySelector('[data-label-print-pdf]').checked`,true,100,50);
 T.assert(await evalJs(`JSON.parse(localStorage.getItem('label-print-printers')).indexOf('__pdf__')>=0`),'PDF 选择应持久化');
 await evalJs(`document.querySelector('#labelPrintBody .label-wave[data-wave="W0092611250012"] .label-wave-print').click();true`);
 await poll(`document.getElementById('labelPrintPicker').hidden`,false,100,50);
 T.assert(await evalJs(`document.querySelectorAll('[data-label-print-pick]').length`)===3,'含 PDF 的打印机列表数量错误');
 T.assert(await evalJs(`!!document.querySelector('[data-label-print-pick="__pdf__"]:not(:disabled)')`),'PDF 选项应可用');
 await evalJs(`document.body.click();true`);
 await poll(`document.getElementById('labelPrintPicker').hidden`,true,100,50);
 // 只勾选 PDF 时不需要选择打印机，直接请求最终面单 PDF。
 for(let i=0;i<6;i++){await evalJs(`(function(){var x=document.querySelector('[data-label-print-printer]:checked');if(x)x.click();return !!x;})()`);}
 await poll(`Array.from(document.querySelectorAll('[data-label-print-printer]')).every(function(i){return !i.checked;})`,true,100,50);
 await evalJs(`document.querySelector('#labelPrintBody .label-wave[data-wave="W0092611250012"] .label-wave-print').click();true`);
 await poll(`window.__dshTest.wms && true`,true,100,50);
 for(let i=0;i<80&&!mock.requests.some(r=>r.mode==='label_file');i++) await T.sleep(50);
 T.assert(mock.requests.some(r=>r.mode==='label_file'&&r.wave_no==='W0092611250012'&&r.kind==='processed'),'只选 PDF 时应直接下载最终面单 PDF: '+JSON.stringify(mock.requests.slice(-3)));
 // 长按 3 秒：只选 PDF 时直接保存无插页 PDF。
 await evalJs(`(function(){var btn=document.querySelector('#labelPrintBody .label-wave[data-wave="W0092611250012"] .label-wave-print');var r=btn.getBoundingClientRect();btn.dispatchEvent(new PointerEvent('pointerdown',{bubbles:true,pointerId:77,pointerType:'mouse',button:0,clientX:r.left+5,clientY:r.top+5}));return true;})()`);
 await T.sleep(3200);
 const processedBefore=mock.requests.filter(r=>r.mode==='label_file'&&r.kind==='processed').length;
 await evalJs(`(function(){window.dispatchEvent(new PointerEvent('pointerup',{bubbles:true,pointerId:77,pointerType:'mouse',button:0}));var btn=document.querySelector('#labelPrintBody .label-wave[data-wave="W0092611250012"] .label-wave-print');btn.click();return true;})()`);
 for(let i=0;i<100&&!mock.requests.some(r=>r.mode==='label_file'&&r.kind==='simple');i++) await T.sleep(50);
 T.assert(mock.requests.some(r=>r.mode==='label_file'&&r.wave_no==='W0092611250012'&&r.kind==='simple'),'长按 3 秒应直接请求无插页 PDF: '+JSON.stringify(mock.requests.slice(-3)));
 await T.sleep(300);
 T.assert(mock.requests.filter(r=>r.mode==='label_file'&&r.kind==='processed').length===processedBefore,'长按后的 click 不应再触发插页打印: '+JSON.stringify(mock.requests.slice(-4)));
 // 长按 3 秒且只选一台打印机：提交 CUPS 时 simple=true。
 await evalJs(`(function(){document.querySelector('[data-label-print-pdf]').click();var p=document.querySelector('[data-label-print-printer="_1e_7Label"]');if(!p.checked)p.click();return true;})()`);
 await poll(`document.querySelectorAll('[data-label-print-printer]:checked').length`,1,100,50);
 await evalJs(`(function(){var btn=document.querySelector('#labelPrintBody .label-wave[data-wave="W0092611250012"] .label-wave-print');var r=btn.getBoundingClientRect();btn.dispatchEvent(new PointerEvent('pointerdown',{bubbles:true,pointerId:78,pointerType:'mouse',button:0,clientX:r.left+5,clientY:r.top+5}));return true;})()`);
 await T.sleep(3200);
 await evalJs(`window.dispatchEvent(new PointerEvent('pointerup',{bubbles:true,pointerId:78,pointerType:'mouse',button:0}));true`);
 for(let i=0;i<100&&!mock.requests.some(r=>r.mode==='label_print'&&r.simple);i++) await T.sleep(50);
 T.assert(mock.requests.some(r=>r.mode==='label_print'&&r.wave_no==='W0092611250012'&&r.simple===true),'长按 3 秒应提交无插页 CUPS 打印: '+JSON.stringify(mock.requests.slice(-3)));
 // 旧环境保存的打印机 ID 失效时，应回退到当前默认/可用打印机，而不是空选择。
 await evalJs(`localStorage.setItem('label-print-printers',JSON.stringify(['Old_Machine_Printer']));true`);
 await evalJs(`window.__dshTest.labelPrintLoadPrinters();true`);
 await poll(`JSON.parse(localStorage.getItem('label-print-printers')||'[]').indexOf('_1e_7Label')>=0`,true,200,50);
 T.assert(await evalJs(`document.querySelectorAll('[data-label-print-printer]:checked').length`)===1,'失效打印机选择应回退到单台可用打印机');
 T.assert(await evalJs(`document.querySelectorAll('[data-label-print-printer]:checked')[0].getAttribute('data-label-print-printer')==='_1e_7Label'`),'失效打印机选择应回退到当前首台可用打印机');
 // 用户主动清空选择时，不应被自动回填。
 await evalJs(`localStorage.setItem('label-print-printers','[]');true`);
 await evalJs(`window.__dshTest.labelPrintLoadPrinters();true`);
 await T.sleep(300);
 T.assert(await evalJs(`document.querySelectorAll('[data-label-print-printer]:checked').length`)===0,'主动清空的选择不应被回填');
 console.log('✔ 面单打印空状态、真实规划导入、渠道/分类/波次、打印按钮、CUPS/PDF 选择和日志标签通过');
});}finally{await mock.close();}})().catch(e=>{console.error('✘ 测试失败:',e&&e.message?e.message:e);process.exitCode=1;});
