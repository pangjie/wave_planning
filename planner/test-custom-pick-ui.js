/* 自定义拣货单入口：打印波次右上角开关，提交本地清单，不携带 WMS 打印波次参数。 */
'use strict';
const path=require('path');
const T=require('./test-helpers.js');
const {createMockServer}=require('./mock-wms-server.js');
const P=T.paths(__dirname);
const FILE='/Users/jp/Downloads/ParcelOutbound_20261126013251.xlsx';
const mock=createMockServer({samplePath:P.sample,htmlSource:path.join(__dirname,'..','wms/project/frontend/dist/index.html')});
(async()=>{const site=await mock.listen();try{await T.withChrome({allowedOrigins:[site]},async chrome=>{
 const d=T.createDriver(await T.connectCdp({chrome}),{pollTries:300});const {evalJs,poll,send}=d;await d.enablePage();
 await send('Emulation.setDeviceMetricsOverride',{width:1500,height:1000,deviceScaleFactor:1,mobile:false});
 await send('Page.navigate',{url:site+'/'});await poll('document.readyState','complete');await poll('!!window.__dshTest&&window.__dshTest.wms.available',true);
 await evalJs(T.importFileExpr(FILE));await poll('window.__dshTest.state.records.length',8943,300,100);
 await evalJs(`(function(){var st=window.__dshTest.state;var a=window.__dshTest.curAnalysis();var c=a.channels.find(function(x){return x.id==='CBT'});var s=c.segments.find(function(x){return x.kind==='mix'});st.waveNos.set('CBT|'+s.name,'WDEMO-CBT-1');document.getElementById('wmsWaves').value='WDEMO-CBT-1';})()`);
 await evalJs(`document.getElementById('wmsPrint').click();true`);await poll(`window.__dshTest.wms.mode`,'print_waves');
 await evalJs(`document.getElementById('wmsCustomPick').click();true`);await poll(`window.__dshTest.wms.customPick`,true);
 await evalJs(`document.getElementById('wmsRun').click();true`);
 for(let i=0;i<100&&!mock.requests.some(r=>r.mode==='print_waves');i++) await T.sleep(50);
 const req=mock.requests.find(r=>r.mode==='print_waves');
 T.assert(req&&req.custom_pick===true,'自定义拣货单请求未开启: '+JSON.stringify(req&&{mode:req.mode,custom:req.custom_pick}));
 T.assert(req.custom_pick_items&&req.custom_pick_items.length===1&&req.custom_pick_items[0].wave_no==='WDEMO-CBT-1','自定义拣货单清单缺失: '+JSON.stringify(req.custom_pick_items&&req.custom_pick_items.slice(0,1)));
 T.assert(req.custom_pick_items[0].rows.length>0&&req.custom_pick_items[0].channel==='CBT'&&req.custom_pick_items[0].kind==='mix','自定义拣货单内容错误');
 console.log('✔ 自定义拣货单开关、本地清单提交、CBT 混件内容通过');
});}finally{await mock.close();}})().catch(e=>{console.error('✘ 测试失败:',e&&e.message?e.message:e);process.exitCode=1;});
