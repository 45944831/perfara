'use strict';
/**
 * UAT 核心用户旅程自动化（2026-11-30）。
 *
 * 目的：把 docs/UAT_验收清单_20261130.md 里「能在纯浏览器里跑」的那部分串成一条
 * 端到端旅程，作为人工验收前的冒烟门。覆盖：
 *   ① 主界面打开（注入假 perfAPI / Electron 桩）→ 关键控件可见可点、设备/应用下拉可加载、
 *      点开始/停止有反馈；
 *   ② 生成一份最小合成报告（写到临时目录，不碰真实报告目录）；
 *   ③ 报告页 perf.html 加载该报告 → ECharts 图表真的出图、KPI 有数值；
 *   ④ 报告库 library.html 出现卡片 → 勾选两份做对比 → 对比表/对比图渲染；
 *   ⑤ 卡片「导出分享」按钮存在且可点；用生产 redaction.js 注入页面后验证分享 payload
 *      中的测试用敏感串被脱敏；
 *   ⑥ 三个页面全程无 pageerror、无可见 NaN / undefined 文本。
 *
 * 覆盖范围边界（重要）：
 *   - 本脚本不连真机、不跑 adb、不依赖后端服务；设备连接 / USB 授权 / 真实采集 /
 *     弱网 / 异常恢复 / iOS 场景一律由人工在 UAT 清单里执行。
 *   - 真机采集写出的报告结构由其它脚本（realdevice 套件）验证；这里只构造结构完整的
 *     最小合成报告，验证的是「报告能被界面正确消费」这一半旅程。
 *   - 分享按钮在浏览器里没有 Electron 主进程的 fs 能力，因此用 reportLib 桩接住点击，
 *     脱敏本身调用的是真实 _client_src/app/src/redaction.js（注入浏览器后执行），
 *     不是测试里重写的假实现。
 *
 * 运行：
 *   . perfara/tests/env.sh && "$NODE" perfara/tests/deep/uat_workflow_test.js
 * 退出码非 0 表示失败。
 */
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const pw = require('playwright-core');

const REPO = path.resolve(__dirname, '..', '..', '..');
const APP = path.join(REPO, '_client_src', 'app');
const RENDERER = path.join(APP, 'renderer');
const REPORTS = path.join(REPO, 'perfara', 'collector', 'resources', 'reports');
const EDGE = require('../browser.js')();
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
};

// 合成报告里故意埋入的「测试用敏感串」——脱敏断言就是找这些串。
const SENSITIVE = [
  'UAT-SENSITIVE-MODEL-X9',
  'UAT_SECRET_BRAND',
  'UAT-SENSITIVE-UDID-0001',
  'com.uat.secret.app',
  'UAT敏感测试应用',
];

let pass = 0, fail = 0;
const fails = [];
function check(name, ok, extra) {
  if (ok) { pass++; console.log('  PASS  ' + name); }
  else {
    fail++; fails.push(name);
    console.log('  FAIL  ' + name + (extra !== undefined ? '  ' + JSON.stringify(extra).slice(0, 400) : ''));
  }
}

// ── 最小合成报告：结构对齐 run_perf_html_test.js 的 android 样本 ─────────────
function makePerf(seed) {
  const perf = [];
  for (let i = 0; i < 10; i++) {
    perf.push({
      timestamp: 1700000000000 + seed * 100000 + i * 1000,
      time: '12:00:0' + i,
      mem: { totalPss: 1000 + i, javaHeap: 10, nativeHeap: 5, code: 1, stack: 1, graphics: 1, privateOther: 1, system: 1 },
      net: { rxKBps: 5, txKBps: 2 },
      gpu: 3,
      temperature: 30 + (i % 3),
      battery: { currentNow: 100, power: 2, level: 80, temperature: 29 },
      fps: 58 + (i % 3),
      jank: i % 5 === 0 ? 2 : 0,
      bigJank: 0,
      cpu: { sysCpu: 20 + (i % 5), procCpu: 10 + (i % 4) },
      cpuCores: { usage: [1, 2], freq: [100, 200] },
    });
  }
  return perf;
}

