'use strict';
/**
 * L3 param_accuracy_pkg 两项 FAIL 的定量复核（2026-12-15）。
 *
 * 背景：v2.3 发布包补测 L3 时两项 FAIL——
 *   ① fps 有效率 0.729 < 0.80；② 均帧 expect 11.8 vs 报告 8.5。
 * 初判是「测试全段口径 vs 报告剔除加载段口径」错位，本测试用报告页**真实函数**
 * 加受控加载段替身，定量证明这一错位，供人工复核决定改断言还是改产品，
 * 而不是凭直觉放宽阈值。
 *
 * 做法：从 perf.html 抽取 fpsStatPts / fpsSeriesOf / fpsDerivedMetrics 真身，
 * 注入 ensureLoadingInfo 替身（把前 N 个点标为加载段）。构造「前 8 点低帧加载段
 * + 后 43 点稳定 118fps」的合成序列（与 L3 实测 51 有效点 / 剔除 8 个吻合），
 * 对比：
 *   - 报告 KPI 口径 = fpsDerivedMetrics(fpsSeriesOf(fpsStatPts(pts)))
 *   - 测试当前口径 = 对全段 fpsPts 逐样本 1000/fps 求均值
 * 断言二者确实不同，且报告口径与「剔除后逐样本均值」一致、与实测报告值(8.5)同量级。
 */
const fs = require('fs');
const path = require('path');
const { extractFns, extractFn } = require('../_lib/extract-fn.js');

const ROOT = path.resolve(__dirname, '..', '..', '..');
const PERF_HTML = path.join(ROOT, 'perfara', 'collector', 'resources', 'reports', 'perf.html');

let pass = 0, fail = 0;
const check = (name, ok, extra) => {
  if (ok) { pass++; console.log('PASS  ' + name); }
  else { fail++; console.log('FAIL  ' + name + (extra !== undefined ? '  | ' + JSON.stringify(extra) : '')); }
};

const src = fs.readFileSync(PERF_HTML, 'utf8');
// 抽取报告真身；exclude ensureLoadingInfo 用自己的受控替身。
const fns = extractFns(src, ['fpsStatPts', 'fpsSeriesOf', 'fpsDerivedMetrics'],
  { exclude: ['ensureLoadingInfo'] });
const mean = (a) => a.length ? a.reduce((x, y) => x + y, 0) / a.length : NaN;

// 受控加载段替身：前 LOADING_N 个点标记剔除，mask[i]=1 表示加载段。
const LOADING_N = 8;
const SHAPED = (arr) => {
  const n = 8; // 与 LOADING_N 保持一致；内联以免 new Function 求值域看不到外层常量
  const mask = arr.map((_, i) => i < n ? 1 : 0);
  return { segments: [{ start: 0, end: n - 1 }], mask,
    excludedSamples: n, targetHz: 120 };
};
const api = new Function([
  'const MAKE_INFO = __MAKE_INFO__;',
  'function ensureLoadingInfo(a){ return MAKE_INFO(a); }',
  fns,
  'return { fpsStatPts, fpsSeriesOf, fpsDerivedMetrics };',
].join('\n').replace('__MAKE_INFO__', SHAPED.toString()))();

// 合成序列：前 8 点加载段低帧（30~55），后 43 点稳定 118fps（与 L3 报告均值一致）
const pts = [];
for (let i = 0; i < 51; i++) {
  pts.push({ fps: i < LOADING_N ? 30 + (i % 5) * 5 : 118, dtMs: 1000 });
}
const kpiPts = api.fpsStatPts(pts);                       // 报告 KPI 用的 pts（加载段 fps=null）
const reportSeries = api.fpsSeriesOf(kpiPts);            // 过滤 null 后的有效序列
const fm = api.fpsDerivedMetrics(reportSeries, 120);
const reportFt = fm.frameTime;

const allFps = pts.filter(p => typeof p.fps === 'number' && p.fps > 0).map(p => p.fps);
const testFt = mean(allFps.map(v => 1000 / v));          // 测试当前口径（全段）
const keptFt = mean(reportSeries.map(v => 1000 / v));    // 剔除后逐样本口径

check('报告 KPI 序列剔除加载段（加载段 fps 置 null）',
  kpiPts.slice(0, LOADING_N).every(p => p.fps === null));
check('报告保留非加载段 fps',
  reportSeries.length === 43 && reportSeries.every(v => v === 118),
  { len: reportSeries.length });
check('报告均帧 = 剔除后逐样本 1000/fps 均值',
  Math.abs(reportFt - keptFt) < 1e-6, { reportFt, keptFt });
check('报告均帧 ≈ 1000/剔除后均值（波动小时同量级）',
  Math.abs(reportFt - 1000 / mean(reportSeries)) < 0.5,
  { reportFt, naive: 1000 / mean(reportSeries) });
check('测试全段口径确实偏高（两口径不等价）',
  testFt > reportFt * 1.2, { testFt, reportFt });
check('剔除后均帧与 L3 实测报告值 8.5 同量级',
  Math.abs(keptFt - 8.5) < 0.5, { keptFt, observed: 8.5 });
// fps 有效率口径：L3 实测 70 拍中 19 拍无新帧写 null（51/70=0.729）。
// 报告的 fpsSeriesOf 会把 null 过滤掉；验证过滤后有效点数与实测吻合，
// 说明 null 是「未测到写 null」的正确降级，不是采集丢失。
// 精确构造 70 点：前 19 个 null（无新帧）+ 后 51 个有效，复现 L3 实测 51/70。
const raw70 = Array.from({ length: 70 }, (_, i) => ({ fps: (i < 19 ? null : 118) }));
const filtered = api.fpsSeriesOf(raw70);
check('无新帧写 null 被报告过滤（51/70，与 L3 实测吻合）',
  filtered.length === 51 && raw70.filter(p => p.fps === null).length === 19,
  { kept: filtered.length, nulls: raw70.filter(p => p.fps === null).length });

console.log(`\nRESULT: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
