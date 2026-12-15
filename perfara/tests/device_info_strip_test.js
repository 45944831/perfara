'use strict';
/**
 * 设备信息条（renderer/device-info-strip.js）离线单测。
 *
 * 该模块是四个平台页面共用的设备信息格式化函数，此前是覆盖率基线里唯一
 * 没有任何测试触达的模块。这里补两块：
 *   1) 在浏览器全局语义（只有 window、没有 require）下加载脚本，验证输出文案；
 *   2) 接线守卫：四平台页面都按「strip 先于页面脚本」的顺序加载，三个调用方
 *      确实使用 formatDeviceInfoText 且保留 typeof 守卫。
 * 不需要 Electron / 浏览器 / 设备。
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..', '..');
const RENDERER = path.join(ROOT, '_client_src', 'app', 'renderer');

let pass = 0;
let fail = 0;
function check(name, cond, detail) {
  if (cond) { pass++; console.log('  PASS ' + name); }
  else { fail++; console.log('  FAIL ' + name + (detail === undefined ? '' : ' -> ' + JSON.stringify(detail))); }
}

// ── 1. 在浏览器全局语义下加载模块 ───────────────────────────────────────────
const src = fs.readFileSync(path.join(RENDERER, 'device-info-strip.js'), 'utf8');
const sandbox = { window: {} };
vm.runInNewContext(src, sandbox, { filename: 'device-info-strip.js' });
const fmt = sandbox.window.formatDeviceInfoText;
check('模块把 formatDeviceInfoText 挂到 window', typeof fmt === 'function');

if (typeof fmt === 'function') {
  const full = fmt({ name: 'Pixel 9', brand: 'Google', system: 'Android 16' });
  check('完整字段按 名称/品牌/系统 顺序输出',
    full === '名称：Pixel 9　品牌：Google　系统：Android 16', full);
  check('缺省字段不出现', fmt({ name: 'OnlyName' }) === '名称：OnlyName');
  check('仅品牌与系统时保持顺序', fmt({ brand: 'B', system: 'S' }) === '品牌：B　系统：S');
  check('仅系统也可单独展示', fmt({ system: 'Android 16' }) === '系统：Android 16');

  const empties = [null, undefined, '', 'x', 42, [], {}, { name: '', brand: null, system: undefined }];
  check('空值 / 非对象 / 全空字段返回空串', empties.every((v) => fmt(v) === ''),
    empties.map((v) => fmt(v)));

  const input = { name: 'N', brand: 'B' };
  const before = JSON.stringify(input);
  fmt(input);
  check('不修改传入对象', JSON.stringify(input) === before);
}

// ── 2. 接线：四平台页面加载脚本，且先于页面脚本 ─────────────────────────────
const pages = [
  ['index.html', 'renderer.js'],
  ['iphone.html', 'iphone.js'],
  ['iphone_gpu.html', 'iphone_gpu.js'],
  ['pc.html', 'pc.js'],
];
for (const [htmlName, pageScript] of pages) {
  const html = fs.readFileSync(path.join(RENDERER, htmlName), 'utf8');
  const iStrip = html.indexOf('<script src="device-info-strip.js"></script>');
  const iPage = html.indexOf(`<script src="${pageScript}"></script>`);
  check(`${htmlName} 加载 device-info-strip.js`, iStrip >= 0);
  check(`${htmlName} 中 strip 先于 ${pageScript}`, iStrip >= 0 && iPage > iStrip,
    { iStrip, iPage });
}

// ── 3. 三个调用方确实使用且保留 typeof 守卫 ──────────────────────────────────
for (const file of ['renderer.js', 'iphone.js', 'iphone_gpu.js']) {
  const js = fs.readFileSync(path.join(RENDERER, file), 'utf8');
  check(`${file} 调用 formatDeviceInfoText(info)`, /formatDeviceInfoText\(info\)/.test(js));
  check(`${file} 保留 typeof 守卫`,
    /typeof\s+formatDeviceInfoText\s*===\s*['"]function['"]/.test(js));
}

console.log(`\n结果: ${pass} PASS / ${fail} FAIL`);
process.exit(fail ? 1 : 0);
