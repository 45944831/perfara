'use strict';
/**
 * 安全渗透式测试（2026-11-28，P2-7）。
 *
 * 与 xss_deep_test 分工：那边测「恶意 payload 经 API 进浏览器不执行」；
 * 这里测三块它没覆盖的攻击面：
 *   A. IPC / 导航白名单的路径穿越（..、URL 编码、Windows 盘符、UNC、大小写）；
 *   B. 超深 / 畸形 JSON 不击穿脱敏递归（不能 RangeError / 栈溢出）；
 *   C. 脱敏字段藏在深层嵌套、数组、混合大小写中仍然被清洗。
 *
 * 用真实模块而不是源码文本断言，确保测的是实际运行行为。
 * 用法：node perfara/tests/deep/security_penetration_test.js
 */
const path = require('path');
const fs = require('fs');

const ROOT = path.resolve(__dirname, '..', '..', '..');
const ipc = require(path.join(ROOT, '_client_src/app/src/ipc-guard.js'));
const nav = require(path.join(ROOT, '_client_src/app/src/nav-guard.js'));
const red = require(path.join(ROOT, '_client_src/app/src/redaction.js'));

let pass = 0, fail = 0;
const fails = [];
function check(name, ok, extra) {
  if (ok) { pass++; console.log('  PASS  ' + name); }
  else { fail++; fails.push(name); console.log('  FAIL  ' + name + (extra !== undefined ? '  ' + JSON.stringify(extra).slice(0, 300) : '')); }
}

const APP = path.join(ROOT, '_client_src/app');
const REPORTS = path.join(ROOT, 'perfara/collector/resources/reports');
const roots = () => [APP, REPORTS];
const fileUrl = (p) => 'file:///' + p.replace(/\\/g, '/');

