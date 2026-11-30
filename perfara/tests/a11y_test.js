'use strict';
/**
 * 报告页基础无障碍（a11y）守卫。
 *
 * 不依赖 axe-core，只用 playwright-core 的原生页面能力做「基础可访问性」检查：
 *   ① 可见的 button / a / input / select 都有可访问名
 *      （aria-label > aria-labelledby > title > 关联 label > 可见文本 > placeholder）
 *   ② 活动 DOM 无重复 id（模板字符串里的同名 id 不算，只有真正渲染出来的才算）
 *   ③ 抽查关键文本区域的计算样式对比度，正文按 WCAG AA 4.5:1 近似，
 *      大号/加粗文本与填充按钮按 3:1 近似（4.1.2 / 1.4.11 的近似实现）
 *   ④ Tab 键能移动到主要交互元素（不是只停在 body 上）
 *   ⑤ 页面无 pageerror
 *
 * 固定合成数据、固定 1280x800 视口、零新依赖、确定性；退出码非 0 表示失败。
 *
 * 用法:
 *   cd /e/WorkBuddy1/2026-10-19-13-59-27 && . perfara/tests/env.sh && \
 *     "$NODE" perfara/tests/a11y_test.js
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const pw = require('playwright-core');

const PROJ = path.resolve(__dirname, '..', '..');
const REPORTS = path.join(PROJ, 'perfara', 'collector', 'resources', 'reports');
const EDGE = require('./browser.js')();
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json' };
const VIEWPORT = { width: 1280, height: 800 };

let passed = 0, failed = 0;
const FAILS = [];
function check(name, cond, detail) {
  if (cond) { passed++; console.log('  PASS  ' + name); }
  else {
    failed++; FAILS.push(name);
    console.log('  FAIL  ' + name + (detail !== undefined ? '  -> ' + JSON.stringify(detail) : ''));
  }
}

/* ── 固定合成数据：与 data.js / history/index.js 的真实结构一致 ────────────── */
const DEVICE = { name: 'A11yTestDevice', bundleId: 'com.a11y.test', appName: 'A11yTestApp', category: 'android', deviceId: 'A11YFIXED001' };
const PERF = Array.from({ length: 8 }, (_, i) => ({
  timestamp: 1700000000000 + i * 1000,
  time: '12:00:0' + i,
  cpu: { sysCpu: 20 + i, procCpu: 30 + i },
  cpuCores: { usage: [20, 30, 25, 28, 15, 10, 8, 6], freq: [500, 800, 1200, 1800, 2400, 2600, 2600, 2400] },
  mem: { totalPss: 100 + i, memTotalMB: 4096, memAvailableMB: 2048 },
  fps: 60, jank: 1, bigJank: 0,
  net: { rxKBps: 10, txKBps: 5 },
  battery: { level: 90, currentNow: 100, temperature: 32 },
  temperature: 35, gpu: 10, gpuTemp: 40,
}));
const PERF_DATA = { device: DEVICE, perf: PERF, testid: 'a11yfixed001' };
const REPORT_INDEX = [{
  id: 'a11yfixed001',
  file: 'history/a11yfixed001.js',
  createdAt: '2026-01-01T00:00:00.000Z',
  createdAtLocal: '2026-01-01 00:00:00',
  platform: 'android',
  deviceName: DEVICE.name,
  deviceId: DEVICE.deviceId,
  app: DEVICE.bundleId,
  samples: PERF.length,
  durationSec: 8,
  kpi: {
    fps: { avg: 60, min: 60, max: 60 }, cpu: { avg: 25 }, mem: { avg: 104 },
    temp: { avg: 35 }, gpu: { avg: 10 }, gpuTemp: { avg: 40 },
    jank: { avg: 1 }, bigJank: { avg: 0 }, smallJank: { avg: 0 }, tinyJank: { avg: 0 },
  },
}];

function serveReports() {
  const server = http.createServer((req, res) => {
    const rel = decodeURIComponent(req.url.split('?')[0]).replace(/^\/+/, '') || 'perf.html';
    // 防目录穿越：只允许报告目录内的相对路径
    const p = path.resolve(REPORTS, rel);
    if (!p.startsWith(REPORTS + path.sep) && p !== REPORTS) { res.writeHead(403); res.end('forbidden'); return; }
    try {
      const body = fs.readFileSync(p);
      res.writeHead(200, { 'Content-Type': MIME[path.extname(p)] || 'application/octet-stream' });
      res.end(body);
    } catch (e) { res.writeHead(404); res.end('nf'); }
  });
  return new Promise(r => server.listen(0, '127.0.0.1', () => r(server)));
}

