'use strict';

/**
 * JS 覆盖率基线（2026-11-28 首版；2026-11-30 增补 staticReach）。
 *
 * 工程没有 c8/nyc，Node 22 自带 V8 覆盖率：设 NODE_V8_COVERAGE 后跑测试，
 * 会产出 V8 JSON。本脚本跑一组代表性用例，合并区间后按文件给出字节覆盖率。
 *
 * ⚠ 重要口径（2026-11-30）：本工程 74% 的测试是「读源码文本 + new Function 抽取
 *   函数执行」，V8 看不到业务模块（URL 为空/匿名），所以 overallPct 长期为 0，
 *   它不是「代码没被测试」，而是「V8 统计口径对这类测试无效」。真正可参考的指标是
 *   staticReach（静态触达/代理指标）与 moduleLoad（真实 require 审计）。
 *
 * 不安装任何依赖，不修改业务代码，输出写到 perfara/tests/_run_out/coverage/。
 * 不设覆盖率失败门槛（本脚本仅作观测，退出码只反映抽样用例是否跑通）。
 *
 * 用法：node tools/coverage_baseline.js
 */
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const OUT = path.join(ROOT, 'perfara', 'tests', '_run_out', 'coverage');
const COVDIR = path.join(OUT, 'raw');
const NODE_PATH = process.env.NODE_PATH ||
  'C:/Users/user/.workbuddy-ai/binaries/node/workspace/node_modules';

// 子测试里用 `process.env.PY_VENV || tools/.venv/Scripts/python.exe` 找解释器。
// 本工具不走 perfara/tests/env.sh，必须自己补这个变量：干净 checkout / CI 上没有
// tools/.venv，不补就会 spawn 一个不存在的路径，子测试以未捕获 ENOENT 崩溃，
// 看起来像「测试挂了」，其实是夹具路径没传进去。
//
// 必须是**绝对路径**：子测试里有 `if (!fs.existsSync(PY)) throw` 的守卫，
// 传裸命令名（"python"）会被判定为「缺 tools/.venv」而直接抛错。
function resolvePyVenv() {
  const local = path.join(ROOT, 'tools', '.venv', 'Scripts', 'python.exe');
  if (process.env.PY_VENV) return process.env.PY_VENV;
  if (fs.existsSync(local)) return local;
  const probe = process.platform === 'win32' ? 'python' : 'python3';
  try {
    const r = spawnSync(probe, ['-c', 'import sys;print(sys.executable)'], {
      encoding: 'utf8', timeout: 20000,
    });
    const exe = String(r.stdout || '').trim().split('\n').pop();
    if (exe && fs.existsSync(exe)) return exe;
  } catch (_e) { /* 落到裸命令名，由子测试自己报错 */ }
  return probe;
}
const PY_VENV = resolvePyVenv();

const TESTS = [
  'perfara/tests/nav_guard_test.js',
  'perfara/tests/redaction_test.js',
  'perfara/tests/perf_render_once_test.js',
  'perfara/tests/report_phase_trend_test.js',
  'perfara/tests/round2_fixes_test.js',
  'perfara/tests/ipc_guard_test.js',
  'perfara/tests/deep/weaknet_report_test.js',
  'perfara/tests/deep/xss_deep_test.js',
];

// 业务 JS 模块的搜索目录（V8 files / moduleLoad / staticReach 共用同一集合，便于对照）。
const MODULE_DIRS = ['_client_src/app/src', '_client_src/app/renderer', '_client_src/app'];

function clearDir(dir) {
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
}

function runTests() {
  const env = Object.assign({}, process.env, {
    NODE_PATH,
    NODE_V8_COVERAGE: COVDIR,
    PYTHONIOENCODING: 'utf-8',
    PY_VENV,
  });
  const summary = [];
  for (const t of TESTS) {
    const p = spawnSync(process.execPath, [t], {
      cwd: ROOT, env, encoding: 'utf8', timeout: 180000,
    });
    const lines = (p.stdout + '\n' + p.stderr).trim().split('\n');
    summary.push({
      name: path.basename(t),
      code: p.status,
      signal: p.signal || null,
      tail: lines.slice(-2).join(' ').slice(0, 160),
      // 失败时留完整尾部，否则只剩一行 "Node.js v20.x" 无法定位
      detail: p.status === 0 ? '' : lines.slice(-14).join('\n').slice(-1600),
    });
  }
  return summary;
}

