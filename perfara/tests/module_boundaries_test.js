'use strict';

/**
 * 协作性结构守卫：大入口拆分后，职责模块必须存在，兼容入口仍保持旧导出。
 * 只检查模块边界和纯函数结果，不启动 Electron、adb 或外部服务。
 */
const fs = require('fs');
const path = require('path');
const childProcess = require('child_process');

const ROOT = path.resolve(__dirname, '..', '..');
const APP = path.join(ROOT, '_client_src', 'app');
const PY = process.env.PERFARA_PYTHON || process.env.PYTHON || 'python';

let pass = 0;
let fail = 0;
function check(name, condition, extra) {
  if (condition) {
    pass++;
    console.log('  PASS ' + name);
  } else {
    fail++;
    console.log('  FAIL ' + name + (extra === undefined ? '' : ' → ' + JSON.stringify(extra)));
  }
}

function requireFromApp(rel) {
  return require(path.join(APP, rel));
}

console.log('\n[A] 客户端职责模块');
[
  'src/adb-server.js',
  'src/adb-transport.js',
  'src/adb-frame-metrics.js',
  'src/adb-thermal-metrics.js',
  'src/adb-gpu-metrics.js',
  'src/main-update.js',
  'src/main-session-utils.js',
  'src/platform-registry.js',
  'renderer/weaknet-model.js',
  'renderer/weaknet-dom.js',
].forEach((rel) => check(`${rel} 已建立`, fs.existsSync(path.join(APP, rel))));

let adb = null;
try { adb = requireFromApp('src/adb.js'); } catch (err) { check('adb 兼容入口可加载', false, err.message); }
if (adb) {
  ['getDevices', 'getFps', 'getThermalInfo', 'killServerIfOwned', 'cancelAllInflight'].forEach((name) => {
    check(`adb 仍导出 ${name}`, typeof adb[name] === 'function');
  });
  check('adb 仍保留 __algo', adb.__algo && typeof adb.__algo.parseFramestats === 'function');
}

let frame = null;
let thermal = null;
let gpu = null;
try { frame = requireFromApp('src/adb-frame-metrics.js'); } catch (err) { check('帧指标模块可加载', false, err.message); }
try { thermal = requireFromApp('src/adb-thermal-metrics.js'); } catch (err) { check('温度模块可加载', false, err.message); }
try { gpu = requireFromApp('src/adb-gpu-metrics.js'); } catch (err) { check('GPU 模块可加载', false, err.message); }
if (frame && adb) check('帧算法与入口结果一致', frame.vsyncMsFromRefreshRate(60) === adb.__algo.vsyncMsFromRefreshRate(60));
if (thermal && adb) check('温度算法与入口结果一致', thermal.normalizeBatteryVoltageMv('3800000') === adb.__algo.normalizeBatteryVoltageMv('3800000'));
if (gpu && adb) check('GPU 算法与入口结果一致', gpu.gpuBusyDeltaPct(100, 120) === adb.__algo.gpuBusyDeltaPct(100, 120));

console.log('\n[B] 主进程与弱网职责模块');
const update = (() => { try { return requireFromApp('src/main-update.js'); } catch (_) { return null; } })();
const session = (() => { try { return requireFromApp('src/main-session-utils.js'); } catch (_) { return null; } })();
const weaknet = (() => { try { return requireFromApp('renderer/weaknet-model.js'); } catch (_) { return null; } })();
check('版本更新模块导出工厂', !!update && typeof update.createUpdateRuntime === 'function');
check('会话工具导出参数校验', !!session && typeof session.invalidAdbArgs === 'function');
check('弱网模型导出纯函数', !!weaknet && typeof weaknet.capName === 'function');
if (weaknet) check('弱网模型按 Unicode 码点截断', weaknet.capName('一二三四五六七八九十十一') === '一二三四五六七八九十');

console.log('\n[C] 后端职责模块');
const parserFiles = [
  'parser_rules.py',
  'parser_validation.py',
  'parser_series.py',
];
parserFiles.forEach((name) => check(`backend/${name} 已建立`, fs.existsSync(path.join(ROOT, 'perfara', 'backend', name))));
const pyCode = [
  'from perfara.backend import parsers, parser_rules, parser_validation, parser_series',
  'assert parsers.METRIC_SERIES_MAP is parser_rules.METRIC_SERIES_MAP',
  'assert callable(parser_validation.validate_schema_and_get_category)',
  'assert callable(parser_series.normalize_metric_config)',
  'assert callable(parsers.parse_uploaded_json)',
].join('; ');
try {
  childProcess.execFileSync(PY, ['-c', pyCode], { cwd: ROOT, stdio: 'pipe', encoding: 'utf8' });
  check('backend parsers 兼容导入与新边界通过', true);
} catch (err) {
  check('backend parsers 兼容导入与新边界通过', false, String(err.stderr || err.message).slice(-500));
}

