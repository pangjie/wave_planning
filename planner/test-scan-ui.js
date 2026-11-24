/* 扫描优先 UI：斜切入口、请求模式、顺序和无强制跟随打印。 */
'use strict';
const path=require('path');
const T=require('./test-helpers.js');
const {createMockServer}=require('./mock-wms-server.js');
const P=T.paths(__dirname);
const mock=createMockServer({samplePath:P.sample,htmlSource:path.join(__dirname,'..','wms/project/frontend/dist/index.html')});
(async()=>{
 const site=await mock.listen();
 try{await T.withChrome({allowedOrigins:[site]},async chrome=>{
  const d=T.createDriver(await T.connectCdp({chrome}),{pollTries:240});const {evalJs,poll,send}=d;await d.enablePage();
  await send('Emulation.setDeviceMetricsOverride',{width:1440,height:950,deviceScaleFactor:1,mobile:false});
  await send('Page.navigate',{url:site+'/'});await poll('document.readyState','complete');await poll('!!window.__dshTest&&window.__dshTest.wms.available',true);
  await evalJs(T.importFileExpr(P.sample));await poll('window.__dshTest.state.records.length>0',true,300,100);
  await evalJs(`window.__dshTest.setUnifiedParam('paperSegs',3);document.getElementById('wmsGenerate').click();true`);
  await poll(`window.__dshTest.wms.mode`,'generate_waves');
  const ui=JSON.parse(await evalJs(`JSON.stringify((function(){var split=document.getElementById('wmsRunSplit'),run=document.getElementById('wmsRun');return {split:!split.hidden,run:!run.hidden,left:document.getElementById('wmsRunChannel').textContent,right:document.getElementById('wmsRunScan').textContent,disabled:document.getElementById('wmsRunScan').disabled};})())`));
  T.assert(ui.split&&!ui.run&&ui.left==='渠道优先'&&ui.right==='扫描优先'&&!ui.disabled,'斜切入口状态错误: '+JSON.stringify(ui));
  mock.requests.length=0;
  await evalJs(`document.getElementById('wmsRunScan').click();true`);
  for(let i=0;i<100&&!mock.requests.some(r=>r.mode==='generate_waves');i++) await T.sleep(50);
  const req=mock.requests.find(r=>r.mode==='generate_waves');
  T.assert(req&&req.generation_mode==='scan','扫描优先请求模式错误: '+JSON.stringify(req&&{mode:req.generation_mode}));
  T.assert(req.follow_print===false,'未开启跟随时不得强制打印: '+JSON.stringify({follow:req&&req.follow_print}));
  const kinds=(req.segments||[]).map(s=>s.kind);
  const firstLower=kinds.findIndex(k=>k==='hot'||k==='multi');
  T.assert(firstLower>0&&kinds.slice(0,firstLower).every(k=>k==='paper'||k==='mix')&&kinds.slice(firstLower).every(k=>k==='hot'||k==='multi'),'扫描优先分段顺序错误: '+JSON.stringify(kinds));
  // 模拟上半区完成事件：任务仍在运行，前端应立即提交上半区规划导出。
  const job=[...mock.jobs.values()].find(j=>j.mode==='generate_waves');
  T.assert(!!job,'未找到模拟生成任务');
  const upper=req.segments.filter(s=>s.kind==='paper'||s.kind==='mix').map((s,i)=>({
    channel:s.channel,seg_name:s.seg_name,wave_no:'WUPPER'+i,order_count:(s.order_nos||[]).length
  }));
  job.status='running';job.scan_phase='lower_generate';job.generation_mode='scan';
  job.events=job.events||[];
  job.events.push({stage:'scan_upper_complete',message:'上半区已生成，立即导出上半区波次规划。',at:new Date().toISOString()});
  job.result={mode:'generate_waves',segments:upper,generated_count:upper.length,failed_count:0};
  for(let i=0;i<120&&!mock.requests.some(r=>r.mode==='scan_upper_planning_export');i++) await T.sleep(50);
  const upperReq=mock.requests.find(r=>r.mode==='scan_upper_planning_export');
  T.assert(upperReq&&job.scan_upper_planning_file,'上半区规划未立即导出: '+JSON.stringify(mock.requests.slice(-2)));
  const link=await evalJs(`(function(){var a=Array.from(document.querySelectorAll('#wmsLog a')).find(function(x){return x.textContent.indexOf('上半区波次规划')>=0;});return a?{text:a.textContent,href:a.getAttribute('href')}:null;})()`);
  T.assert(link&&decodeURIComponent(link.href).indexOf('波次规划-上半区-')>=0,'上半区规划下载链接缺失: '+JSON.stringify(link));
  // 上半区 PDF 合并完成后，即使任务仍在下半区运行，也必须立即出现下载链接。
  job.scan_upper_merged_file='outputs/upper-summary.pdf';
  for(let i=0;i<40&&!await evalJs(`Array.from(document.querySelectorAll('#wmsLog a')).some(function(a){return a.textContent.indexOf('上半区汇总拣货单')>=0;})`);i++) await T.sleep(50);
  const pdfLink=await evalJs(`(function(){var a=Array.from(document.querySelectorAll('#wmsLog a')).find(function(x){return x.textContent.indexOf('上半区汇总拣货单')>=0;});return a?{text:a.textContent,href:a.getAttribute('href')}:null;})()`);
  T.assert(pdfLink&&pdfLink.href.indexOf('/scan-upper-merged')>=0,'上半区合并 PDF 下载链接缺失: '+JSON.stringify(pdfLink));
  console.log('✔ 扫描优先斜切入口、请求顺序、不强制跟随打印、上半区立即导出和合并 PDF 下载通过');
 });}finally{await mock.close();}
})().catch(e=>{console.error('✘ 测试失败:',e&&e.message?e.message:e);process.exitCode=1;});
