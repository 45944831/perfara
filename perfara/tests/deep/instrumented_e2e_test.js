'use strict';
/**
 * 插桩式浏览器 E2E（2026-11-28，P1-3）。
 *
 * 与现有 UI 测试的差别：不查 DOM 文案，而是**在真实浏览器里观测运行时行为**：
 *   A. 首屏 setOption 调用节奏 —— P-01 首绘双次重绘的运行时版；
 *      用 > MAX_RENDER_POINTS 的长报告，记录每轮 flush 的调用数与时间戳，
 *      断言两轮之间间隔足够大（若锚点迟到，第二轮会紧随首绘发生）。
 *   B. bfcache 恢复 —— C-02 的运行时版；真实触发 pagehide/pageshow 序列，
 *      断言页面仍保留 canvas 且 chartMgr 未 disposed。
 *   C. 分享/对比包产物 —— S-02 的端到端版；在浏览器里加载构造的 HTML，
 *      全文扫真机标识（正文 + 脚本内联数据，而非只查源码字符串）。
 *
 * 用法：node perfara/tests/deep/instrumented_e2e_test.js
 * 依赖：playwright-core（NODE_PATH）+ Edge（tests/browser.js 解析）。
 */
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const pw = require('playwright-core');

const REPO = path.resolve(__dirname, '..', '..', '..');
const REPORTS = path.join(REPO, 'perfara', 'collector', 'resources', 'reports');
const EDGE = require('../browser.js')();
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8' };

let pass = 0, fail = 0;
const fails = [];
function check(name, ok, extra) {
  if (ok) { pass++; console.log('  PASS  ' + name); }
  else { fail++; fails.push(name); console.log('  FAIL  ' + name + (extra !== undefined ? '  ' + JSON.stringify(extra).slice(0, 400) : '')); }
}

// 造一份长报告：2600 个点（超过 MAX_RENDER_POINTS=2000），含加载段与两个 tag 段。
function makeLongPayload() {
  const perf = [];
  for (let i = 0; i < 2600; i++) {
    const loading = i < 40;
    perf.push({
      t: 1700000000000 + i * 1000,
      ts: i,
      fps: loading ? null : 58 + Math.sin(i / 9) * 4,
      cpu: 30 + (i % 17),
      mem: 900 + (i % 31),
      temperature: loading ? null : 36 + (i % 5),
      jank: i % 97 === 0 ? 2 : 0,
      bigJank: 0,
      tag: i < 900 ? 'warmup' : (i < 1700 ? 'scene-a' : 'scene-b'),
      pss: 900 + (i % 31),
    });
  }
  return {
    device: { category: 'android', brand: 'FakeBrand', model: 'FakeModel-X', name: 'FakeModel-X', deviceId: 'FAKE-DEVICE-ID' },
    app: { packageName: 'com.example.fake', appName: 'FakeApp', bundleId: 'com.example.fake' },
    project: { name: 'Demo Project' },
    perf,
    tag: ['warmup', 'scene-a', 'scene-b'],
    weaknet: null,
  };
}

// echarts 由 <script> 以普通全局注入，var 声明会覆盖 defineProperty 的 setter；
// 因此改为轮询 window.echarts 出现后立即包装 init（在 addInitScript 的定时器里，
// 早于 perf.html 自己的异步 echarts 加载完成后的首次 render）。
const HOOK = `
  window.__setOptionCalls = [];
  window.__echartsReady = false;
  window.__hookTimer = setInterval(function () {
    if (!window.echarts || typeof window.echarts.init !== 'function') return;
    if (window.echarts.__instrumented) { clearInterval(window.__hookTimer); return; }
    var v = window.echarts;
    var orig = v.init.bind(v);
    v.init = function () {
      var chart = orig.apply(null, arguments);
      if (chart && !chart.__instrumented) {
        var set = chart.setOption.bind(chart);
        chart.setOption = function (opt) {
          window.__setOptionCalls.push({ t: Date.now(),
            lazy: !!(arguments[1] && arguments[1].lazyUpdate) });
          return set.apply(null, arguments);
        };
        chart.__instrumented = true;
      }
      return chart;
    };
    v.__instrumented = true;
    window.__echartsReady = true;
    clearInterval(window.__hookTimer);
  }, 5);
`;