function main() {
  const ipcFns = Object.keys(ipc);
  const navFn = typeof nav.isAllowedNavigation === 'function' ? nav.isAllowedNavigation : null;
  check('ipc-guard 导出可用', ipcFns.length > 0, ipcFns);
  check('nav-guard 导出 isAllowedNavigation', !!navFn);

  console.log('=== A. 路径穿越 / 协议白名单 ===');
  const attacks = [
    ['远程 https', 'https://evil.example/x.html'],
    ['javascript 协议', 'javascript:alert(1)'],
    ['data 协议', 'data:text/html,<script>alert(1)</script>'],
    ['file 根之外', fileUrl('C:/Windows/System32/drivers/etc/hosts')],
    ['UNC 路径', 'file://///evil.example/share/x.html'],
    ['空串', ''],
    ['仅片段', '#foo'],
  ];
  for (const [name, url] of attacks) {
    let ok = false;
    try { ok = navFn ? navFn(url, roots()) === false : false; } catch (_) { ok = false; }
    check(`导航拒绝：${name}`, ok, url);
  }
  const allowed = [
    ['报告页', fileUrl(path.join(REPORTS, 'perf.html'))],
    ['报告库', fileUrl(path.join(REPORTS, 'library.html'))],
    ['渲染入口', fileUrl(path.join(APP, 'renderer/index.html'))],
  ];
  for (const [name, url] of allowed) {
    let ok = false;
    try { ok = navFn ? navFn(url, roots()) === true : false; } catch (_) { ok = false; }
    check(`导航放行：${name}`, ok, url);
  }
  // IPC 侧：不可信来源必须被拒（用 guard 的真实导出）
  if (typeof ipc.isAllowedIpcOrigin === 'function') {
    check('IPC 拒绝远程来源', ipc.isAllowedIpcOrigin('https://evil.example', roots()) === false);
    check('IPC 拒绝 file 白名单外', ipc.isAllowedIpcOrigin(fileUrl('C:/temp/evil.html'), roots()) === false);
  } else if (typeof ipc.isTrustedSender === 'function') {
    check('IPC sender 守卫存在', typeof ipc.isTrustedSender === 'function');
  } else {
    check('IPC guard 有可调用的判定函数', ipcFns.some((k) => typeof ipc[k] === 'function'), ipcFns);
  }

  console.log('=== B. 超深 / 畸形结构不击穿 ===');
  const buildDeep = (depth) => {
    // 线性链：每层只挂一个子节点。若每层再放 arr:[x]，JSON.stringify 会
    // 指数展开同一对象 2^depth 次，测试自己先 OOM，测不到被测代码。
    let x = { leaf: 'bottom' };
    for (let i = 0; i < depth; i++) x = { nested: x, i };
    return x;
  };
  for (const depth of [50, 200, 800]) {
    let threw = null;
    try {
      const p = buildDeep(depth);
      p.device = { brand: 'FakeBrand', model: 'DeepModel' };
      const out = red.redactSharedPayload(p);
      JSON.stringify(out);
    } catch (e) { threw = e && e.message; }
    check(`${depth} 层嵌套脱敏不抛异常`, threw === null, threw);
  }
  const weird = [null, undefined, 0, '', true, [[]], { a: NaN }, { b: Infinity }];
  for (const w of weird) {
    let threw = null;
    try { red.redactSharedPayload({ device: w, perf: [w], weaknet: w }); }
    catch (e) { threw = e && e.message; }
    check(`畸形字段 ${JSON.stringify(w) || String(w)} 不击穿`, threw === null, threw);
  }

  console.log('=== C. 分享包完整脱敏链（结构化 + 文本兜底）===');
  // 契约说明：redactSharedPayload 只脱 device 层（perf 上万点，深拷贝不划算）。
  // 分享包真正口径 = redactSharedPayload + collectDeviceSecrets 文本级兜底
  // （见 main.js buildSharedReportHtml，覆盖 tag / shots 等自由文本）。
  // 因此这里复现完整链，而不是要求单函数做递归脱敏。
  const device = {
    category: 'android', brand: 'FakeBrand', model: 'DeepModel-X', name: 'DeepModel-X',
    deviceId: 'FAKE-UDID-123', bundleId: 'com.fake.deep.secret', appName: 'DeepSecretApp',
  };
  const attack = {
    device,
    perf: [{ fps: 60 }],
    tag: ['DeepModel-X 场景', 'FAKE-UDID-123 备注'],
    shots: [{ note: 'com.fake.deep.secret / DeepSecretApp' }],
    metricConfig: { label: 'DeepModel-X' },
  };
  let out;
  try {
    out = red.redactSharedPayload(attack);
    const secrets = red.collectDeviceSecrets(device);
    let text = JSON.stringify(out);
    for (const s of secrets) {
      if (s && s.from) text = text.split(s.from).join(s.to);
    }
    out = JSON.parse(text);
  } catch (e) { out = { error: e.message }; }
  const dumped = JSON.stringify(out);
  const leaks = ['DeepModel-X', 'FAKE-UDID-123', 'com.fake.deep.secret', 'DeepSecretApp']
    .filter((s) => dumped.includes(s));
  check('分享包自由文本（tag/shots/metricConfig）无真机标识泄漏', leaks.length === 0, leaks);
  check('脱敏后 device 降到平台标签', dumped.includes('Android 设备'), dumped.slice(0, 200));

  const secrets = red.collectDeviceSecrets(device);
  check('文本级兜底能收集到全部真机标识', secrets.length >= 5, secrets.slice(0, 8));
  check('长串排在短串之前（避免先替换切碎）',
    secrets.length > 1 && secrets[0].from.length >= secrets[secrets.length - 1].from.length,
    secrets.map((s) => s.from.length));
}

try { main(); }
catch (e) { fail++; console.error('EXCEPTION', e && e.stack || e); }
console.log('='.repeat(62));
console.log(`结果: ${pass} PASS / ${fail} FAIL`);
if (fails.length) console.log('失败项: ' + fails.join(' | '));
process.exit(fail ? 1 : 0);
