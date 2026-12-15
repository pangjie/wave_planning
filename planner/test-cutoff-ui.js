// 浏览器回归：多任务定时页、任务卡片一致性、折叠历史、配置、立即执行与截单文件加载。
'use strict';
const path=require('path');
const T=require('./test-helpers.js');
const {createMockServer}=require('./mock-wms-server.js');
const nowIso=new Date().toISOString();
const cutoffRun={id:'cutoff-1',task_key:'cutoff',occurrence_at:nowIso,occurrence_text:'12-14 07:00',trigger:'schedule',status:'succeeded',
  display_status:'succeeded',status_label:'成功',attempt:1,max_attempts:2,duration_ms:42000,summary:'文件已就绪 · 7,431 单',
  filename:'截单订单_2026-10-27_0700.xlsx',file_name:'截单订单_2026-10-27_0700.xlsx',
  file_url:'/api/schedule/runs/cutoff-1/file',can_load:true,can_download:true,can_retry:false,
  cutoff:nowIso,base_at:nowIso,timezone:'America/New_York',events:[{at:nowIso,stage:'completed',message:'合并校验完成，点击加载分析。'}],
  result:{counts:{total:7431},filename:'截单订单_2026-10-27_0700.xlsx'}};
const cutoffTask={key:'cutoff',name:'定时截单',type_label:'文件产出',icon:'cutoff',
  description:'合并截单时刻往前一周的待处理订单；文件就绪后可在运行记录中加载分析。',
  enabled:true,running:false,error:null,rule_text:'每天 07:00（America/New_York）',
  next_run:'2026-12-15T12:00:00+00:00',next_run_text:'12-15 07:00',next_run_hint:'预计 06:30 开始预导出',
  schedule:{mode:'daily',daily_only:true,time:'07:00',timezone:'America/New_York'},
  advanced:{misfire:'skip',overlap:'wait',max_attempts:2,timeout_minutes:null},
  params:{advance_minutes:30,lookback_days:7},
  runs:[cutoffRun],run_count:1,last_run:cutoffRun,today_success:1,today_failed:0};
const inventorySuccess={id:'inv-1',task_key:'inventory',occurrence_at:nowIso,occurrence_text:'12-14 08:00',trigger:'schedule',status:'succeeded',
  display_status:'succeeded',status_label:'成功',attempt:1,max_attempts:2,duration_ms:55000,
  summary:'内库库存文件更新完成：仓库 美东NJ仓(US006) · 版本 15 · 4,321 行',filename:null,file_name:null,file_url:null,
  can_load:false,can_download:false,can_retry:false,events:[{at:nowIso,stage:'inventory_uploaded',message:'上传成功'}],
  result:{warehouse:'美东NJ仓(US006)',revision:15,rows:4321,sku_count:3203,location_count:2870,total_stock:998877}};
const inventoryFailed={id:'inv-2',task_key:'inventory',occurrence_at:nowIso,occurrence_text:'12-13 08:00',trigger:'schedule',status:'failed',
  display_status:'failed',status_label:'失败',attempt:2,max_attempts:2,duration_ms:72000,
  summary:'库存导出失败：WMS 页面加载超时',error:'库存导出失败：WMS 页面加载超时',filename:null,file_name:null,file_url:null,
  can_load:false,can_download:false,can_retry:true,events:[{at:nowIso,stage:'failed',message:'库存导出失败：WMS 页面加载超时'}],result:{}};
const inventoryTask={key:'inventory',name:'内库库存文件更新',type_label:'外部同步',icon:'inventory',
  description:'从 WMS 导出「按库位查询」库存，校验后上传内库；上传成功后自动删除本地临时文件。',
  enabled:true,running:false,error:null,rule_text:'每天 08:00（America/New_York）',
  next_run:'2026-12-15T13:00:00+00:00',next_run_text:'12-15 08:00',next_run_hint:'无文件留存 · 结果写入回执',
  schedule:{mode:'daily',daily_only:false,time:'08:00',weekday:3,day:1,interval_value:1,interval_unit:'hour',timezone:'America/New_York'},
  advanced:{misfire:'run_once',catchup_minutes:360,overlap:'skip',max_attempts:2,timeout_minutes:30},
  params:{wms_url:'https://wms.xlwms.com/stock/sku',inventory_url:'https://dldvn9qewx9fn.cloudfront.net/api/v1/imports/current-inventory',secret_configured:true,secret_error:null},
  runs:[inventorySuccess,inventoryFailed],run_count:2,last_run:inventorySuccess,today_success:1,today_failed:1};
