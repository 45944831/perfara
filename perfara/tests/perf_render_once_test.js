'use strict';
/**
 * 报告页「首屏只渲染一次」守卫（P-01）。
 *
 * 背景：第二轮的 P-03 只做了「锚点未变则不重绘」，但长报告（点数 > 2000）
 * 首屏仍然是**两次** 12 图全量 setOption：
 *   ① chartMgr.updateMany(pts) 末尾 rerenderAll() —— 此时锚点还是空集；
 *   ② applyTagBackgroundToCharts() 算出锚点 → 集合由空变非空 → 再次 rerenderAll()。
 * 也就是说，最该优化的长报告场景恰恰没被优化。
 *
 * 现在把锚点计算提到首绘之前（prepareDecimateAnchors），首绘即带上锚点，
 * applyTagBackgroundToCharts 里 setDecimateAnchors 返回 false，不再触发第二次重绘。
 *
 * 本用例既查静态接线（prepareDecimateAnchors 必须在 updateMany 之前调用），
 * 也跑真实抽稀逻辑（锚点确实进了下标集合、未变化时不再重绘）。
 *
 * 用法: node perfara/tests/perf_render_once_test.js
 */
const fs = require('fs');
const path = require('path');

const PERF = path.resolve(__dirname, '..', '..', 'perfara', 'collector', 'resources', 'reports', 'perf.html');
const src = fs.readFileSync(PERF, 'utf8');

let pass = 0, fail = 0;
function check(name, cond, extra) {
  if (cond) { pass += 1; console.log('  ok   ' + name); }
  else { fail += 1; console.log(' FAIL  ' + name + (extra !== undefined ? ' | ' + JSON.stringify(extra) : '')); }
}

const { tryExtractFn: extractFn, extractFns } = require('./_lib/extract-fn.js');

console.log('\n===== 报告首屏单次渲染（P-01） =====\n');

// ── A. 静态接线：锚点必须在第一次渲染之前算好 ──────────────────────────────
{
  const prepCalls = src.match(/prepareDecimateAnchors\(pts\);/g) || [];
  const updateCalls = src.match(/chartMgr\.updateMany\(pts\);/g) || [];
  check('perf.html 定义了 prepareDecimateAnchors',
    /function\s+prepareDecimateAnchors\s*\(/.test(src));
  check('每个渲染分支都先备锚点再 updateMany',
    prepCalls.length === updateCalls.length && updateCalls.length >= 4,
    { prepCalls: prepCalls.length, updateCalls: updateCalls.length });

  // 每一处 prepareDecimateAnchors(pts); 后面紧跟 chartMgr.updateMany(pts);
  const re = /prepareDecimateAnchors\(pts\);\s*\n\s*chartMgr\.updateMany\(pts\);/g;
  const matched = (src.match(re) || []).length;
  check('prepareDecimateAnchors 紧邻在 updateMany 之前（全部命中）',
    matched === updateCalls.length, { matched, updateCalls: updateCalls.length });

  // applyTagBackgroundToCharts 只负责打 markArea；锚点已提前备好 → 集合不变 → 不重绘
  const atbg = extractFn(src, 'applyTagBackgroundToCharts') || '';
  check('applyTagBackgroundToCharts 仍会 setDecimateAnchors（幂等）',
    /setDecimateAnchors\(anchors\)/.test(atbg));
  check('applyTagBackgroundToCharts 的重绘条件是「锚点变了且点数超上限」',
    /anchorChanged\s*&&\s*firstTimes\.length\s*>\s*MAX_RENDER_POINTS/.test(atbg));
  check('prepareDecimateAnchors 里已包含加载段与子场景边界',
    /tags/.test(src) && /ensureLoadingInfo/.test(src));
}

// ── B. 真实抽稀逻辑：锚点确实进了下标集合 ─────────────────────────────────
const anchorsSrc = extractFns(src, ['setDecimateAnchors', 'decimateAnchors', 'decimateIndices']);
if (anchorsSrc) {
  const code = [
    'const DECIMATE_ANCHORS = new Set();',
    anchorsSrc,
    'return { setDecimateAnchors, decimateAnchors, decimateIndices };',
  ].join('\n');
  const api = new Function(code)();

  const changed = api.setDecimateAnchors([7, 43]);
  check('首次写入锚点返回 true（集合有变化）', changed === true, changed);
  const again = api.setDecimateAnchors([7, 43]);
  check('重复写入同一批锚点返回 false（不再触发重绘）', again === false, again);

  const idx = api.decimateIndices(100, 20);
  check('超过上限时才会抽稀', Array.isArray(idx), idx);
  check('抽稀结果包含锚点下标', idx && idx.indexOf(7) >= 0 && idx.indexOf(43) >= 0, idx);
  check('抽稀结果仍保留末点', idx && idx[idx.length - 1] === 99, idx && idx[idx.length - 1]);
  check('短报告不抽稀', api.decimateIndices(100, 200) === null);

  const anchors = api.decimateAnchors(100);
  check('锚点集合可读回', anchors && anchors.has(7) && anchors.has(43), anchors && [...anchors]);
}

// ── C. prepareDecimateAnchors 的行为（用替身注入依赖）──────────────────────
{
  const prepSrc = extractFn(src, 'prepareDecimateAnchors', { exclude: ['ensureLoadingInfo'] });
  if (prepSrc) {
    // 替身：ensureLoadingInfo 返回一段加载段；tags 是外层作用域的子场景标记
    const arr = new Function([
      'const DECIMATE_ANCHORS = new Set();',
      'function ensureLoadingInfo(arr){ return { segments: [{ start: 12, end: 18 }] }; }',
      'const tags = [[3, 5]];',
      extractFns(src, ['setDecimateAnchors', 'decimateAnchors']),
      prepSrc,
      'prepareDecimateAnchors([{ fps: 30 }]);',
      'return [...decimateAnchors(100)];',
    ].join('\n'))().sort((a, b) => a - b);
    check('子场景边界被写入锚点', arr.indexOf(3) >= 0 && arr.indexOf(5) >= 0, arr);
    check('加载段边界被写入锚点', arr.indexOf(12) >= 0 && arr.indexOf(18) >= 0, arr);
  } else {
    check('能抽出 prepareDecimateAnchors', false, '未找到函数');
  }
}

console.log('\n===== 结果: ' + pass + ' PASS / ' + fail + ' FAIL =====\n');
process.exit(fail ? 1 : 0);
