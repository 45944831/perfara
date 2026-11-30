'use strict';
/**
 * i18n / 本地化长文案布局守卫。
 *
 * 打开真实的 perf.html / library.html，注入固定种子的「超长设备名 / 应用名 /
 * 标签」数据（中文、英文、中英混排、连续无空格串、locale 标识、emoji），
 * 断言纯前端布局在这些文案下不崩：
 *   ① 页面无横向溢出（documentElement.scrollWidth <= clientWidth + 2）
 *   ② 关键卡片未被压扁（宽高仍有合理下限，数量不丢）
 *   ③ 按钮未被挤出可视区、命中测试命中自身、点击不报错
 *   ④ 页面文本无 NaN / undefined / [object Object]
 *   ⑤ 无 pageerror
 *
 * 说明：本用例只测前端布局，不连真机、不测设备侧 locale 解析逻辑；设备 locale
 * 以固定字符串形式注入（zh-CN / en-US / ja-JP 等），验证其在页面上不撑破布局。
 *
 * 零新依赖、确定性、退出码非 0 表示失败。
 *
 * 用法:
 *   cd /e/WorkBuddy1/2026-10-19-13-59-27 && . perfara/tests/env.sh && \
 *     "$NODE" perfara/tests/i18n_layout_test.js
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

/* ── 固定种子文案：全部是常量，不用随机、不读真机 ─────────────────────────── */
const CASES = [
  { name: '中文长名', device: '超长设备名称的中文布局测试案例'.repeat(6), app: '超长应用名称的中文布局测试案例'.repeat(6), tag: '中文标签'.repeat(20), locale: 'zh-CN' },
  { name: '英文长名', device: 'ExtremelyLongDeviceNameForLayoutRegression '.repeat(5), app: 'AnExtremelyLongApplicationDisplayNameForLayout '.repeat(5), tag: 'EnglishTag'.repeat(20), locale: 'en-US' },
  { name: '中英混排', device: '设备Device测试Pro_Max_2026版 '.repeat(6), app: '应用App名称_Release_2026 '.repeat(6), tag: '混排Tag标签_2026'.repeat(15), locale: 'zh-Hans-CN' },
  { name: '连续无空格串', device: 'A'.repeat(180), app: 'com.' + 'b'.repeat(140), tag: 'C'.repeat(160), locale: 'en-US' },
  { name: 'locale 标识串', device: 'zh_CN 日本語デバイス en-US Device 🌏 '.repeat(6), app: 'fr-FR Application 中文应用 ja-JP '.repeat(6), tag: 'locale标签'.repeat(20), locale: 'ja-JP' },
  { name: 'emoji 串', device: '📱💻🎮🖥️'.repeat(24), app: '🚀应用📦名称🎯'.repeat(20), tag: '🏷️标签'.repeat(24), locale: 'zh-CN' },
];

function makePerfData(c) {
  return {
    device: {
      name: c.device, model: c.device, brand: c.device, osVersion: c.locale,
      bundleId: c.app, appName: c.app, category: 'android', deviceId: 'I18NFIXED001',
    },
    perf: Array.from({ length: 6 }, (_, i) => ({
      timestamp: 1700000000000 + i * 1000, time: '12:00:0' + i,
      tag: c.tag,
      cpu: { sysCpu: 20 + i, procCpu: 30 + i },
      cpuCores: { usage: [20, 30, 25, 28, 15, 10, 8, 6], freq: [500, 800, 1200, 1800, 2400, 2600, 2600, 2400] },
      mem: { totalPss: 100 + i, memTotalMB: 4096, memAvailableMB: 2048 },
      fps: 60, jank: 1, bigJank: 0,
      net: { rxKBps: 10, txKBps: 5 },
      battery: { level: 90, currentNow: 100, temperature: 32 },
      temperature: 35, gpu: 10, gpuTemp: 40,
    })),
    testid: 'i18nfixed001',
  };
}

function makeIndex(c) {
  return [{
    id: 'i18nfixed001',
    file: 'history/i18nfixed001.js',
    createdAt: '2026-01-01T00:00:00.000Z',
    createdAtLocal: '2026-01-01 00:00:00',
    platform: 'android',
    deviceName: c.device,
    deviceId: c.locale,
    app: c.app,
    samples: 6,
    durationSec: 6,
    kpi: {
      fps: { avg: 60, min: 60, max: 60 }, cpu: { avg: 25 }, mem: { avg: 104 },
      temp: { avg: 35 }, gpu: { avg: 10 }, gpuTemp: { avg: 40 },
      jank: { avg: 1 }, bigJank: { avg: 0 }, smallJank: { avg: 0 }, tinyJank: { avg: 0 },
    },
  }];
}