/**
 * 在页面里执行的可访问性扫描。所有 DOM 读取都限定在「可见」元素：
 * 隐藏模板 / display:none 的控件不在无障碍树里，不应计入。
 */
function scanPage() {
  const visible = (el) => {
    const cs = getComputedStyle(el);
    const r = el.getBoundingClientRect();
    return cs.display !== 'none' && cs.visibility !== 'hidden' && r.width > 0 && r.height > 0;
  };
  const text = (el) => (el && (el.innerText || el.textContent) || '').trim();

  function accessibleName(el) {
    const aria = (el.getAttribute('aria-label') || '').trim();
    if (aria) return aria;
    const byId = (el.getAttribute('aria-labelledby') || '').trim();
    if (byId) {
      const parts = byId.split(/\s+/).map(id => text(document.getElementById(id))).filter(Boolean);
      if (parts.length) return parts.join(' ');
    }
    const title = (el.getAttribute('title') || '').trim();
    if (title) return title;
    if (el.labels && el.labels.length) {
      const parts = Array.from(el.labels).map(l => text(l)).filter(Boolean);
      if (parts.length) return parts.join(' ');
    }
    const t = text(el);
    if (t) return t;
    // placeholder 是浏览器可访问名计算的兜底来源之一（accname 规范）
    const ph = (el.getAttribute('placeholder') || '').trim();
    if (ph) return ph;
    return '';
  }

  const interactive = Array.from(document.querySelectorAll('button,a,input,select')).filter(visible);
  const unnamed = interactive.filter(el => !accessibleName(el)).map(el => ({
    tag: el.tagName.toLowerCase(), id: el.id, cls: String(el.className || '').slice(0, 50), type: el.getAttribute('type') || '',
  }));

  const ids = Array.from(document.querySelectorAll('[id]')).map(el => el.id);
  const dupIds = Array.from(new Set(ids.filter((id, i) => ids.indexOf(id) !== i)));

  return { unnamed, dupIds, interactiveCount: interactive.length };
}

/** 对比度抽查：选择少量关键文本元素 + 可见按钮，逐个元素计算实际对比度 */
function measureContrast(page, selectors) {
  return page.evaluate((sels) => {
    function parseColor(s) {
      const m = /rgba?\(([^)]+)\)/.exec(s || '');
      if (!m) return null;
      const p = m[1].split(',').map(v => parseFloat(v.trim()));
      if (p.length < 3 || p.some(v => !isFinite(v))) return null;
      return { r: p[0], g: p[1], b: p[2], a: p.length > 3 ? p[3] : 1 };
    }
    function effectiveBg(el) {
      for (let e = el; e; e = e.parentElement) {
        const c = parseColor(getComputedStyle(e).backgroundColor);
        if (c && c.a >= 0.95) return [c.r, c.g, c.b];
      }
      return [255, 255, 255];
    }
    function luminance(rgb) {
      const v = rgb.map(x => {
        const c = x / 255;
        return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
      });
      return 0.2126 * v[0] + 0.7152 * v[1] + 0.0722 * v[2];
    }
    function contrast(fg, bg) {
      const a = luminance(fg), b = luminance(bg);
      return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
    }
    function ratioOf(el, isButton) {
      const cs = getComputedStyle(el);
      const fg = parseColor(cs.color);
      if (!fg) return null;
      const bg = effectiveBg(el);
      const fs = parseFloat(cs.fontSize) || 13;
      const fw = parseInt(cs.fontWeight, 10) || (cs.fontWeight === 'bold' ? 700 : 400);
      const large = fs >= 24 || (fs >= 18.66 && fw >= 700);
      const min = (large || isButton) ? 3.0 : 4.5;
      const r = contrast([fg.r, fg.g, fg.b], bg);
      return {
        sel: el.className ? String(el.className).split(' ')[0] : el.tagName.toLowerCase(),
        ratio: Math.round(r * 100) / 100, min, ok: r + 1e-9 >= min,
      };
    }

    const samples = [];
    for (const sel of sels) {
      const els = Array.from(document.querySelectorAll(sel))
        .filter(e => e.textContent && e.textContent.trim() && getComputedStyle(e).display !== 'none')
        .slice(0, 2);
      for (const e of els) samples.push(ratioOf(e, false));
    }
    // 填充按钮的白色文字按 3:1 近似（WCAG 1.4.11 UI 组件 / 粗体近似）
    const buttons = Array.from(document.querySelectorAll('button'))
      .filter(e => {
        const cs = getComputedStyle(e); const r = e.getBoundingClientRect();
        return !e.disabled && cs.display !== 'none' && r.width > 0 && r.height > 0
          && e.textContent && e.textContent.trim();
      }).slice(0, 4);
    for (const b of buttons) samples.push(ratioOf(b, true));

    const valid = samples.filter(Boolean);
    return {
      samples: valid,
      minRatio: valid.length ? Math.min(...valid.map(s => s.ratio)) : null,
      bad: valid.filter(s => !s.ok),
    };
  }, selectors);
}

