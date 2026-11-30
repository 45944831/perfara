'use strict';
/**
 * 测试用的「按名抽取函数」工具（替代各测试文件里各自实现的一份）。
 *
 * 背景：多个测试把 `main.js` / `perf.html` 里的函数按名字抠出来，放进 `new Function`
 * 里跑，好处是不用启动 Electron/浏览器就能测纯逻辑。旧实现只抽指定的那一个函数，
 * 一旦被测函数内部调用了新增的辅助函数，测试就会报 `xxx is not defined`——过去
 * 已经因此改过两轮「记得把新函数加进列表」。这里改成**自动带上被调用的顶层函数**：
 *
 *   - 只跟随「函数体里以 `名字(` 形式出现」的调用，不误拉同名变量；
 *   - 递归，带环检测（A→B→A 不会死循环）；
 *   - 依赖函数声明会一起返回，函数声明提升保证调用顺序无关。
 *
 * 有些调用方用「参数注入 / 正则替换」提供自己的 `getHistoryDir` 之类实现，
 * 这类名字通过 `opts.exclude` 排除，避免真实现被一起抽出来覆盖掉替身。
 *
 * 限制（有意为之）：只认 `function name(...)` 声明，不认 `const name = () =>`；
 * 箭头函数请继续用各测试自己的 extractConst/内联写法。
 */

/** 按大括号配对抠出单个函数源码（不解析字符串/注释，够用且各测试一直这么用）。 */
function sliceFn(src, name) {
  const needle = 'function ' + name + '(';
  const i = src.indexOf(needle);
  if (i < 0) throw new Error('未找到函数：' + name);
  // 前面若紧邻 async 关键字，必须一并带上：只抠出 "function name(...)" 会把
  // async 前缀丢掉，函数体里的 await 就变成「await is only valid in async functions」。
  let start = i;
  const head = src.slice(Math.max(0, i - 16), i);
  const am = head.match(/async[ \t]*$/);
  if (am) start = i - am[0].length;
  let depth = 0;
  let started = false;
  let j = i;
  for (; j < src.length; j++) {
    const c = src[j];
    if (c === '{') { depth++; started = true; }
    else if (c === '}') { depth--; if (started && depth === 0) { j++; break; } }
  }
  return src.slice(start, j);
}

/** 源码里所有顶层/浅层 `function name(` 的名字（含 async function）。 */
function definedNames(src) {
  const names = new Set();
  const re = /(?:^|\n)[ \t]{0,8}(?:async[ \t]+)?function[ \t]+([A-Za-z_$][\w$]*)[ \t]*\(/g;
  let m;
  while ((m = re.exec(src))) names.add(m[1]);
  return names;
}

function escapeRe(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function collect(src, name, state) {
  if (state.included.has(name)) return;
  const body = sliceFn(src, name);
  state.included.add(name);
  // 先收集依赖，再拼自己：读起来是「依赖在前」，且不影响语义（声明提升）
  for (const dep of state.names) {
    if (dep === name || state.included.has(dep) || state.excluded.has(dep)) continue;
    const called = new RegExp('(^|[^\\w$.])' + escapeRe(dep) + '[ \\t]*\\(').test(body);
    if (!called) continue;
    collect(src, dep, state);
  }
  state.parts.push(body);
}

function newState(src, opts) {
  const exclude = (opts && opts.exclude) || [];
  return {
    names: definedNames(src),
    excluded: new Set(exclude),
    parts: [],
    included: new Set(),
  };
}

/**
 * 抽取函数及其内部调用到的其它顶层函数。
 * @param {string} src 源码全文
 * @param {string} name 函数名
 * @param {{exclude?: string[]}} [opts] exclude：永不自动抽取的名字（由调用方提供替身）
 * @returns {string} 可直接 eval 的源码片段
 */
function extractFn(src, name, opts) {
  const state = newState(src, opts);
  collect(src, name, state);
  return state.parts.join('\n\n');
}

/**
 * 一次抽多个，自动去重（多个入口共享的依赖只出现一次）。
 * 去重很关键：同一函数出现两份时，后一份会覆盖前一份——若调用方只对第一份做了
 * 正则替换/改写，运行时生效的仍是被改坏的那份。
 */
function extractFns(src, names, opts) {
  const state = newState(src, opts);
  for (const n of names) collect(src, n, state);
  return state.parts.join('\n\n');
}

/** 同 extractFn，但函数不存在时返回 null（给「可选函数」的测试用）。 */
function tryExtractFn(src, name, opts) {
  try {
    return extractFn(src, name, opts);
  } catch (_) {
    return null;
  }
}

module.exports = { extractFn, extractFns, tryExtractFn, sliceFn, definedNames };
