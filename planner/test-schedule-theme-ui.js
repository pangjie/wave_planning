// 浏览器回归：定时任务页（卡片/按钮/开关/历史/弹窗）跟随全部 5 套主题，不再固定为紫色。
'use strict';
const path=require('path');
const T=require('./test-helpers.js');
const {createMockServer}=require('./mock-wms-server.js');
const nowIso=new Date().toISOString();
const cutoffTask={key:'cutoff',name:'定时截单',type_label:'文件产出',icon:'cutoff',description:'合并截单时刻往前一周的待处理订单；文件就绪后可在运行记录中加载分析。',
  enabled:true,running:false,error:null,rule_text:'每天 07:00（America/New_York）',next_run:'2026-12-15T12:00:00+00:00',next_run_text:'12-15 07:00',next_run_hint:'预计 06:30 开始预导出',
  schedule:{mode:'daily',daily_only:true,time:'07:00',timezone:'America/New_York'},advanced:{misfire:'skip',overlap:'wait',max_attempts:2,timeout_minutes:null},
  params:{advance_minutes:30,lookback_days:7},runs:[],run_count:0,last_run:null,today_success:0,today_failed:0};
const inventoryTask={key:'inventory',name:'内库库存文件更新',type_label:'外部同步',icon:'inventory',description:'从 WMS 导出「按库位查询」库存，校验后上传内库；上传成功后自动删除本地临时文件。',
  enabled:true,running:false,error:null,rule_text:'每天 08:00（America/New_York）',next_run:'2026-12-15T13:00:00+00:00',next_run_text:'12-15 08:00',next_run_hint:'无文件留存 · 结果写入回执',
  schedule:{mode:'daily',daily_only:false,time:'08:00',weekday:3,day:1,interval_value:1,interval_unit:'hour',timezone:'America/New_York'},
  advanced:{misfire:'run_once',catchup_minutes:360,overlap:'skip',max_attempts:2,timeout_minutes:30},
  params:{wms_url:'https://wms.xlwms.com/stock/sku',inventory_url:'https://dldvn9qewx9fn.cloudfront.net/api/v1/imports/current-inventory',secret_configured:true,secret_error:null},
  runs:[],run_count:0,last_run:null,today_success:0,today_failed:0};