function fileFromUrl(url) {
  if (!url.startsWith('file:')) return null;
  let p = decodeURIComponent(url.slice(5));
  if (p.startsWith('///')) p = p.slice(2);
  else if (p.startsWith('//')) p = p.slice(1);
  p = p.replace(/\//g, path.sep);
  return path.resolve(p);
}

function coveredBytes(ranges) {
  const hits = ranges
    .filter((r) => Number(r.count) > 0)
    .map((r) => [Number(r.startOffset) || 0, Number(r.endOffset) || 0])
    .filter((r) => r[1] > r[0])
    .sort((a, b) => a[0] - b[0]);
  let total = 0;
  let start = -1;
  let end = -1;
  for (const [s, e] of hits) {
    if (s > end) {
      if (start >= 0) total += end - start;
      start = s;
      end = e;
    } else if (e > end) {
      end = e;
    }
  }
  if (start >= 0) total += end - start;
  return total;
}

function aggregate() {
  const byFile = new Map();
  for (const name of fs.readdirSync(COVDIR)) {
    if (!name.endsWith('.json')) continue;
    let data;
    try {
      data = JSON.parse(fs.readFileSync(path.join(COVDIR, name), 'utf8'));
    } catch (_) {
      continue;
    }
    for (const entry of data.result || []) {
      const file = fileFromUrl(entry.url);
      if (!file) continue;
      let acc = byFile.get(file);
      if (!acc) {
        acc = { ranges: [], functions: new Set() };
        byFile.set(file, acc);
      }
      for (const fn of entry.functions || []) {
        if (fn.functionName) acc.functions.add(fn.functionName);
        for (const r of fn.ranges || []) acc.ranges.push(r);
      }
    }
  }
  const rows = [];
  for (const [file, acc] of byFile) {
    const rel = path.relative(ROOT, file).replace(/\\/g, '/');
    if (!rel.startsWith('_client_src/app/') && !rel.startsWith('perfara/backend/')) continue;
    let size;
    try {
      size = fs.statSync(file).size;
    } catch (_) {
      continue;
    }
    const covered = coveredBytes(acc.ranges);
    rows.push({
      file: rel,
      pct: size ? Math.min(100, (covered / size) * 100) : 0,
      covered,
      size,
      functions: acc.functions.size,
    });
  }
  rows.sort((a, b) => a.pct - b.pct);
  return rows;
}

/** 列出全部业务 JS 模块（相对路径，统一 / 分隔）。 */
function listBusinessModules() {
  const modules = [];
  for (const dir of MODULE_DIRS) {
    const abs = path.join(ROOT, dir);
    if (!fs.existsSync(abs)) continue;
    for (const name of fs.readdirSync(abs)) {
      if (!name.endsWith('.js')) continue;
      modules.push((dir + '/' + name).replace(/\\/g, '/'));
    }
  }
  return modules;
}

/**
 * 模块加载审计（真实 require）：74% 的测试是「读源码文本 + new Function 执行抽取
 * 函数」，V8 覆盖率看不到业务模块（URL 为空）。此审计统计有多少业务 JS 模块被
 * 测试真正 require 过（而非仅文本比对）。
 */
function moduleLoadAudit() {
  const testFiles = [];
  const walk = (dir) => {
    for (const name of fs.readdirSync(dir)) {
      const p = path.join(dir, name);
      const st = fs.statSync(p);
      if (st.isDirectory()) walk(p);
      else if (name.endsWith('.js')) testFiles.push(p);
    }
  };
  walk(path.join(ROOT, 'perfara', 'tests'));
  const required = new Set();
  for (const file of testFiles) {
    let src;
    try {
      src = fs.readFileSync(file, 'utf8');
    } catch (_) {
      continue;
    }
    for (const m of src.matchAll(/require\(['"]([^'"]+)['"]\)/g)) required.add(m[1]);
  }
  const modules = [];
  for (const rel of listBusinessModules()) {
    const name = path.basename(rel);
    const stem = name.slice(0, -3);
    const loaded = [...required].some((r) => {
      if (!r.startsWith('.')) return false;
      // 测试从 perfara/tests/deep/ 深处 require，路径带多层 ../；
      // 只按「模块名 + 所属目录」匹配末尾，不依赖相对层级。
      const norm = r.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\.js$/, '');
      if (norm === stem || norm.endsWith('/' + stem)) return true;
      return rel.endsWith('/' + norm + '.js');
    });
    modules.push({ file: rel, loaded });
  }
  const loaded = modules.filter((m) => m.loaded);
  return {
    total: modules.length,
    loaded: loaded.length,
    pct: modules.length ? Number(((loaded.length / modules.length) * 100).toFixed(1)) : 0,
    loadedFiles: loaded.map((m) => m.file),
  };
}

