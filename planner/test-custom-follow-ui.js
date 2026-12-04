/* 生成波次 + 跟随打印 + 自定义拣货单：请求只携带分段拣货清单，不带 print 模式字段。 */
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
 await evalJs(`document.getElementById('wmsFollowPrint').click();document.getElementById('wmsCustomPick').click();document.getElementById('wmsGenerate').click();true`);
 await poll(`window.__dshTest.wms.mode`,'generate_waves');await poll(`window.__dshTest.wms.customPick`,true);await poll(`window.__dshTest.wms.followPrint`,true);
 await evalJs(`document.getElementById('wmsRunChannel').click();true`);
 for(let i=0;i<120&&!mock.requests.some(r=>r.mode==='generate_waves');i++) await T.sleep(50);
 const req=mock.requests.find(r=>r.mode==='generate_waves');
 T.assert(req,'未提交生成任务');
 T.assert(req.follow_print===true&&req.custom_follow_print===true,'跟随打印未携带自定义标记: '+JSON.stringify({follow:req.follow_print,custom:req.custom_follow_print}));
 T.assert(!req.custom_pick,'生成任务不应携带打印模式 custom_pick');
 T.assert(Array.isArray(req.custom_pick_segments)&&req.custom_pick_segments.length>0,'自定义跟随分段清单缺失');
 T.assert(req.custom_pick_segments.every(s=>s.kind==='paper'||s.kind==='mix')&&req.custom_pick_segments.some(s=>s.channel==='CBT')&&req.custom_pick_segments[0].rows.length>0,'自定义跟随分段内容错误');
 console.log('✔ 自定义跟随打印请求携带分段清单，使用生成波次流程');
});}finally{await mock.close();}})().catch(e=>{console.error('✘ 测试失败:',e&&e.message?e.message:e);process.exitCode=1;});
