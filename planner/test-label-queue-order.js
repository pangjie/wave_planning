/* 面单准备队列必须按页面渠道顺序，而不是全局波次号顺序。 */
'use strict';
const path=require('path');
const T=require('./test-helpers.js');
const {createMockServer}=require('./mock-wms-server.js');
const P=T.paths(__dirname);
const mock=createMockServer({samplePath:P.sample,htmlSource:path.join(__dirname,'..','波次规划工具.html')});
(async()=>{const site=await mock.listen();try{await T.withChrome({allowedOrigins:[site]},async chrome=>{
 const d=T.createDriver(await T.connectCdp({chrome}),{pollTries:300});const {evalJs,poll,send}=d;await d.enablePage();
 await send('Page.navigate',{url:site+'/'});await poll('document.readyState','complete');await poll('!!window.__dshTest',true);
 await evalJs(`document.getElementById('btnLabelPrint').click();true`);
 await poll(`document.getElementById('labelPrintPanel').hidden`,false);
 const rows=[
  ['渠道类型','波次号','类型','SKU数量','应拣单数','应拣件数'],
  ['CBT爆品','W0092612990004','爆品',1,1,1],
  ['普通爆品','W0092612990001','爆品',1,1,1],
  ['YanWen爆品','W0092612990003','爆品',1,1,1],
  ['CBT爆品','W0092612990002','爆品',1,1,1]
 ];
 await evalJs(`(function(){var wb=XLSX.utils.book_new();var rows=${JSON.stringify(rows)};XLSX.utils.book_append_sheet(wb,XLSX.utils.aoa_to_sheet(rows),'波次表');var out=XLSX.write(wb,{type:'array',bookType:'xlsx'});window.__dshTest.labelPrintLoadBuffer(out,'queue-order.xlsx');return true;})()`);
 await poll(`document.querySelectorAll('#labelPrintBody .label-wave').length`,4,300,50);
 T.assert(await evalJs(`document.querySelectorAll('#labelPrintBody .label-channel').length`)===3,'测试规划应有 3 个渠道');
 await evalJs(`document.getElementById('labelPrintQueue').click();true`);
 for(let i=0;i<120&&!mock.requests.some(r=>r.mode==='print_waves'&&r.label_prepare);i++) await T.sleep(50);
 const req=mock.requests.find(r=>r.mode==='print_waves'&&r.label_prepare);
 T.assert(!!req,'点击队列打印应提交 label_prepare 任务');
 T.assert(Array.isArray(req.label_items),'label_items 应为数组');
 const got=req.label_items.map(x=>x.wave_no);
 const want=['W0092612990004','W0092612990002','W0092612990001','W0092612990003'];
 T.assert(JSON.stringify(got)===JSON.stringify(want),'队列应按渠道顺序（CBT→普通→YanWen），不是波次号顺序: '+JSON.stringify(got));
 T.assert(got.join(',')!==['W0092612990001','W0092612990002','W0092612990003','W0092612990004'].join(','),'不得按波次号排序');
 console.log('✔ 面单准备队列按页面渠道顺序入队，而非全局波次号顺序');
});}finally{await mock.close();}})().catch(e=>{console.error('✘ 测试失败:',e&&e.message?e.message:e);process.exitCode=1;});