// ---------- staticReach：静态触达 / 代理指标 ----------
// 思路：对「读源码文本 + new Function」型测试，V8 字节覆盖不可用；改为在测试源码里
// 找「对业务模块的引用痕迹」，分四个信道（channel），任一命中即视为该模块被触达：
//   require   —— require 参数里出现模块名（含 path.join(APP,'src','xxx.js') 动态形式）
//   filePath  —— 测试文本里出现模块文件路径串（xxx.js / src/xxx.js / _client_src/app/...）
//   symbol    —— 测试引用了该模块导出的符号名（如 WeaknetSegments、getMachineUid）
//   snippet   —— 测试里出现该模块独有的长字符串片段（源码片段比对）
// 这是一个「代理指标（proxy metric）」，只证明测试代码提到了/引用了模块，不证明
// 该模块的每一行都被执行过，也不等同语句/分支覆盖率。

// 过于通用的符号名不作为 symbol 证据，避免跨模块误判。
const GENERIC_SYMBOLS = new Set([
  'start', 'stop', 'init', 'get', 'set', 'run', 'check', 'main', 'update', 'handle',
  'parse', 'format', 'reset', 'load', 'save', 'open', 'close', 'send', 'default',
  'value', 'data', 'name', 'type', 'list', 'read', 'write', 'call', 'test', 'uuid',
  'index', 'config', 'string', 'number', 'object', 'array', 'length', 'create',
]);

function escapeRe(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** 从模块源码里抽「导出符号名」+「顶层函数名」，作为 symbol 信道指纹。 */
function moduleSymbols(src) {
  const out = new Set();
  // module.exports = { a, b, c: d, ... }
  for (const m of src.matchAll(/(?:module\.)?exports\s*=\s*\{([^}]*)\}/g)) {
    for (const part of m[1].split(',')) {
      const name = part.trim().split(':')[0].trim();
      if (/^[A-Za-z_$][\w$]*$/.test(name)) out.add(name);
    }
  }
  // module.exports.foo = ... / exports.foo = ...
  for (const m of src.matchAll(/(?:module\.)?exports\.([A-Za-z_$][\w$]*)\s*=/g)) out.add(m[1]);
  // 顶层函数声明
  for (const m of src.matchAll(/(?:^|\n)[ \t]{0,4}(?:async[ \t]+)?function[ \t]+([A-Za-z_$][\w$]*)[ \t]*\(/g)) {
    out.add(m[1]);
  }
  return [...out].filter((n) => n.length >= 4 && !GENERIC_SYMBOLS.has(n.toLowerCase()));
}

/** 从模块源码里抽「较长且唯一的字符串字面量」，作为 snippet 信道指纹。 */
function moduleSnippets(src) {
  const out = new Set();
  const re = /'([^'\\\n]{12,})'|"([^"\\\n]{12,})"|`([^`\\\n]{12,})`/g;
  for (const m of src.matchAll(re)) {
    const s = (m[1] || m[2] || m[3] || '').trim();
    if (!s || /^https?:\/\//.test(s) || /^\s*$/.test(s)) continue;
    out.add(s);
  }
  return [...out];
}