async function tabScan(page) {
  await page.evaluate(() => { if (document.activeElement && document.activeElement.blur) document.activeElement.blur(); });
  const seq = [];
  for (let i = 0; i < 12; i++) {
    await page.keyboard.press('Tab');
    seq.push(await page.evaluate(() => {
      const a = document.activeElement;
      if (!a) return 'none';
      return a.tagName.toLowerCase() + (a.id ? '#' + a.id : '');
    }));
  }
  return seq;
}

const CASES = [
  {
    label: 'perf.html',
    file: 'perf.html',
    route: 'data.js',
    injected: 'var data = ' + JSON.stringify(PERF_DATA) + ';',
    textSelectors: ['.rm-device', '.rm-app', '.rm-sub', '.card-value', '.section-label', '.device-info-text'],
    expectTab: 'button#btn-toc',
  },
  {
    label: 'library.html',
    file: 'library.html',
    route: 'history/index.js',
    injected: 'var reportIndex = ' + JSON.stringify(REPORT_INDEX) + ';',
    textSelectors: ['.card-time', '.card-sub', '.kpi-value', '.kpi-label', '.topbar h1', '.topbar .count', '.filter-group label'],
    expectTab: 'button#btn-select-all',
  },
];

(async () => {
  if (!fs.existsSync(EDGE)) {
    console.log('SKIP: 未找到 Edge 可执行文件，跳过 a11y 检查');
    process.exit(0);
  }
  const server = await serveReports();
  const port = server.address().port;
  const browser = await pw.chromium.launch({ executablePath: EDGE, headless: true, args: ['--no-sandbox'] });

  console.log('===== 报告页基础无障碍测试 =====\n');

  for (const c of CASES) {
    console.log('[' + c.label + ']');
    const page = await browser.newPage({ viewport: VIEWPORT });
    const errors = [];
    page.on('pageerror', e => errors.push(String(e.message || e)));
    await page.route('**/' + c.route, r => r.fulfill({ contentType: 'text/javascript', body: c.injected }));
    await page.goto('http://127.0.0.1:' + port + '/' + c.file, { waitUntil: 'load', timeout: 20000 });
    // 等真实渲染完成（perf.html 会异步加载 echarts 后再铺卡片/解读）
    await page.waitForSelector(c.expectTab.replace(/^[^#]*#/, '#'), { timeout: 15000 });
    await page.waitForTimeout(400);

    const scan = await page.evaluate(scanPage);
    check(c.label + ' 可见交互元素均有可访问名',
      scan.unnamed.length === 0 && scan.interactiveCount > 0,
      { interactiveCount: scan.interactiveCount, unnamed: scan.unnamed.slice(0, 5) });

    check(c.label + ' 活动 DOM 无重复 id', scan.dupIds.length === 0, scan.dupIds.slice(0, 5));

    const contrast = await measureContrast(page, c.textSelectors);
    check(c.label + ' 关键文本对比度 >= 4.5:1 / 按钮 >= 3:1',
      contrast.bad.length === 0 && contrast.samples.length >= 3,
      { minRatio: contrast.minRatio, bad: contrast.bad.slice(0, 5), sampled: contrast.samples.length });

    const seq = await tabScan(page);
    check(c.label + ' Tab 可达主要交互元素',
      seq.indexOf(c.expectTab) >= 0 && new Set(seq).size >= 3,
      { expect: c.expectTab, seq: seq.slice(0, 6) });

    check(c.label + ' 无 pageerror', errors.length === 0, errors.slice(0, 3));

    await page.close();
  }

  await browser.close();
  server.close();

  console.log('\n===== 结果: ' + passed + ' PASS / ' + failed + ' FAIL =====');
  if (FAILS.length) console.log('FAILED: ' + FAILS.join(' | '));
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error('FATAL', e); process.exit(1); });