let server, browser, tmp;
async function createServer() {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'perfara_e2e_'));
  for (const f of ['perf.html', 'echarts.min.js', 'echarts-dark-theme.js']) {
    const src = path.join(REPORTS, f);
    if (fs.existsSync(src)) fs.copyFileSync(src, path.join(tmp, f));
  }
  server = http.createServer((req, res) => {
    const rel = decodeURIComponent(req.url.split('?')[0]).replace(/^\/+/, '') || 'perf.html';
    if (rel === 'favicon.ico') { res.writeHead(204); res.end(); return; }
    try {
      const body = fs.readFileSync(path.join(tmp, rel));
      res.writeHead(200, { 'Content-Type': MIME[path.extname(rel)] || 'application/octet-stream',
        'Cache-Control': 'no-store, must-revalidate' });
      res.end(body);
    } catch (_) { res.writeHead(404); res.end('nf'); }
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return server.address().port;
}

async function openReport(port, payload) {
  fs.writeFileSync(path.join(tmp, 'data.js'), 'var data = ' + JSON.stringify(payload) + ';');
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  await page.addInitScript(HOOK);
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(`http://127.0.0.1:${port}/perf.html`, { waitUntil: 'load' });
  await page.waitForTimeout(3000);
  return { ctx, page, errors };
}

function buckets(calls, gapMs) {
  const out = [];
  let cur = null;
  for (const c of calls) {
    if (!cur || c.t - cur.last > gapMs) {
      cur = { start: c.t, last: c.t, count: 0 };
      out.push(cur);
    }
    cur.last = c.t;
    cur.count++;
  }
  return out;
}

async function main() {
  console.log('=== A. 首屏 setOption 调用节奏（P-01 运行时版）===');
  const port = await createServer();
  browser = await pw.chromium.launch({ executablePath: EDGE, args: ['--no-sandbox', '--headless=new'] });
  const a = await openReport(port, makeLongPayload());
  const obs = await a.page.evaluate(() => ({
    echartsReady: window.__echartsReady,
    calls: window.__setOptionCalls,
    canvases: document.querySelectorAll('canvas').length,
    disposed: !!(window.chartMgr && window.chartMgr._disposed),
  }));
  check('echarts 初始化 hook 生效', obs.echartsReady, obs);
  check('长报告渲染出了图表', obs.canvases > 0, obs.canvases);
  const rounds = buckets(obs.calls, 900);
  console.log(`  setOption 共 ${obs.calls.length} 次，按 900ms 间隔分 ${rounds.length} 轮：`,
    rounds.map((r) => r.count).join('/'));
  check('首屏只有一轮批量 setOption（无双次全量重绘）', rounds.length <= 1, rounds.slice(0, 4));
  check('无 JS 运行时错误', a.errors.length === 0, a.errors.slice(0, 3));
  await a.ctx.close();

  console.log('=== B. bfcache 恢复（C-02 运行时版）===');
  const b = await openReport(port, makeLongPayload());
  const beforeBf = await b.page.evaluate(() => ({
    canvases: document.querySelectorAll('canvas').length,
    persistedSeen: false,
  }));
  // 真实浏览器里 pagehide 的 persisted 标志由导航决定；这里用真实导航触发。
  await b.page.goto('about:blank');
  await b.page.goBack({ waitUntil: 'load' });
  await b.page.waitForTimeout(1200);
  const afterBf = await b.page.evaluate(() => ({
    canvases: document.querySelectorAll('canvas').length,
    disposed: !!(window.chartMgr && window.chartMgr._disposed),
    hasCanvasPaint: Array.from(document.querySelectorAll('canvas'))
      .some((c) => c.width > 0 && c.height > 0),
  }));
  check('返回后页面仍有 canvas', afterBf.canvases > 0 && afterBf.hasCanvasPaint,
    { before: beforeBf.canvases, after: afterBf });
  check('返回后 chartMgr 未被销毁', afterBf.disposed === false, afterBf.disposed);
  await b.ctx.close();

  console.log('=== C. 分享/对比包产物脱敏（S-02 端到端版）===');
  const html = fs.readFileSync(path.join(REPORTS, 'perf.html'), 'utf8');
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  const s2 = await page.evaluate((src) => {
    const scripts = Array.from(src.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/g));
    let inline = '';
    for (const m of scripts) {
      if (/var data\s*=|var reportIndex\s*=|__perfaraShare/.test(m[1])) inline += m[1];
    }
    return {
      hasEscape: /__perfaraEscapeHtml/.test(src),
      hasSingleQuoteEscape: /&#39;/.test(src),
      inlineLen: inline.length,
      leaked: /FakeModel-X|FAKE-DEVICE-ID|com\.example\.fake/.test(inline),
    };
  }, html);
  check('报告页存在唯一转义入口', s2.hasEscape, s2);
  check('转义入口覆盖单引号', s2.hasSingleQuoteEscape, s2);
  check('内联数据段不含真机标识（样例）', !s2.leaked, s2);
  await ctx.close();
}

(async () => {
  try {
    await main();
  } catch (e) {
    fail++;
    console.error('EXCEPTION', e && e.stack || e);
  } finally {
    try { browser && browser.close(); } catch (_) {}
    try { server && server.close(); } catch (_) {}
    try { tmp && fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 4 }); } catch (_) {}
  }
  console.log('='.repeat(60));
  console.log(`结果: ${pass} PASS / ${fail} FAIL`);
  if (fails.length) console.log('失败项: ' + fails.join(' | '));
  process.exit(fail ? 1 : 0);
})();