/** 递归收集 perfara/tests 下的 .js / .py 测试文件（排除产物目录）。 */
function collectTestFiles() {
  const out = [];
  const walk = (dir) => {
    for (const name of fs.readdirSync(dir)) {
      const p = path.join(dir, name);
      const st = fs.statSync(p);
      if (st.isDirectory()) {
        if (name === '_run_out' || name === 'node_modules') continue;
        walk(p);
      } else if (name.endsWith('.js') || name.endsWith('.py')) {
        out.push(p);
      }
    }
  };
  walk(path.join(ROOT, 'perfara', 'tests'));
  return out;
}

/**
 * 静态触达审计：扫描全部测试源码，逐模块判断是否被引用，并统计触达用例（文件）数。
 * 输出明确标注为「静态触达/代理指标」，与 V8 字节覆盖区分开。
 */
function staticReachAudit() {
  const modules = listBusinessModules();
  const testFiles = collectTestFiles();

  // 预读测试源码 + require 参数。
  const tests = testFiles.map((file) => {
    let src = '';
    try {
      src = fs.readFileSync(file, 'utf8');
    } catch (_) { /* 读不到就当作无引用 */ }
    const requireArgs = [];
    for (const m of src.matchAll(/require\s*\(([^)]*)\)/g)) requireArgs.push(m[1]);
    return {
      rel: path.relative(ROOT, file).replace(/\\/g, '/'),
      src,
      requireBlob: requireArgs.join(' '),
    };
  });

  // 为每个模块构建指纹。
  const fps = modules.map((rel) => {
    const name = path.basename(rel);
    const stem = name.slice(0, -3);
    let src = '';
    try {
      src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    } catch (_) { /* 模块读不到则只剩路径指纹 */ }
    return {
      rel,
      stem,
      basename: name,
      // src/xxx.js、renderer/xxx.js（去掉 _client_src/app 前缀）
      shortPath: rel.replace(/^_client_src\/app\//, ''),
      symbols: moduleSymbols(src),
      snippets: moduleSnippets(src),
    };
  });

  // snippet 只保留「仅属于一个模块」的独有片段，降低跨模块误判。
  const snippetOwner = new Map();
  for (const fp of fps) {
    for (const s of fp.snippets) {
      if (snippetOwner.has(s)) snippetOwner.set(s, null); // 多个模块共有 → 丢弃
      else snippetOwner.set(s, fp.rel);
    }
  }
  for (const fp of fps) {
    fp.snippets = fp.snippets.filter((s) => snippetOwner.get(s) === fp.rel).slice(0, 40);
  }

  const rows = fps.map((fp) => {
    const channels = new Set();
    const touching = [];
    const stemRe = new RegExp('(^|[/\\\\\'"])' + escapeRe(fp.stem) + '(\\.js)?($|[/\\\\\'"])', 'i');
    for (const t of tests) {
      const hit = [];
      if (stemRe.test(t.requireBlob)) hit.push('require');
      if (t.src.includes(fp.basename) || t.src.includes(fp.shortPath) || t.src.includes(fp.rel)) {
        hit.push('filePath');
      }
      if (fp.symbols.some((sym) => {
        const re = new RegExp('(^|[^\\w$])' + escapeRe(sym) + '([^\\w$]|$)');
        return re.test(t.src);
      })) hit.push('symbol');
      if (fp.snippets.some((s) => t.src.includes(s))) hit.push('snippet');
      if (hit.length) {
        hit.forEach((c) => channels.add(c));
        touching.push(t.rel);
      }
    }
    return {
      file: fp.rel,
      reached: touching.length > 0,
      testCount: touching.length,
      channels: [...channels].sort(),
      tests: touching.slice(0, 10),
      testsTruncated: touching.length > 10,
      fingerprints: {
        symbols: fp.symbols.length,
        snippets: fp.snippets.length,
      },
    };
  });

  const reached = rows.filter((r) => r.reached);
  return {
    label: '静态触达/代理指标（非 V8 行/字节覆盖率）',
    explanation: '统计测试源码中对业务模块的引用痕迹（require / 文件路径串 / 导出符号 / 源码片段）。'
      + '命中只说明测试「提到/引用」了该模块，不证明模块内每一行都被执行，'
      + '也不等同语句或分支覆盖率；因 V8 字节覆盖对本工程文本抽取型测试无效，'
      + '本指标与 moduleLoad 一起作为更可参考的替代信号。',
    channels: ['require', 'filePath', 'symbol', 'snippet'],
    scannedTestFiles: tests.length,
    total: modules.length,
    reached: reached.length,
    pct: modules.length ? Number(((reached.length / modules.length) * 100).toFixed(1)) : 0,
    reachedFiles: reached.map((r) => r.file),
    unreachedFiles: rows.filter((r) => !r.reached).map((r) => r.file),
    modules: rows,
  };
}