function makeRawReport(id, seed) {
  return {
    device: {
      name: SENSITIVE[0], model: SENSITIVE[0], brand: SENSITIVE[1],
      deviceId: SENSITIVE[2], udid: SENSITIVE[2],
      category: 'android', osVersion: '13',
      appName: SENSITIVE[4], bundleId: SENSITIVE[3],
    },
    perf: makePerf(seed),
    tag: [[0, 4, SENSITIVE[0] + ' 场景'], [5, 9, '稳态场景']],
    metricConfig: null,
  };
}

function makeIndexEntry(id, seed) {
  return {
    id,
    file: 'history/' + id + '.js',
    createdAtLocal: '2026-11-30 12:0' + seed + ':00',
    platform: 'android',
    deviceName: SENSITIVE[0],
    deviceId: SENSITIVE[2],
    app: SENSITIVE[3],
    samples: 10,
    durationSec: 9,
    kpi: {
      fps: { avg: 59, min: 58, max: 60 },
      cpu: { avg: 12, min: 10, max: 14 },
      mem: { avg: 1005, min: 1000, max: 1009 },
      temp: { avg: 31, min: 30, max: 32 },
      gpu: { avg: 3, min: 3, max: 3 },
      jank: { avg: 1, min: 0, max: 2 },
      bigJank: { avg: 0, min: 0, max: 0 },
    },
    metricConfig: null,
  };
}

// 假 Electron/preload：覆盖 renderer.js 用到的全部 perfAPI 方法。
const UI_MOCK = `
window.__cbs = {};
window.__calls = [];
window.perfAPI = new Proxy({}, {
  get: function (t, k) {
    if (k === 'then' || typeof k === 'symbol') return undefined;
    if (/^on[A-Z]/.test(String(k))) {
      return function (cb) { (window.__cbs[k] = window.__cbs[k] || []).push(cb); return function () {}; };
    }
    window.__calls.push(String(k));
    if (k === 'activationGetState') return async function () {
      return { activated: true, expiryLabel: '2099-12-31', hideActivationHints: true };
    };
    if (k === 'getDevices') return async function () {
      return [{ id: 'uat-dev', model: 'UAT-SENSITIVE-MODEL-X9', wifi: false, platform: 'android' }];
    };
    if (k === 'getAndroidDeviceInfo') return async function () {
      return { brand: 'UAT_SECRET_BRAND', name: 'UAT-SENSITIVE-MODEL-X9', system: 'Android 13' };
    };
    if (k === 'getPackages') return async function () {
      return [{ pkg: 'com.uat.secret.app', label: 'UAT敏感测试应用' }];
    };
    if (k === 'getConfigOut') return async function () { return {}; };
    if (k === 'traceCaptureConfig') return async function () { return {}; };
    return async function () { return { ok: true }; };
  }
});
`;