const scheduledTasks={tasks:[cutoffTask,inventoryTask],summary:{total:2,enabled:2,running:0,next_task:'定时截单',next_run_text:'12-15 07:00',today_success:0,today_failed:0}};
const mock=createMockServer({samplePath:T.paths(__dirname).sample,htmlSource:path.join(__dirname,'..','波次规划工具.html'),scheduledTasks});
const THEMES=['dracula','yellow','jade','reddust','seaclear'];
(async()=>{
  const site=await mock.listen();
  try {
    await T.withChrome({allowedOrigins:[site]},async chrome=>{
      const d=T.createDriver(await T.connectCdp({chrome}));
      await d.enablePage();await d.send('Page.navigate',{url:site+'/'});
      await T.sleep(700);
      await d.poll(`document.querySelectorAll('#stTaskList .st-card').length===2`,true);
      await d.evalJs(`document.getElementById('btnSchedule').click();true`);
      await T.sleep(250);
      const snapshots=[];
      for (const theme of THEMES) {
        await d.evalJs(`document.getElementById('themeBtn').click();true`);
        await T.sleep(80);
        await d.evalJs(`document.querySelector('#themeList li[data-v="${theme}"]').click();true`);
        await T.sleep(180);
        T.assert(await d.evalJs(`document.body.dataset.theme`)===theme,`主题切换成功：${theme}`);
        const s=await d.evalJs(`(() => {
          const card=document.querySelector('.st-card');
          const btn=document.querySelector('.st-card .st-btn.primary');
          const icon=document.querySelector('.st-icon');
          const sw=document.querySelector('.st-switch input:checked + i');
          const bar=document.getElementById('stSummary');
          return {
            accent:getComputedStyle(document.body).getPropertyValue('--accent').trim(),
            bodyBg:getComputedStyle(document.body).backgroundColor,
            btnBg:getComputedStyle(btn).backgroundImage,
            btnColor:getComputedStyle(btn).color,
            cardBg:getComputedStyle(card).backgroundImage,
            cardBorder:getComputedStyle(card).borderTopColor,
            iconColor:getComputedStyle(icon).color,
            switchBg:getComputedStyle(sw).backgroundImage,
            barBg:getComputedStyle(bar).backgroundColor
          };
        })()`);
        T.assert(s.accent && s.accent.length>0,`${theme} 主题变量可读`);
        T.assert(s.btnColor===s.bodyBg,`${theme} 主按钮文字使用主题背景色保证对比：${s.btnColor} / ${s.bodyBg}`);
        T.assert(s.btnBg.includes('gradient'),`${theme} 主按钮使用主题渐变`);
        T.assert(s.cardBg.includes('gradient'),`${theme} 卡片背景使用主题变量`);
        if (theme!=='dracula') {
          T.assert(!s.btnBg.includes('182, 156, 255') && !s.btnBg.includes('142, 123, 242'),`${theme} 主按钮不再固定紫色`);
          T.assert(!s.cardBg.includes('167, 139, 250') && !s.cardBg.includes('56, 44, 86'),`${theme} 卡片不再固定紫色`);
          T.assert(s.iconColor!=='rgb(231, 220, 255)',`${theme} 图标颜色跟随主题`);
        }
        // 打开库存配置弹窗检查弹窗也跟随主题
        await d.evalJs(`document.querySelector('[data-st-config="inventory"]').click();true`);
        await T.sleep(280);
        const m=await d.evalJs(`(() => {
          const card=document.getElementById('stConfigModal').querySelector('.st-modal-card');
          const save=document.getElementById('stConfigSave');
          const active=document.querySelector('#stCfgModes button.active');
          const field=document.getElementById('stCfgTime');
          return {modalBg:getComputedStyle(card).backgroundImage,modalBorder:getComputedStyle(card).borderTopColor,modalButton:getComputedStyle(save).backgroundImage,segBg:getComputedStyle(active).backgroundImage,fieldBg:getComputedStyle(field).backgroundColor};
        })()`);
        T.assert(m.modalBg.includes('gradient') && m.modalButton.includes('gradient'),`${theme} 弹窗与保存按钮使用主题渐变`);
        if (theme!=='dracula') {
          T.assert(!m.modalBg.includes('167, 139, 250') && !m.modalButton.includes('182, 156, 255'),`${theme} 弹窗不再固定紫色`);
          T.assert(m.segBg.includes('color') || m.segBg.includes('gradient'),`${theme} 分段控件使用主题色`);
        }
        snapshots.push({theme,s,m});
        await d.evalJs(`document.getElementById('stConfigClose').click();true`);
        await T.sleep(120);
      }
      T.assert(new Set(snapshots.map(x=>x.s.accent)).size===5,'5 套主题 accent 均不同');
      T.assert(new Set(snapshots.map(x=>x.s.btnBg)).size===5,'5 套主题主按钮背景均不同');
      T.assert(new Set(snapshots.map(x=>x.s.cardBg)).size===5,'5 套主题卡片背景均不同');
      T.assert(new Set(snapshots.map(x=>x.s.iconColor)).size===5,'5 套主题图标颜色均不同');
      T.assert(new Set(snapshots.map(x=>x.s.switchBg)).size===5,'5 套主题开关背景均不同');
      T.assert(new Set(snapshots.map(x=>x.m.modalBg)).size===5,'5 套主题弹窗背景均不同');
      T.assert(new Set(snapshots.map(x=>x.m.modalBorder)).size===5,'5 套主题弹窗描边均不同');
      // 恢复默认主题，避免影响后续检查
      await d.evalJs(`document.body.setAttribute('data-theme','dracula');true`);
      console.log('✔ 定时任务卡片、按钮、开关、图标和弹窗跟随 5 套主题通过');
    });
  } finally {await mock.close();}
})().catch(e=>{console.error('✘ 测试失败:',e);process.exitCode=1;});