function serveReports() {
  const server = http.createServer((req, res) => {
    const rel = decodeURIComponent(req.url.split('?')[0]).replace(/^\/+/, '') || 'perf.html';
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

/** 在页面内测量横向溢出、卡片尺寸、按钮命中、异常文本 */
function measureLayout(page, cfg) {
  return page.evaluate((o) => {
    const de = document.documentElement;
    const overflow = { scrollWidth: de.scrollWidth, clientWidth: de.clientWidth };
    const cards = Array.from(document.querySelectorAll(o.cardSelector)).map(c => {
      const r = c.getBoundingClientRect();
      return { w: Math.round(r.width), h: Math.round(r.height) };
    });
    const btn = document.querySelector(o.buttonSelector);
    let button = { exists: !!btn };
    if (btn) {
      const r = btn.getBoundingClientRect();
      const cx = r.x + r.width / 2, cy = r.y + r.height / 2;
      const hit = document.elementFromPoint(cx, cy);
      button = {
        exists: true, disabled: !!btn.disabled,
        w: Math.round(r.width), h: Math.round(r.height),
        inViewport: r.x >= -1 && r.y >= -1 && r.right <= innerWidth + 1 && r.bottom <= innerHeight + 1,
        hitSelf: !!hit && (hit === btn || btn.contains(hit)),
      };
    }
    const bodyText = document.body.innerText || '';
    const badText = ['NaN', 'undefined', '[object Object]'].filter(t => bodyText.includes(t));
    return { overflow, cards, button, badText };
  }, cfg);
}

const PAGES = [
  {
    label: 'perf.html', file: 'perf.html', route: 'data.js',
    inject: c => 'var data = ' + JSON.stringify(makePerfData(c)) + ';',
    ready: '#btn-toc',
    cardSelector: '.card', buttonSelector: '#btn-toc',
    minCardW: 60, minCardH: 30, minCards: 10,
  },
  {
    label: 'library.html', file: 'library.html', route: 'history/index.js',
    inject: c => 'var reportIndex = ' + JSON.stringify(makeIndex(c)) + ';',
    ready: '.card',
    cardSelector: '#grid .card', buttonSelector: '#btn-select-all',
    minCardW: 200, minCardH: 100, minCards: 1,
  },
];

(async () => {
  if (!fs.existsSync(EDGE)) {
    console.log('SKIP: 未找到 Edge 可执行文件，跳过 i18n 布局检查');
    process.exit(0);
  }
  const server = await serveReports();
  const port = server.address().port;
  const browser = await pw.chromium.launch({ executablePath: EDGE, headless: true, args: ['--no-sandbox'] });

  console.log('===== i18n / 长文案布局测试 =====\n');

  for (const pcfg of PAGES) {
    console.log('[' + pcfg.label + ']');
    for (const c of CASES) {
      const page = await browser.newPage({ viewport: VIEWPORT });
      const errors = [];
      page.on('pageerror', e => errors.push(String(e.message || e)));
      await page.route('**/' + pcfg.route, r => r.fulfill({ contentType: 'text/javascript', body: pcfg.inject(c) }));
      await page.goto('http://127.0.0.1:' + port + '/' + pcfg.file, { waitUntil: 'load', timeout: 20000 });
      await page.waitForSelector(pcfg.ready, { timeout: 15000 });
      await page.waitForTimeout(300);

      const m = await measureLayout(page, {
        cardSelector: pcfg.cardSelector, buttonSelector: pcfg.buttonSelector,
      });
      const tag = pcfg.label + ' / ' + c.name;

      check(tag + ' 无横向溢出',
        m.overflow.scrollWidth <= m.overflow.clientWidth + 2, m.overflow);

      const squashed = m.cards.filter(x => x.w < pcfg.minCardW || x.h < pcfg.minCardH);
      check(tag + ' 关键卡片未被压扁',
        m.cards.length >= pcfg.minCards && squashed.length === 0,
        { count: m.cards.length, minCards: pcfg.minCards, squashed: squashed.slice(0, 3), sample: m.cards.slice(0, 2) });

      check(tag + ' 按钮可见且命中自身',
        m.button.exists && !m.button.disabled && m.button.w > 0 && m.button.h > 0
        && m.button.inViewport && m.button.hitSelf, m.button);

      // 真正点一下：确认长文案没把按钮遮住 / 点不出错
      let clickErr = null;
      try { await page.click(pcfg.buttonSelector, { timeout: 5000 }); } catch (e) { clickErr = String(e.message || e); }
      let afterClick = true;
      if (pcfg.label === 'library.html') {
        // 浏览器预览没有 reportLib.canDelete()，删除按钮会保持 disabled；
        // 用「已选 N」计数确认「全选」这次点击真的生效了。
        afterClick = await page.evaluate(() => {
          const el = document.getElementById('count-label');
          return !!el && /已选\s*1/.test(el.textContent || '');
        });
      }
      check(tag + ' 按钮可点击', !clickErr && afterClick && errors.length === 0,
        { clickErr, afterClick, errors: errors.slice(0, 2) });

      check(tag + ' 无 NaN/undefined/[object Object] 文本', m.badText.length === 0, m.badText);

      await page.close();
    }
  }

  await browser.close();
  server.close();

  console.log('\n===== 结果: ' + passed + ' PASS / ' + failed + ' FAIL =====');
  if (FAILS.length) console.log('FAILED: ' + FAILS.join(' | '));
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error('FATAL', e); process.exit(1); });
