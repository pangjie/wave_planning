// 浏览器回归：刷新后清空主页面日志窗口；历史记录只在日志详情保留；新产生的截单/任务仍正常进入主日志。
'use strict';
const path=require('path');
const T=require('./test-helpers.js');
const {createMockServer}=require('./mock-wms-server.js');
(async()=>{
 for(const slowPath of ['/api/jobs','/api/schedule']){
  const nowIso=new Date().toISOString();
  const schedule={config:{enabled:false,cutoff_time:'13:00',advance_minutes:30,timezone:'America/New_York'},runs:[{id:'ready',cutoff:nowIso,timezone:'America/New_York',status:'succeeded',filename:'截单订单_今日.xlsx',events:[{at:nowIso,message:'合并校验完成'}],current_events:[]}],browser_busy:false};
  const mock=createMockServer({samplePath:T.paths(__dirname).sample,htmlSource:path.join(__dirname,'..','波次规划工具.html'),schedule,responseDelays:{[slowPath]:300}});
  const finished={id:'finished',mode:'print_waves',status:'succeeded',created_at:nowIso,events:[{at:nowIso,stage:'completed',message:'任务完成'}],wave_nos:['W1'],result:{merged_file:'result.pdf'}};
  mock.jobs.set('finished',finished);
  for(let i=0;i<25;i++) mock.jobs.set('history-'+i,{...finished,id:'history-'+i});
  const site=await mock.listen();
  try{await T.withChrome({allowedOrigins:[site]},async chrome=>{
   const d=T.createDriver(await T.connectCdp({chrome}));await d.enablePage();
   await d.send('Emulation.setDeviceMetricsOverride',{width:1440,height:900,deviceScaleFactor:1,mobile:false});
   await d.send('Page.navigate',{url:site+'/'});
   await d.poll(`window.__dshTest && window.__dshTest.sidebarLogCleared && window.__dshTest.sidebarLogCleared()`,true,20,100);
   await T.sleep(450);
   // 刷新后侧栏日志应为空：不回放历史任务、截单记录、下载链接。
   T.assert(await d.evalJs(`document.querySelectorAll('#wmsLog .ev, #wmsLog .cutoff-log, #wmsLog a').length===0`),'刷新后主页面日志窗口清空');
   T.assert(await d.evalJs(`document.getElementById('wmsLog').scrollTop===0`),'刷新后日志窗口回到顶部');
   T.assert(await d.evalJs(`document.getElementById('wmsState').textContent==='空闲'`),'刷新后状态栏恢复空闲');
   // 历史仍完整保留在日志详情。
   await d.evalJs(`document.getElementById('btnLogDetails').click();true`);
   await d.poll(`!!document.querySelector('[data-log-id="finished"]') && !!document.querySelector('[data-log-id="ready"]')`,true);
   T.assert(await d.evalJs(`!!document.querySelector('#logDetailsContent a[href$="/merged"]')`),'日志详情仍提供历史合并文件');
   T.assert(await d.evalJs(`!!document.querySelector('#logDetailsContent a[href="/api/schedule/runs/ready/file"]')`),'日志详情仍提供截单下载');
   await d.evalJs(`document.getElementById('btnLogDetails').click();true`);
   // 重复恢复不向主日志回放历史。
   await d.evalJs(`window.__dshTest.wms.restoredIds.clear();window.__dshTest.wmsRestore().then(()=>true)`);
   await T.sleep(350);
   T.assert(await d.evalJs(`document.querySelectorAll('#wmsLog .ev, #wmsLog .cutoff-log, #wmsLog a').length===0`),'重复恢复不回放主日志');
   // 刷新后新产生的截单记录仍应进入主日志（只展示新记录，不含旧记录）。
   schedule.runs.unshift({id:'fresh',cutoff:new Date().toISOString(),timezone:'America/New_York',status:'succeeded',filename:'截单订单_新.xlsx',events:[{at:new Date().toISOString(),message:'合并完成'}],current_events:[]});
   await d.evalJs(`window.__dshTest.cutoffRefresh().then(()=>true)`);
   await d.poll(`!!document.querySelector('#cutoff-log-fresh a')`,true);
   T.assert(await d.evalJs(`!document.getElementById('cutoff-log-ready')`),'旧截单记录仍不回放');
   T.assert(await d.evalJs(`document.querySelectorAll('#wmsLog .cutoff-log').length===1`),'只展示刷新后新增的一条截单记录');
   console.log('✔ '+slowPath+' 延迟返回时，刷新清空主日志、历史留存详情、新记录继续显示');
  });}finally{await mock.close();}
 }
})().catch(e=>{console.error(e);process.exitCode=1;});