function main() {
  clearDir(OUT);
  const summary = runTests();
  const rows = aggregate();
  const loads = moduleLoadAudit();
  const reach = staticReachAudit();
  const totalSize = rows.reduce((s, r) => s + r.size, 0);
  const totalCovered = rows.reduce((s, r) => s + r.covered, 0);
  const report = {
    generatedAt: new Date().toISOString(),
    tests: summary,
    // V8 字节覆盖：对文本抽取型测试无效，overallPct=0 不是「没覆盖」的证据。
    overallPct: totalSize ? Number(((totalCovered / totalSize) * 100).toFixed(1)) : 0,
    coverageNote: 'V8 字节覆盖（overallPct / files）对本工程无效：多数测试用「读源码文本 + new Function」'
      + '执行抽取函数，V8 看不到业务模块（URL 为空/匿名），故 overallPct 常为 0、files 为空。'
      + '该 0 值不代表代码未被测试，请勿据此判定覆盖率。',
    recommendedMetrics: ['staticReach', 'moduleLoad'],
    moduleLoad: loads,
    staticReach: reach,
    files: rows,
  };
  fs.writeFileSync(path.join(OUT, 'coverage.json'), JSON.stringify(report, null, 2));

  console.log('='.repeat(76));
  console.log('JS 覆盖率基线（V8 字节覆盖 + 静态触达代理指标）');
  console.log('='.repeat(76));
  for (const t of summary) {
    console.log(`  ${t.code === 0 ? 'OK  ' : 'FAIL'} ${t.name.padEnd(32)} ${t.tail}`);
    if (t.code !== 0 && t.detail) {
      // 失败必须能看到真正原因，否则只剩一行 Node 版本号，无法判断是环境还是回归
      console.log('-'.repeat(76));
      console.log(`  ↓ ${t.name} 失败详情（exit=${t.code}${t.signal ? ', signal=' + t.signal : ''}）`);
      for (const ln of t.detail.split('\n')) console.log('    ' + ln);
      console.log('-'.repeat(76));
    }
  }
  console.log('-'.repeat(76));
  console.log('⚠ 口径提醒：overallPct=0 不是「没覆盖」，而是 V8 字节覆盖对文本抽取型');
  console.log('  测试（读源码 + new Function）无效；files 为空同理。请勿据此判定覆盖率。');
  console.log(`V8 字节覆盖率（仅供参考，勿误读）：${report.overallPct}%（${rows.length} 个源码文件）`);
  console.log(`模块加载覆盖率（真实 require）：${loads.pct}%（${loads.loaded}/${loads.total}）`);
  console.log(`静态触达率（代理指标，推荐参考）：${reach.pct}%（${reach.reached}/${reach.total} 个模块被测试触及，`
    + `扫描 ${reach.scannedTestFiles} 个测试文件）`);
  console.log('  信道：require=真实 require / filePath=文件路径串 / symbol=导出符号 / snippet=源码片段');
  console.log('  注意：静态触达只证明测试「引用」模块，不等同行/分支覆盖率。');
  console.log('未触达模块：' + (reach.unreachedFiles.length ? reach.unreachedFiles.join(', ') : '（无）'));
  console.log(`\n完整报告：${path.relative(ROOT, path.join(OUT, 'coverage.json'))}`);
  // 无覆盖率失败门槛；退出码仅反映抽样用例是否跑通。
  return summary.some((t) => t.code !== 0) ? 1 : 0;
}

process.exit(main());
