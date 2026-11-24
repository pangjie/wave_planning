/* 莽撞模式 UI：标题左侧图标、状态持久化、发光和生成波次请求字段。 */
'use strict';
const path = require('path');
const T = require('./test-helpers.js');
const { createMockServer } = require('./mock-wms-server.js');
const P = T.paths(__dirname);
const HTML_SOURCE = path.join(__dirname, '..', 'wms', 'project', 'frontend', 'dist', 'index.html');
const mock = createMockServer({ samplePath: P.sample, htmlSource: HTML_SOURCE });

(async () => {
  const site = await mock.listen();
  try {
    await T.withChrome({ allowedOrigins: [site] }, async chrome => {
      const d = T.createDriver(await T.connectCdp({ chrome }), { pollTries: 240 });
      const { evalJs, poll, send } = d;
      await d.enablePage();
      await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 950, deviceScaleFactor: 1, mobile: false });
      await send('Page.navigate', { url: site + '/' });
      await poll('document.readyState', 'complete');
      await poll('!!window.__dshTest && window.__dshTest.wms.available', true);

      const initial = JSON.parse(await evalJs(`JSON.stringify((function(){
        var brand=document.querySelector('.brand');
        var btn=document.getElementById('recklessToggle');
        return {first:brand.firstElementChild&&brand.firstElementChild.id,next:btn&&btn.nextElementSibling&&btn.nextElementSibling.id,
          pressed:btn.getAttribute('aria-pressed'),title:btn.title,disabled:btn.disabled};
      })())`));
      T.assert(initial.first === 'recklessToggle' && initial.next === 'brandBrowserToggle', '图标必须在标题左侧且紧邻标题: ' + JSON.stringify(initial));
      T.assert(initial.pressed === 'false' && initial.title.indexOf('关闭') >= 0, '默认应关闭: ' + JSON.stringify(initial));

      await evalJs(`document.getElementById('recklessToggle').click(); true`);
      const on = JSON.parse(await evalJs(`JSON.stringify((function(){
        var btn=document.getElementById('recklessToggle');
        return {pressed:btn.getAttribute('aria-pressed'),stored:localStorage.getItem('wave-reckless'),
          title:btn.title,anim:getComputedStyle(btn).animationName};
      })())`));
      T.assert(on.pressed === 'true' && on.stored === 'on' && on.title.indexOf('开启') >= 0, '开启状态/持久化失败: ' + JSON.stringify(on));
      T.assert(on.anim.indexOf('reckless-glow') >= 0, '开启时应发光: ' + on.anim);

      await evalJs(T.importFileExpr(P.sample));
      await poll('window.__dshTest.state.records.length>0', true, 300, 100);
      await evalJs(`window.__dshTest.setUnifiedParam('paperSegs',3);(function(){var b=document.getElementById('wmsGenerate');if(window.__dshTest.wms.mode!=='generate_waves')b.click();return 1;})()`);
      await poll(`window.__dshTest.wms.mode`, 'generate_waves');
      await poll(`!document.getElementById('wmsRunSplit').hidden`, true);
      await poll(`!document.getElementById('wmsRunChannel').disabled`, true);
      mock.requests.length = 0;
      await evalJs(`document.getElementById('wmsRunChannel').click();true`);
      for (let i = 0; i < 100 && !mock.requests.some(r => r.mode === 'generate_waves'); i++) await T.sleep(50);
      const request = mock.requests.find(r => r.mode === 'generate_waves');
      T.assert(request && request.reckless === true, '生成波次请求必须携带 reckless=true: ' + JSON.stringify(mock.requests.slice(-2)));
      T.assert(request.segments && request.segments.length > 0, '生成波次请求应包含分段');
      console.log('✔ 标题左侧图标、关闭/发光状态、持久化和 reckless 请求字段通过');
    });
  } finally { await mock.close(); }
})().catch(e => { console.error('✘ 测试失败:', e && e.message ? e.message : e); process.exitCode = 1; });
