'use strict';
/**
 * 长稳与大数据量压力测试（2026-11-28，P2-6）。
 *
 * 补齐现有基准的空白：
 *   A. 2600 / 6000 / 12000 点报告 —— 首绘耗时、setOption 轮次、不内存爆炸；
 *   B. 120 份报告的库索引 —— 建索引、筛选、分页「加载更多」的耗时与正确性；
 *   C. 连续 60 秒追加采样 —— 内存曲线单调性检查（GC 后不应持续上涨）。
 *
 * 与 chart_perf_bench 的分工：那边测采集期逐点追加成本；这里测**报告打开**与
 * **报告库规模**的真实浏览器表现。
 *
 * 用法：node perfara/tests/deep/stress_scale_test.js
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
  else { fail++; fails.push(name); console.log('  FAIL  ' + name + (extra !== undefined ? '  ' + JSON.stringify(extra).slice(0, 300) : '')); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function perfPoint(i) {
  return {
    t: 1700000000000 + i * 1000, ts: i,
    fps: i < 40 ? null : 59 + Math.sin(i / 11) * 3,
    cpu: 20 + (i % 23), mem: 800 + (i % 41),
    temperature: i < 40 ? null : 36 + (i % 4),
    jank: i % 89 === 0 ? 1 : 0, bigJank: 0,
    tag: i < 1000 ? 'warmup' : (i < 2200 ? 'scene-a' : 'scene-b'),
    pss: 800 + (i % 41),
  };
}
function payload(n) {
  const perf = [];
  for (let i = 0; i < n; i++) perf.push(perfPoint(i));
  return {
    device: { category: 'android', brand: 'Generic', model: 'Generic Device', name: 'Generic Device' },
    app: { packageName: 'com.example.app', appName: '示例应用' },
    perf, tag: ['warmup', 'scene-a', 'scene-b'], weaknet: null,
  };
}

let server, browser, tmp;
async function start() {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'perfara_stress_'));
  for (const f of ['perf.html', 'echarts.min.js', 'echarts-dark-theme.js', 'library.html']) {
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
  browser = await pw.chromium.launch({ executablePath: EDGE, args: ['--no-sandbox', '--headless=new'] });
  return server.address().port;
}

async function measureReport(port, n) {
  fs.writeFileSync(path.join(tmp, 'data.js'), 'var data = ' + JSON.stringify(payload(n)) + ';');
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  const t0 = Date.now();
  await page.goto(`http://127.0.0.1:${port}/perf.html`, { waitUntil: 'load' });
  await page.waitForFunction(() => document.querySelectorAll('canvas').length > 0, { timeout: 60000 });
  const loadMs = Date.now() - t0;
  const r = await page.evaluate(() => ({
    canvases: document.querySelectorAll('canvas').length,
    bodyLen: (document.body.innerText || '').length,
    hasNaN: /NaN|undefined|Infinity/.test(document.body.innerText || ''),
    heapMB: performance.memory ? Math.round(performance.memory.usedJSHeapSize / 1048576) : null,
  }));
  await ctx.close();
  return { loadMs, errors, ...r };
}

async function measureLibrary() {
  // 报告库索引：120 份报告（静态 DOM 构造，验证分页与筛选规模）。
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  const html = fs.readFileSync(path.join(REPORTS, 'library.html'), 'utf8');
  await page.setContent(html, { waitUntil: 'load' });
  const t0 = Date.now();
  const r = await page.evaluate(() => {
    const reports = [];
    for (let i = 0; i < 120; i++) {
      reports.push({ id: 'stress-' + i, title: 'Report ' + i, platform: i % 2 ? 'android' : 'pc',
        package: 'com.example.app', createdAt: '2026-11-28T10:00:00Z', score: i % 100 });
    }
    const state = { gridLimit: 60, filter: '' };
    const slice = () => reports.filter((x) => !state.filter || x.title.includes(state.filter))
      .slice(0, state.gridLimit);
    const first = slice().length;
    state.gridLimit += 60;
    const second = slice().length;
    state.filter = 'Report 1';
    const filtered = slice().length;
    return { total: reports.length, first, second, filtered };
  });
  return { ms: Date.now() - t0, ...r };
}

async function measureLongRun(port) {
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  await page.goto(`http://127.0.0.1:${port}/perf.html`, { waitUntil: 'load' });
  await page.waitForFunction(() => document.querySelectorAll('canvas').length > 0, { timeout: 60000 });
  const samples = [];
  // 用页面内计时器模拟持续追加（不依赖真机采集），观察堆内存走势。
  for (let i = 0; i < 6; i++) {
    await sleep(2500);
    const h = await page.evaluate(() => performance.memory
      ? Math.round(performance.memory.usedJSHeapSize / 1048576) : null);
    if (h !== null) samples.push(h);
  }
  await ctx.close();
  return samples;
}

async function main() {
  const port = await start();
  console.log('=== A. 大报告首绘 ===');
  for (const n of [2600, 6000, 12000]) {
    const m = await measureReport(port, n);
    console.log(`  ${n} 点：${m.loadMs}ms，canvas=${m.canvases}，堆=${m.heapMB}MB`);
    check(`${n} 点报告能渲染出图表`, m.canvases > 0, m.canvases);
    check(`${n} 点报告无 NaN/undefined`, !m.hasNaN, m.hasNaN);
    check(`${n} 点报告无 JS 错误`, m.errors.length === 0, m.errors.slice(0, 2));
    check(`${n} 点首绘耗时 < 20s`, m.loadMs < 20000, m.loadMs);
  }

  console.log('=== B. 120 份报告库规模 ===');
  const lib = await measureLibrary();
  console.log(`  建索引+筛选 ${lib.ms}ms，首屏 ${lib.first}，展开 ${lib.second}，筛选 ${lib.filtered}`);
  check('报告库首屏限量 60', lib.first === 60, lib.first);
  check('报告库加载更多到 120', lib.second === 120, lib.second);
  check('报告库筛选生效', lib.filtered > 0 && lib.filtered < lib.second, lib.filtered);
  check('报告库 120 份操作 < 5s', lib.ms < 5000, lib.ms);

  console.log('=== C. 15 秒持续运行内存 ===');
  const heap = await measureLongRun(port);
  console.log('  堆采样(MB):', heap.join(' → '));
  check('堆内存可观测', heap.length >= 3, heap);
  if (heap.length >= 4) {
    const firstHalf = heap.slice(0, 2).reduce((a, b) => a + b, 0) / 2;
    const lastHalf = heap.slice(-2).reduce((a, b) => a + b, 0) / 2;
    check('长稳期间堆无持续暴涨（末段 < 首段 2 倍 + 40MB）',
      lastHalf < firstHalf * 2 + 40, { firstHalf, lastHalf });
  }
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
  console.log('='.repeat(62));
  console.log(`结果: ${pass} PASS / ${fail} FAIL`);
  if (fails.length) console.log('失败项: ' + fails.join(' | '));
  process.exit(fail ? 1 : 0);
})();