// ── [D] 真实接入：模块存在 ≠ 被使用 ───────────────────────────────────────────
// 上一轮拆分曾出现「模块建好、导出齐全、边界测试全绿，但生产代码从未调用」的形式拆分，
// 以及「入口保留被 facade 覆盖的死定义」。仅检查文件/导出存在发现不了这两类问题，
// 这里直接核对生产代码是否真的引用了模块、入口是否还留着重复实现。
console.log('\n[D] 职责模块真实接入');

const mainSrc = fs.readFileSync(path.join(APP, 'main.js'), 'utf8');
const adbSrc = fs.readFileSync(path.join(APP, 'src', 'adb.js'), 'utf8');
const weaknetPageSrc = fs.readFileSync(path.join(APP, 'renderer', 'weaknet-page.js'), 'utf8');
const htmlSrc = ['index', 'iphone', 'iphone_gpu', 'pc']
  .map((n) => fs.readFileSync(path.join(APP, 'renderer', n + '.html'), 'utf8')).join('\n');

// 1) require / <script> 引用必须出现在生产代码里（排除模块自身与测试）
[
  ['src/adb.js', adbSrc, 'adb-server'],
  ['src/adb.js', adbSrc, 'adb-transport'],
  ['src/adb.js', adbSrc, 'adb-frame-metrics'],
  ['src/adb.js', adbSrc, 'adb-thermal-metrics'],
  ['src/adb.js', adbSrc, 'adb-gpu-metrics'],
  ['main.js', mainSrc, 'main-session-utils'],
  ['main.js', mainSrc, 'main-update'],
].forEach(([owner, src, mod]) => {
  check(`${owner} 真实 require ${mod}`, new RegExp("require\\(['\"]\\.{1,2}/[^'\"]*" + mod + "['\"]\\)").test(src));
});

// 2) 工厂必须被实例化（只 require 不调用 = 死代码）
check('main.js 真实调用 createUpdateRuntime', /createUpdateRuntime\(\{/.test(mainSrc));
check('main.js 真实调用 main-session-utils 导出', /snapshotArr\(|invalidAdbArgs\(|extractMetricOrder\(|buildPcReportDataJsPayload\(/.test(mainSrc));
check('main.js 真实调用 platform-registry', /createPlatformRegistry\(/.test(mainSrc)
  && /platformRegistry\.(begin|attach|push|release|clear|setTags|disposeAll)\(/.test(mainSrc));

// 3) 弱网两个模块必须被页面加载且被页面使用
check('页面加载 weaknet-model.js', /<script src="weaknet-model\.js"><\/script>/.test(htmlSrc));
check('页面加载 weaknet-dom.js', /<script src="weaknet-dom\.js"><\/script>/.test(htmlSrc));
check('weaknet-page.js 使用 WeaknetModel', /window\.WeaknetModel/.test(weaknetPageSrc));
check('weaknet-page.js 使用 WeaknetDom', /window\.WeaknetDom/.test(weaknetPageSrc));

// 4) 入口不得残留重复实现：拆出去的函数体不能既在模块里又在入口里
const migratedFromAdb = ['parseFramestats', 'calcJankFramestats', 'analyseHistogram',
  'parseThermalService', 'parseBatteryDump', 'buildGpuProbeScript'];
const dupInAdb = migratedFromAdb.filter((fn) => new RegExp('function\\s+' + fn + '\\s*\\(').test(adbSrc));
check('adb.js 不残留已迁出的算法实现', dupInAdb.length === 0, dupInAdb);

const migratedFromMain = ['snapshotArr', 'invalidAdbArgs', 'extractMetricOrder',
  'buildPcReportDataJsPayload', 'readCurrentAppVersion', 'broadcastAppUpdate', 'runAppUpdateCheck'];
const dupInMain = migratedFromMain.filter((fn) => new RegExp('function\\s+' + fn + '\\s*\\(').test(mainSrc));
check('main.js 不残留已迁出的实现', dupInMain.length === 0, dupInMain);

// 5) 后端 parsers.py 不得残留被 facade 覆盖的死定义
// （for 是复合语句，必须用换行拼接，不能用分号）
const deadDefCheck = [
  'import re, pathlib, sys',
  'src = pathlib.Path("perfara/backend/parsers.py").read_text(encoding="utf-8")',
  'defs, facade = {}, {}',
  'for i, l in enumerate(src.splitlines(), 1):',
  '    m = re.match(r"^def\\s+(\\w+)\\s*\\(", l)',
  '    if m: defs.setdefault(m.group(1), []).append(i)',
  '    m2 = re.match(r"^(\\w+)\\s*=\\s*_parser_", l)',
  '    if m2: facade[m2.group(1)] = i',
  'dead = [n for n, ls in defs.items() if n in facade and any(x < facade[n] for x in ls)]',
  'assert not dead, "parsers.py 残留死定义: %s" % dead',
].join('\n');
try {
  childProcess.execFileSync(PY, ['-c', deadDefCheck], { cwd: ROOT, stdio: 'pipe', encoding: 'utf8' });
  check('parsers.py 无被 facade 覆盖的死定义', true);
} catch (err) {
  check('parsers.py 无被 facade 覆盖的死定义', false, String(err.stderr || err.message).slice(-400));
}

console.log(`\nRESULT: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