async function main() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'perfara-uat-'));
  for (const f of ['perf.html', 'library.html', 'echarts.min.js', 'echarts-dark-theme.js']) {
    fs.copyFileSync(path.join(REPORTS, f), path.join(tmp, f));
  }
  // ② 合成报告：perf.html 用 data.js，library.html 用 history/index.js + <id>.js
  const rawA = makeRawReport('uatA', 1);
  const rawB = makeRawReport('uatB', 2);
  fs.writeFileSync(path.join(tmp, 'data.js'), 'var data = ' + JSON.stringify(rawA) + ';\n');
  fs.mkdirSync(path.join(tmp, 'history'), { recursive: true });
  fs.writeFileSync(path.join(tmp, 'history', 'uatA.js'), 'var data = ' + JSON.stringify(rawA) + ';\n');
  fs.writeFileSync(path.join(tmp, 'history', 'uatB.js'), 'var data = ' + JSON.stringify(rawB) + ';\n');
  fs.writeFileSync(path.join(tmp, 'history', 'index.js'),
    'var reportIndex = ' + JSON.stringify([makeIndexEntry('uatA', 1), makeIndexEntry('uatB', 2)]) + ';\n');

  // 单一静态服务：/ui/* → renderer；/node_modules/* → app；其余 → 临时报告目录
  const server = http.createServer((req, res) => {
    let rel = decodeURIComponent(req.url.split('?')[0]).replace(/^\/+/, '') || 'perf.html';
    if (rel === 'favicon.ico') { res.writeHead(204); res.end(); return; }
    let base = tmp;
    if (rel.startsWith('ui/')) { rel = rel.slice(3); base = RENDERER; }
    else if (rel.startsWith('node_modules/')) { base = APP; }
    try {
      const body = fs.readFileSync(path.join(base, rel));
      res.writeHead(200, { 'Content-Type': MIME[path.extname(rel)] || 'application/octet-stream',
        'Cache-Control': 'no-store, must-revalidate' });
      res.end(body);
    } catch (_) { res.writeHead(404); res.end('nf'); }
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const url = (p) => `http://127.0.0.1:${port}/${p}`;

  const browser = await pw.chromium.launch({ executablePath: EDGE, args: ['--no-sandbox', '--headless=new'] });
  const trackErrors = (page) => {
    const errs = [];
    page.on('pageerror', (e) => errs.push(e.message || String(e)));
    page.on('dialog', (d) => d.dismiss().catch(() => {})); // 分享成功会 alert，别让它卡住
    return errs;
  };
  const badText = async (page) => page.evaluate(() => {
    const t = document.body && document.body.innerText ? document.body.innerText : '';
    return { nan: /\bNaN\b/.test(t), undef: /\bundefined\b/.test(t) };
  });

  let browserError = null;
  try {
    // ── ① 主界面：与现有 run_android_start_ux_test.js 同款假 perfAPI ──────────
    console.log('=== ① 主界面 / 连接设备 / 选择应用 / 开始 / 停止 ===');
    const ui = await browser.newPage();
    const uiErrs = trackErrors(ui);
    await ui.addInitScript(UI_MOCK);
    await ui.goto(url('ui/index.html'), { waitUntil: 'load' });
    await ui.waitForTimeout(1400);

    const uiState = await ui.evaluate(() => {
      const vis = (s) => {
        const el = document.querySelector(s);
        return !!(el && !el.hidden && el.style.display !== 'none');
      };
      const enabled = (s) => {
        const el = document.querySelector(s);
        return !!(el && !el.disabled);
      };
      return {
        device: vis('#sel-device') && enabled('#sel-device'),
        app: vis('#sel-app') && enabled('#sel-app'),
        start: vis('#btn-start') && enabled('#btn-start'),
        stop: vis('#btn-stop'),
        // 「打开本地报告」按设计在停止采集后才出现，这里只确认节点存在；
        // 停止后的可见性在下面的 afterStop 里断言。
        openReportNode: !!document.querySelector('#btn-open-report'),
        openLibrary: vis('#btn-open-library') && enabled('#btn-open-library'),
        exportJson: vis('#btn-export-json'),
        status: vis('#status-badge'),
        deviceOptions: document.querySelectorAll('#sel-device option').length,
      };
    });
    check('主界面关键控件可见可点',
      uiState.device && uiState.app && uiState.start && uiState.stop &&
      uiState.openReportNode && uiState.openLibrary && uiState.exportJson && uiState.status,
      uiState);
    check('设备下拉由假 perfAPI 填充', uiState.deviceOptions >= 2, uiState.deviceOptions);

    await ui.selectOption('#sel-device', 'uat-dev').catch(() => {});
    await ui.waitForTimeout(400);
    await ui.selectOption('#sel-app', 'com.uat.secret.app').catch(() => {});
    await ui.click('#btn-start');
    await ui.waitForTimeout(500);
    const afterStart = await ui.evaluate(() => ({
      stopEnabled: !!(document.querySelector('#btn-stop') && !document.querySelector('#btn-stop').disabled),
      prep: (document.querySelector('#prep-hint') || {}).textContent || '',
      badge: (document.querySelector('#status-badge') || {}).textContent || '',
    }));
    check('点开始后停止按钮接管、界面给出准备反馈',
      afterStart.stopEnabled && /准备中|采集中|启动/.test(afterStart.prep + afterStart.badge), afterStart);
    // 真点「停止」而不是直接触发回调：report-launch.js 只在 btnStop.onclick 里
    // 调用 showDeviceReportAfterStop()，这正是 UAT「停止 → 查看报告」的路径。
    await ui.click('#btn-stop');
    await ui.waitForTimeout(400);
    const afterStop = await ui.evaluate(() => {
      const el = document.querySelector('#btn-open-report');
      return {
        startEnabled: !!(document.querySelector('#btn-start') && !document.querySelector('#btn-start').disabled),
        openReportVisible: !!(el && !el.closest('#device-report-section').hidden),
        openReportEnabled: !!(el && !el.disabled),
        hint: (document.querySelector('#start-hint') || {}).textContent || '',
      };
    });
    check('停止后恢复可再次开始', afterStop.startEnabled, afterStop);
    check('停止后「打开本地报告」出现且可用',
      afterStop.openReportVisible && afterStop.openReportEnabled, afterStop);
    const uiBad = await badText(ui);
    check('主界面无可见 NaN / undefined', !uiBad.nan && !uiBad.undef, uiBad);
    check('主界面无 pageerror', uiErrs.length === 0, uiErrs.slice(0, 3));
    await ui.close();

    // ── ③ 报告页：合成报告 → 图表渲染 ────────────────────────────────────────
    console.log('=== ③ 报告页 / 图表渲染 ===');
    const rp = await browser.newPage();
    const rpErrs = trackErrors(rp);
    await rp.goto(url('perf.html'), { waitUntil: 'load' });
    await rp.waitForTimeout(2600);
    const rpState = await rp.evaluate(() => {
      const vis = (s) => {
        const el = document.querySelector(s);
        return !!(el && !el.hidden && el.style.display !== 'none');
      };
      const charts = ['#chart-fps', '#chart-cpu', '#chart-mem'].map((s) => {
        const el = document.querySelector(s);
        let series = 0, points = 0;
        try {
          const inst = window.echarts && window.echarts.getInstanceByDom(el);
          if (inst) {
            const ss = inst.getOption().series || [];
            series = ss.length;
            points = ss.reduce((n, one) => n + ((one.data || []).length), 0);
          }
        } catch (_) {}
        return { id: s, series, points };
      });
      const val = (s) => ((document.querySelector(s) || {}).textContent || '').trim();
      return {
        exportCsv: vis('#btn-export-csv'), exportJson: vis('#btn-export-json'),
        copyGlobal: vis('#btn-copy-global'), charts,
        // #val-cpu 属于隐藏的备用布局，实际可见的进程 CPU 是 #val-proccpu
        vals: { fps: val('#val-fps'), cpu: val('#val-proccpu'), mem: val('#val-mem') },
        canvas: document.querySelectorAll('canvas').length,
      };
    });
    check('报告页关键按钮可见',
      rpState.exportCsv && rpState.exportJson && rpState.copyGlobal, rpState);
    check('报告页 ECharts 出图（3 张图有 series 与数据点）',
      rpState.charts.length === 3 && rpState.charts.every((c) => c.series > 0 && c.points > 0) && rpState.canvas > 0,
      rpState.charts);
    check('报告页 KPI 有数值且非空',
      Object.values(rpState.vals).every((v) => v && v !== '--' && v !== '-'), rpState.vals);
    const rpBad = await badText(rp);
    check('报告页无可见 NaN / undefined', !rpBad.nan && !rpBad.undef, rpBad);
    check('报告页无 pageerror', rpErrs.length === 0, rpErrs.slice(0, 3));
    await rp.close();

    // ── ④⑤ 报告库：卡片 / 对比 / 分享脱敏 ───────────────────────────────────
    console.log('=== ④⑤ 报告库 / 对比 / 分享脱敏 ===');
    // 报告库桩：接住分享点击；不提供 historyIndex，让页面退回 history/index.js。
    const lib = await browser.newPage();
    const libErrs = trackErrors(lib);
    await lib.addInitScript(() => {
      window.__sharedIds = [];
      window.__sharedPayload = null;
      window.reportLib = {
        // 模拟 main.js：读原始 payload → 用同一份 redaction.js 脱敏 → 落分享包
        exportSharedReport: (id) => {
          window.__sharedIds.push(id);
          const raw = window.__uatRawReports && window.__uatRawReports[id];
          const R = window.PerfRedaction;
          if (raw && R) {
            const red = R.redactSharedPayload(raw);
            let text = JSON.stringify(red);
            for (const s of R.collectDeviceSecrets(raw.device)) {
              if (s && s.from) text = text.split(s.from).join(s.to);
            }
            window.__sharedPayload = text;
          }
          return Promise.resolve({ ok: true, path: 'C:/fake/uat-shared.html', bytes: 2048 });
        },
        openReport: () => Promise.resolve({ ok: true }),
        openReportLocation: () => Promise.resolve({ ok: true }),
        exportCompareReport: () => Promise.resolve({ ok: false, canceled: true }),
        xlsxIds: () => Promise.resolve({ ok: true, ids: [] }),
      };
    });
    await lib.goto(url('library.html'), { waitUntil: 'load' });
    await lib.waitForTimeout(1800);
    // 注入生产脱敏模块与原始 payload（CommonJS → window 全局）
    const redSrc = fs.readFileSync(path.join(APP, 'src', 'redaction.js'), 'utf8')
      .replace('module.exports =', 'window.PerfRedaction =');
    await lib.addScriptTag({ content: redSrc });
    await lib.evaluate((reports) => { window.__uatRawReports = reports; }, { uatA: rawA, uatB: rawB });

    const libState = await lib.evaluate(() => {
      const cards = Array.from(document.querySelectorAll('.card'));
      return {
        count: cards.length,
        ids: cards.map((c) => c.dataset.id),
        shareButtons: document.querySelectorAll('.card .export-share').length,
        compareBtn: !!document.querySelector('#btn-compare'),
      };
    });
    check('报告库卡片出现（含两份合成报告）',
      libState.count === 2 && libState.ids.includes('uatA') && libState.ids.includes('uatB'), libState);
    check('卡片「导出分享」按钮与对比入口存在',
      libState.shareButtons === 2 && libState.compareBtn, libState);

    // 分享按钮：点了要调到 reportLib.exportSharedReport，且脱敏后不含敏感串
    await lib.click('.card[data-id="uatA"] .export-share');
    await lib.waitForTimeout(400);
    const shared = await lib.evaluate((secrets) => {
      const text = window.__sharedPayload || '';
      return { ids: window.__sharedIds, leaks: secrets.filter((s) => text.includes(s)), len: text.length };
    }, SENSITIVE);
    check('分享按钮调用 exportSharedReport(id)',
      shared.ids.length === 1 && shared.ids[0] === 'uatA', shared.ids);
    check('分享 payload 经生产 redaction.js 脱敏后不泄露测试敏感串',
      shared.len > 0 && shared.leaks.length === 0, shared);

    // 对比：勾选两份 → 点对比 → 表格/图表渲染且无脏文本
    const checked = await lib.evaluate(() => {
      const boxes = Array.from(document.querySelectorAll('.card-check'));
      for (const b of boxes) {
        b.checked = true;
        b.dispatchEvent(new Event('change', { bubbles: true }));
      }
      return boxes.length;
    });
    await lib.click('#btn-compare');
    await lib.waitForTimeout(1800);
    const cmp = await lib.evaluate(() => {
      const heads = Array.from(document.querySelectorAll('#cmp-head th')).map((t) => t.textContent.trim());
      const rows = document.querySelectorAll('#cmp-body tr').length;
      const charts = document.querySelectorAll('#cmp-charts .chart-box').length;
      const t = document.querySelector('#compare').innerText || '';
      return { on: document.querySelector('#compare').classList.contains('is-on'),
        heads, rows, charts, nan: /\bNaN\b/.test(t), undef: /\bundefined\b/.test(t) };
    });
    check('勾选两份后可进入对比且渲染表格/图表',
      checked === 2 && cmp.on && cmp.heads.length >= 2 && cmp.rows > 0 && cmp.charts > 0,
      { checked, ...cmp });
    check('对比区无 NaN / undefined', !cmp.nan && !cmp.undef, cmp);
    const libBad = await badText(lib);
    check('报告库无可见 NaN / undefined', !libBad.nan && !libBad.undef, libBad);
    check('报告库无 pageerror', libErrs.length === 0, libErrs.slice(0, 3));
    await lib.close();
  } catch (e) {
    browserError = e;
  } finally {
    await browser.close().catch(() => {});
    server.close();
  }
  if (browserError) {
    console.error('HARNESS ERROR', browserError);
    process.exit(2);
  }
  console.log(`\nRESULT: ${pass} PASS / ${fail} FAIL`);
  if (fails.length) console.log('失败项: ' + fails.join(' | '));
  process.exit(fail ? 1 : 0);
}

main().catch((e) => { console.error('HARNESS ERROR', e); process.exit(2); });
