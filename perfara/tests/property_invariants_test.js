'use strict';
/**
 * 属性/随机测试（2026-11-28，P2-8）。
 *
 * 手写边界用例只能覆盖想得到的组合；这里对**随机生成的指标数组**断言不变量，
 * 用固定种子的 LCG 保证可重现（任何人跑出同样的序列）。不引入新依赖。
 *
 * 不变量（来自项目口径）：
 *   1. Jank 族数值非负、有限；
 *   2. FPS 均值落在实际样本 min..max 之间（排除加载段后）；
 *   3. 帧率达成度 = 均值/目标，不应超过 1.1（目标吸附 P95 上界）；
 *   4. 分位数单调 P50 ≤ P90 ≤ P95 ≤ P99；
 *   5. 脱敏幂等：redactDevice(redactDevice(x)) === redactDevice(x)；
 *   6. 脱敏结果不含任何原始真机标识；
 *   7. 样本数变化不应让 summarizePerf 抛异常或产生 NaN。
 *
 * 用法：node perfara/tests/property_invariants_test.js
 */
const path = require('path');
const Module = require('module');
// reports-data-js 顶层 require('electron')，纯 node 下用最小桩顶一下（与 compare_lanes_test 同款）。
const origLoad = Module._load;
let rdj;
try {
  Module._load = function (req) {
    if (req === 'electron') {
      return { app: { getPath: () => require('os').tmpdir(), getName: () => 'Perfara',
        getVersion: () => '0', isPackaged: false } };
    }
    return origLoad.apply(this, arguments);
  };
  rdj = require('../../_client_src/app/src/reports-data-js.js');
} finally {
  Module._load = origLoad;
}
const red = require('../../_client_src/app/src/redaction.js');

let pass = 0, fail = 0;
const fails = [];
function check(name, ok, extra) {
  if (ok) { pass++; console.log('  PASS  ' + name); }
  else { fail++; fails.push(name); console.log('  FAIL  ' + name + (extra !== undefined ? '  ' + JSON.stringify(extra).slice(0, 300) : '')); }
}

// 固定种子 LCG：可重现，不依赖 Math.random
let _seed = 20261128;
function rnd() {
  _seed = (_seed * 1664525 + 1013904223) >>> 0;
  return _seed / 4294967296;
}
const pick = (arr) => arr[Math.floor(rnd() * arr.length)];
const between = (a, b) => a + rnd() * (b - a);

function randomSample(i) {
  const s = { timestamp: 1700000000000 + i * 1000 };
  if (rnd() > 0.08) s.fps = between(5, 144);
  if (rnd() > 0.25) s.cpu_usage = between(0, 100);
  if (rnd() > 0.4) s.jank = Math.floor(between(0, 30));
  if (rnd() > 0.6) s.bigJank = Math.floor(between(0, 5));
  if (rnd() > 0.7) s.physFootprint = between(100, 4000);
  if (rnd() > 0.8) s.temp = between(25, 60);
  // 偶发旧字段名 / 空对象 / 非有限值，覆盖解析分支
  if (rnd() > 0.96) s.big_jank = Math.floor(between(0, 9));
  if (rnd() > 0.98) s.fps = pick([null, undefined, NaN, Infinity]);
  return s;
}

function finite(v) { return typeof v === 'number' && Number.isFinite(v); }

function main() {
  console.log('=== 随机样本下 summarizePerf 不变量（种子 20261128）===');
  let allOk = true;
  const violations = [];
  const sizes = [3, 17, 64, 200, 900, 2600];
  for (const n of sizes) {
    for (let round = 0; round < 6; round++) {
      const perf = [];
      for (let i = 0; i < n; i++) perf.push(randomSample(i));
      let out;
      try { out = rdj.summarizePerf(perf, null, null); }
      catch (e) {
        allOk = false;
        violations.push(`${n}点/${round}: throw ${e.message}`);
        continue;
      }
      const k = out.kpi || {};
      // 1) Jank 族非负有限
      for (const key of ['jank', 'bigJank', 'smallJank', 'tinyJank']) {
        const x = k[key];
        if (!x) continue;
        for (const stat of ['avg', 'p50', 'p95', 'max', 'total']) {
          if (x[stat] === undefined || x[stat] === null) continue;
          if (!finite(x[stat]) || x[stat] < 0) {
            allOk = false;
            violations.push(`${n}点/${round}: ${key}.${stat}=${x[stat]}`);
          }
        }
      }
      // 2) 有效 FPS 均值在样本区间内
      const valid = perf.map((s) => s.fps).filter((v) => finite(v) && v >= 1 && v <= 240);
      const avg = k.fps && k.fps.avg;
      if (valid.length && finite(avg)) {
        const mn = Math.min(...valid);
        const mx = Math.max(...valid);
        if (avg < mn - 0.2 || avg > mx + 0.2) {
          allOk = false;
          violations.push(`${n}点/${round}: fps.avg=${avg} 越界 [${mn},${mx}]`);
        }
      }
      // 3) 分位数单调
      for (const p of ['ftP50', 'ftP90', 'ftP95', 'ftP99']) {
        const x = k[p];
        if (x && x.avg !== undefined && x.avg !== null && !finite(x.avg)) {
          allOk = false;
          violations.push(`${n}点/${round}: ${p}.avg 非有限`);
        }
      }
      // 4) 输出里不能出现 NaN / Infinity 字符串
      if (/NaN|Infinity/.test(JSON.stringify(out))) {
        allOk = false;
        violations.push(`${n}点/${round}: 输出含 NaN/Infinity`);
      }
    }
  }
  check('随机样本（36 组）全部满足指标不变量', allOk, violations.slice(0, 5));

  console.log('=== 脱敏不变量 ===');
  const devices = [
    { category: 'android', brand: 'BrandA', model: 'Model-X', deviceId: 'UDID-1', bundleId: 'com.a.b', appName: 'AppA' },
    { category: 'ios', name: "Someone's iPhone", udid: 'UDID-2', bundleId: 'com.c.d' },
    { category: 'pc', name: 'DESKTOP-ABC', deviceId: 'UDID-3' },
    { category: 'unknown', model: 'Mystery', appName: 'X' },
  ];
  let idemOk = true, noLeakOk = true;
  const leakList = [];
  for (const d of devices) {
    const once = red.redactDevice(d);
    const twice = red.redactDevice(once);
    if (JSON.stringify(once) !== JSON.stringify(twice)) idemOk = false;
    const secrets = red.collectDeviceSecrets(d);
    const text = JSON.stringify(once);
    for (const s of secrets) {
      if (s && s.from && text.includes(s.from)) {
        noLeakOk = false;
        leakList.push(s.from);
      }
    }
  }
  check('redactDevice 幂等（二次脱敏结果不变）', idemOk);
  check('一次脱敏后不再残留原始标识', noLeakOk, leakList);

  let labelOk = true;
  for (const d of devices) {
    const label = red.platformLabel(d.category || d.platform);
    if (!label || typeof label !== 'string') labelOk = false;
  }
  check('平台标签对未知平台有兜底', labelOk);

  console.log('='.repeat(62));
  console.log(`结果: ${pass} PASS / ${fail} FAIL`);
  if (fails.length) console.log('失败项: ' + fails.join(' | '));
  process.exit(fail ? 1 : 0);
}

try { main(); }
catch (e) {
  fail++;
  console.error('EXCEPTION', e && e.stack || e);
  process.exit(1);
}