const scheduledTasks={tasks:[cutoffTask,inventoryTask],summary:{total:2,enabled:2,running:0,next_task:'定时截单',next_run_text:'12-15 07:00',today_success:2,today_failed:1}};
const schedule={config:{enabled:true,cutoff_time:'07:00',timezone:'America/New_York',advance_minutes:30},
  next_cutoff:'2026-12-15T12:00:00+00:00',next_base:'2026-12-15T11:30:00+00:00',error:null,browser_busy:false,runs:[cutoffRun]};
const mock=createMockServer({samplePath:T.paths(__dirname).sample,
  htmlSource:path.join(__dirname,'..','波次规划工具.html'),schedule,scheduledTasks});
(async()=>{
  const site=await mock.listen();
  try {
    await T.withChrome({allowedOrigins:[site]},async chrome=>{
      const d=T.createDriver(await T.connectCdp({chrome}));
      await d.enablePage();await d.send('Page.navigate',{url:site+'/'});
      await T.sleep(700);
      await d.poll(`document.querySelectorAll('#stTaskList .st-card').length===2`,true);
      T.assert(await d.evalJs('window.__dshTest.state.records.length')===0,'打开页面不自动加载订单');
      T.assert(await d.evalJs(`JSON.stringify(Array.from(document.querySelectorAll('#stTaskList .st-card')).map(c=>c.dataset.stKey))==='["cutoff","inventory"]'`),'任务顺序与名称');
      T.assert(await d.evalJs(`document.querySelector('#stTaskList .st-card[data-st-key="cutoff"] .st-name').textContent==='定时截单' && document.querySelector('#stTaskList .st-card[data-st-key="inventory"] .st-name').textContent==='内库库存文件更新'`),'任务顺序与名称');
      T.assert(await d.evalJs(`Array.from(document.querySelectorAll('#stTaskList .st-card:first-child .st-controls > *')).length===3 && document.querySelector('#stTaskList .st-card:first-child .st-controls').children[0].querySelector('.st-switch') && document.querySelector('#stTaskList .st-card:first-child .st-controls').children[1].dataset.stRun==='cutoff' && document.querySelector('#stTaskList .st-card:first-child .st-controls').children[2].dataset.stConfig==='cutoff'`),'控制区顺序：开关→立即执行→修改配置');
      T.assert(await d.evalJs(`Array.from(document.querySelectorAll('#stTaskList .st-card')).every(c=>c.querySelectorAll('.st-meta-item').length===3)`),'每张卡片固定三列元信息');
      T.assert(await d.evalJs(`Array.from(document.querySelectorAll('#stTaskList details[data-st-history]')).every(el=>!el.open)`),'运行记录默认折叠');
      T.assert(await d.evalJs(`document.querySelector('#stTaskList .st-card[data-st-key="inventory"] .st-last').textContent.includes('成功')`),'最近一次显示状态摘要');
      T.assert(await d.evalJs(`(()=>{const t=document.getElementById('stTaskList').textContent;return !document.querySelector('#stTaskList .st-result') && !t.includes('结果：') && !t.includes('回执：') && !t.includes('调度正常，按计划自动执行') && !t.includes('当前已暂停') && !t.includes('启用后计算下一次运行') && !t.includes('开始预导出') && !t.includes('首次运行后在此显示结果摘要');})()`),'任务卡片去掉结果/回执与冗余说明');
      T.assert(await d.evalJs(`parseFloat(getComputedStyle(document.querySelector('.st-name')).fontSize)>=19 && parseFloat(getComputedStyle(document.querySelector('.st-meta-main')).fontSize)>=15 && parseFloat(getComputedStyle(document.querySelector('.st-history summary')).fontSize)>=13 && parseFloat(getComputedStyle(document.querySelector('.st-btn')).fontSize)>=13`),'任务卡片文字字号已增大');
      T.assert(await d.evalJs(`document.querySelectorAll('#wmsLog .ev, #wmsLog .cutoff-log').length===0`),'刷新后主页面日志窗口为空');
      T.assert(await d.evalJs(`!document.getElementById('stNotice')`),'任务页不再有顶部提示条');
      T.assert(await d.evalJs(`document.getElementById('btnSchedule').classList.contains('scheduled-on')`),'启用时状态灯正常');
      T.assert(await d.evalJs(`getComputedStyle(document.querySelector('#btnSchedule .schedule-indicator')).backgroundColor`)!=='rgb(28, 23, 48)','状态点不是底色');
      await T.sleep(300);
      T.assert(await d.evalJs(`document.getElementById('btnSchedule').classList.contains('scheduled-on')`),'旧/新接口轮询不误灭状态灯');

      // 历史展开、详情
      await d.evalJs(`document.querySelector('#stTaskList .st-card[data-st-key="cutoff"] details[data-st-history] summary').click();true`);
      T.assert(await d.evalJs(`document.querySelector('#stTaskList .st-card[data-st-key="cutoff"] details[data-st-history]').open`),'点击展开运行记录');
      T.assert(await d.evalJs(`document.querySelector('#stTaskList .st-card[data-st-key="cutoff"] .st-runs tbody tr').textContent.includes('成功')`),'展开后显示统一历史表格');
      await d.evalJs(`document.querySelector('#stTaskList .st-card[data-st-key="cutoff"] [data-st-detail]').click();true`);
      await d.poll(`!document.getElementById('stDetailModal').hidden`,true);
      T.assert(await d.evalJs(`document.getElementById('stDetailBody').textContent.includes('合并校验完成')`),'运行详情显示事件时间线');
      await d.evalJs(`document.getElementById('stDetailCloseBtn').click();true`);
      T.assert(await d.evalJs(`document.getElementById('stDetailModal').hidden`),'关闭运行详情');

      // 定时截单配置：只保留每天；无高级调度；预导出范围可编辑（1–30 天）
      await d.evalJs(`document.querySelector('[data-st-config="cutoff"]').click();true`);
      await d.poll(`!document.getElementById('stConfigModal').hidden`,true);
      T.assert(await d.evalJs(`document.querySelector('#stCfgModes button.active').dataset.mode==='daily' && Array.from(document.querySelectorAll('#stCfgModes button')).filter(b=>b.disabled).length===3`),'截单配置只允许每天');
      T.assert(await d.evalJs(`document.querySelector('#stCfgModes button[data-mode="weekly"]').disabled`),'周/月/间隔禁用');
      T.assert(await d.evalJs(`document.querySelector('#stCfgTime').value==='07:00' && document.getElementById('stCfgAdvance').value==='30'`),'截单时间与提前导出回填');
      T.assert(await d.evalJs(`!document.getElementById('stCfgAdvanced') && !document.getElementById('stCfgMaxAttempts') && !document.getElementById('stConfigBody').textContent.includes('高级调度')`),'截单配置不再包含高级调度');
      T.assert(await d.evalJs(`(()=>{const el=document.getElementById('stCfgLookback');return el && !el.disabled && el.value==='7' && el.min==='1' && el.max==='30';})()`),'预导出范围可编辑，默认 7 天，范围 1–30 天');
      await d.evalJs(`document.getElementById('stCfgTime').value='08:00';document.getElementById('stCfgLookback').value='10';document.getElementById('stCfgTime').dispatchEvent(new Event('input',{bubbles:true}));true`);
      await T.sleep(350);
      T.assert(await d.evalJs(`document.getElementById('stCfgTime').value==='08:00' && document.getElementById('stCfgLookback').value==='10'`),'轮询不覆盖配置编辑');
      const cardTopBefore=await d.evalJs(`document.querySelector('.st-card').getBoundingClientRect().top`);
      await d.evalJs(`document.getElementById('stConfigSave').click();true`);
      await d.poll(`document.getElementById('stConfigModal').hidden`,true);
      const cfgReq=mock.requests.find(r=>r.mode==='scheduled-config' && r.key==='cutoff');
      T.assert(cfgReq && cfgReq.payload.schedule.mode==='daily' && cfgReq.payload.schedule.time==='08:00' && cfgReq.payload.params.lookback_days===10 && cfgReq.payload.advanced===undefined,'保存截单配置请求正确（含 10 天范围、无高级调度）');
      await T.sleep(250);
      T.assert(await d.evalJs(`document.querySelector('#stTaskList .st-card[data-st-key="cutoff"] .st-meta-main').textContent.includes('08:00')`),'保存后卡片更新计划');
      T.assert(await d.evalJs(`!document.querySelector('#stTaskList .st-desc')`),'任务卡片不显示任务描述');
      await d.evalJs(`document.querySelector('[data-st-config="cutoff"]').click();true`);
      await d.poll(`!document.getElementById('stConfigModal').hidden`,true);
      T.assert(await d.evalJs(`document.getElementById('stCfgLookback').value==='10'`),'保存后重新打开配置保留预导出范围');
      await d.evalJs(`document.getElementById('stConfigClose').click();true`);
      T.assert(await d.evalJs(`document.getElementById('wmsLog').textContent.includes('定时截单配置已保存')`),'截单配置保存写入日志');
      await d.evalJs(`document.querySelector('[data-st-run="cutoff"]').click();true`);
      await T.sleep(200);
      T.assert(await d.evalJs(`document.getElementById('stConfirmBody').textContent.includes('往前 10 天')`),'截单立即执行确认使用当前预导出范围');
      await d.evalJs(`document.getElementById('stConfirmCancel').click();true`);
      const cardTopAfter=await d.evalJs(`document.querySelector('.st-card').getBoundingClientRect().top`);
      T.assert(Math.abs(cardTopAfter-cardTopBefore)<=0.5,`操作消息不挤压任务卡片（${cardTopBefore} -> ${cardTopAfter}）`);

      // 内库库存配置
      await d.evalJs(`document.querySelector('[data-st-config="inventory"]').click();true`);
      await d.poll(`!document.getElementById('stConfigModal').hidden`,true);
      T.assert(await d.evalJs(`Array.from(document.querySelectorAll('#stCfgModes button')).every(b=>!b.disabled) && document.querySelector('#stCfgModes button.active').dataset.mode==='daily'`),'库存任务开放全部频率');
      T.assert(await d.evalJs(`document.getElementById('stCfgWmsUrl').value==='https://wms.xlwms.com/stock/sku' && document.getElementById('stCfgInventoryUrl').value.includes('/api/v1/imports/current-inventory')`),'库存地址回填');
      T.assert(await d.evalJs(`document.getElementById('stConfigBody').textContent.includes('已配置') && !document.getElementById('stConfigBody').textContent.includes('ui-test-token')`),'密钥只显示已配置状态');
      await d.evalJs(`document.querySelector('#stCfgModes button[data-mode="weekly"]').click();true`);
      T.assert(await d.evalJs(`!document.getElementById('stCfgWeekdayField').hidden && document.getElementById('stCfgTimeField').hidden===false`),'切到每周显示星期字段');
      await d.evalJs(`document.getElementById('stCfgTime').value='09:30';document.getElementById('stCfgWeekday').value='3';document.getElementById('stCfgTime').dispatchEvent(new Event('input',{bubbles:true}));true`);
      await d.evalJs(`document.getElementById('stCfgTokenToggle').click();document.getElementById('stCfgToken').value='ui-test-token-1234567890';true`);
      await d.evalJs(`document.getElementById('stConfigSave').click();true`);
      await d.poll(`document.getElementById('stConfigModal').hidden`,true);
      const invReq=mock.requests.find(r=>r.mode==='scheduled-config' && r.key==='inventory');
      T.assert(invReq && invReq.payload.schedule.mode==='weekly' && invReq.payload.schedule.weekday===3 && invReq.payload.schedule.time==='09:30','保存库存配置请求正确');
      T.assert(invReq.payload.advanced && invReq.payload.advanced.timeout_minutes===30 && invReq.payload.advanced.misfire==='run_once','库存高级配置正确');
      const tokenReq=mock.requests.find(r=>r.mode==='scheduled-token');
      T.assert(tokenReq && tokenReq.tokenProvided===true && tokenReq.tokenLength===24,'密钥只在填写时提交');
      T.assert(!JSON.stringify(mock.requests).includes('ui-test-token-1234567890'),'请求记录不保存明文密钥字段');

      // 立即执行确认
      const beforeRuns=mock.requests.filter(r=>r.mode==='scheduled-run-now').length;
      await d.evalJs(`document.querySelector('[data-st-run="inventory"]').click();true`);
      await d.poll(`!document.getElementById('stConfirmModal').hidden`,true);
      T.assert(await d.evalJs(`document.getElementById('stConfirmBody').textContent.includes('覆盖内库当前库存版本')`),'库存立即执行明确覆盖警告');
      await d.evalJs(`document.getElementById('stConfirmCancel').click();true`);
      T.assert(mock.requests.filter(r=>r.mode==='scheduled-run-now').length===beforeRuns,'取消立即执行不提交');
      await d.evalJs(`document.querySelector('[data-st-run="inventory"]').click();true`);
      await d.poll(`!document.getElementById('stConfirmModal').hidden`,true);
      await d.evalJs(`document.getElementById('stConfirmOk').click();true`);
      await T.sleep(450);
      await d.poll(`document.querySelector('[data-st-run="inventory"]').disabled`,true);
      T.assert(await d.evalJs(`document.querySelector('[data-st-run="inventory"]').textContent.includes('运行中')`),'运行中按钮状态');
      T.assert(mock.requests.filter(r=>r.mode==='scheduled-run-now').length===beforeRuns+1,'确认后提交立即执行');
      T.assert(await d.evalJs(`document.getElementById('wmsLog').textContent.includes('已开始立即执行')`),'立即执行提示写入日志');

      // 重置运行态，验证失败重试入口
      inventoryTask.running=false;scheduledTasks.summary.running=0;
      await d.evalJs('window.__dshTest.scheduledLoad(true);true');
      await T.sleep(300);
      await d.evalJs(`document.querySelector('#stTaskList .st-card[data-st-key="inventory"] details[data-st-history] summary').click();true`);
      T.assert(await d.evalJs(`document.querySelector('#stTaskList .st-card[data-st-key="inventory"] .st-runs tbody tr').textContent.includes('失败') || document.querySelector('#stTaskList .st-card[data-st-key="inventory"] .st-runs tbody tr:nth-child(2)').textContent.includes('失败')`),'库存历史含失败记录');
      await d.evalJs(`document.querySelector('#stTaskList .st-card[data-st-key="inventory"] [data-st-retry]').click();true`);
      await T.sleep(450);
      T.assert(mock.requests.some(r=>r.mode==='scheduled-retry'),'失败重试已提交');
      T.assert(await d.evalJs(`document.getElementById('wmsLog').textContent.includes('已提交重试')`),'重试提示写入日志');

      // 截单文件加载：从运行记录进入（刷新后侧栏不再回放历史下载链接）；忙时禁止
      const openCutoffHistory=`(()=>{const det=document.querySelector('#stTaskList .st-card[data-st-key="cutoff"] details[data-st-history]');if(det&&!det.open)det.querySelector('summary').click();return true;})()`;
      schedule.browser_busy=true;cutoffTask.running=true;scheduledTasks.summary.running=1;
      await d.evalJs('window.__dshTest.cutoffRefresh().then(()=>true);window.__dshTest.scheduledLoad(true);true');
      await T.sleep(300);
      await d.evalJs(openCutoffHistory);
      const beforeFile=mock.requests.filter(r=>r.mode==='cutoff_file').length;
      await d.evalJs(`document.querySelector('#stTaskList .st-card[data-st-key="cutoff"] [data-st-load]').click();true`);
      await T.sleep(250);
      T.assert(mock.requests.filter(r=>r.mode==='cutoff_file').length===beforeFile,'执行中禁止加载截单文件');
      schedule.browser_busy=false;cutoffTask.running=false;scheduledTasks.summary.running=0;
      await d.evalJs('window.__dshTest.cutoffRefresh().then(()=>true);window.__dshTest.scheduledLoad(true);true');
      await T.sleep(300);
      await d.evalJs(openCutoffHistory);
      await d.evalJs(`document.querySelector('#stTaskList .st-card[data-st-key="cutoff"] [data-st-load]').click();true`);
      await d.poll('window.__dshTest.state.records.length',5700);
      T.assert(await d.evalJs(`document.getElementById('schedulePanel').hidden && !document.getElementById('out').hidden`),'导入后返回规划');
      T.assert(mock.requests.filter(r=>r.mode==='cutoff_file').length===beforeFile+1,'一次点击仅读取一次');

      // 窄屏无横向溢出
      for(const [width,height] of [[1440,1000],[390,844]]) {
        await d.send('Emulation.setDeviceMetricsOverride',{width,height,deviceScaleFactor:1,mobile:false});
        await d.evalJs(`if(document.getElementById('schedulePanel').hidden) document.getElementById('btnSchedule').click();true`);
        await T.sleep(160);
        T.assert(await d.evalJs(`document.getElementById('schedulePanel').scrollWidth<=document.getElementById('schedulePanel').clientWidth+1`),'定时任务页无横向溢出 @'+width);
      }
      await d.send('Emulation.setDeviceMetricsOverride',{width:1440,height:1000,deviceScaleFactor:1,mobile:false});
      if(process.env.CUTOFF_TEST_SHOTS) await T.captureShot(d.send,'scheduled-tasks',process.env.CUTOFF_TEST_SHOTS);
      console.log('✔ 定时任务共用页、卡片一致性、折叠历史、配置、立即执行、重试与截单加载通过');
    });
  } finally {await mock.close();}
})().catch(e=>{console.error('✘ 测试失败:',e);process.exitCode=1;});
