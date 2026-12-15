/**
 * 设备原始样本回放测试（无设备）。
 *
 * 设计见 perfara/tests/fixtures/devices/README.md：把真机 adb shell 的原始 stdout
 * 喂回采集端的纯解析函数（adb.js 的 __algo），在无设备环境回归「解析 / 指标算法 /
 * 降级链路」。补的是真机批次在离线/CI 无设备时无法覆盖的那一层。
 *
 * - 遍历 fixtures/devices 下所有含 meta.json 的子目录；无样本则 SKIP（exit 0）。
 * - meta.source=real-device → 数值范围断言；=seed → 只做「不崩、结构完整」烟雾断言。
 * - meta.samples 缺哪个通道就跳过哪项，不把「没录」误判成「解析失败」。
 *
 * 不连设备、不写盘、不依赖 electron。
 */
'use strict';
const path = require('path');
const fs = require('fs');

const ROOT = path.resolve(__dirname, '..', '..', '..');
const ADB = require(path.join(ROOT, '_client_src', 'app', 'src', 'adb.js'));
const A = ADB.__algo;
const DEVICES_DIR = path.join(ROOT, 'perfara', 'tests', 'fixtures', 'devices');

let passed = 0, failed = 0, skipped = 0;
const FAILED = [];
function check(name, cond, detail) {
  console.log((cond ? '  PASS ' : '  FAIL ') + name + (cond ? '' : '  -> ' + JSON.stringify(detail)));
  cond ? passed++ : (failed++, FAILED.push(name));
}
function skip(name, why) {
  console.log(`  SKIP ${name}  -> ${why}`);
  skipped++;
}
function readSample(meta, dir, channel) {
  const spec = meta.samples && meta.samples[channel];
  if (!spec) return null;
  const files = Array.isArray(spec) ? spec : [spec];
  const parts = [];
  for (const f of files) {
    const p = path.join(dir, f);
    if (!fs.existsSync(p)) return null;
    parts.push(fs.readFileSync(p, 'utf8'));
  }
  return parts.join('\n');
}

// ── 每个通道的回放 + 断言 ───────────────────────────────────────────────────
// real：期望真实数值落在合理区间；seed：只要求结构不崩。
function replayChannel(channel, raw, source, device) {
  const real = source === 'real-device';
  switch (channel) {
    case 'fps': {
      // timestats：analyseHistogram 吃 dumpsys 文本，返回逐层帧统计（可能为 null=不支持）
      let r = null, threw = null;
      try { r = A.analyseHistogram(raw); } catch (e) { threw = e.message; }
      check('fps: 解析不抛异常', threw === null, threw);
      if (real && r) {
        const vals = Array.isArray(r) ? r : [r];
        check('fps: 样本含可解析的帧数据', vals.some(v => v && (v.frames > 0 || v.presentedFrames > 0)),
          vals.slice(0, 2));
      } else if (!real) {
        check('fps: seed 解析返回结构或 null', r === null || typeof r === 'object', r);
      }
      break;
    }
    case 'cpu': {
      let stat = null, threw = null;
      try { stat = A.parsePidStat(raw); } catch (e) { threw = e.message; }
      check('cpu: parsePidStat 不抛异常', threw === null, threw);
      if (real) {
        check('cpu: 样本含 /proc/stat 与 pid 段',
          /cpu\s/.test(raw) && /---PID---|---STAT---/.test(raw), raw.slice(0, 80));
      }
      break;
    }
    case 'meminfo': {
      let r = null, threw = null;
      try { r = A.parseMemInfoSections(raw); } catch (e) { threw = e.message; }
      check('meminfo: parseMemInfoSections 不抛异常', threw === null, threw);
      if (r !== null) check('meminfo: 返回对象', typeof r === 'object', r);
      break;
    }
    case 'thermal': {
      let r = null, threw = null;
      try { r = ADB.parseThermalService(raw); } catch (e) { threw = e.message; }
      check('thermal: parseThermalService 不抛异常', threw === null, threw);
      if (real && r) check('thermal: 读数或来源有效',
        (r.main > 0) || !!r.source || r.cpuTemp != null, r);
      break;
    }
    case 'battery': {
      let r = null, threw = null;
      try { r = A.parseBatteryDump(raw); } catch (e) { threw = e.message; }
      check('battery: parseBatteryDump 不抛异常', threw === null, threw);
      if (r !== null) check('battery: 返回对象且 level 在 0-100 或 null',
        typeof r === 'object' && (r.level == null || (r.level >= 0 && r.level <= 100)), r);
      break;
    }
    case 'display': {
      let r = null, threw = null;
      try { r = A.parsePeakRefreshRate(raw); } catch (e) { threw = e.message; }
      check('display: parsePeakRefreshRate 不抛异常', threw === null, threw);
      if (real) check('display: 刷新率合理（30-360）',
        r == null || (r >= 30 && r <= 360), r);
      break;
    }
    case 'net': {
      let r = null, threw = null;
      try { r = A.isMeteredIface ? A.isMeteredIface('wlan0') : null; } catch (e) { threw = e.message; }
      check('net: 接口判定不抛异常', threw === null, threw);
      if (real) check('net: 样本含 /proc/net/dev 接口行', /wlan0|eth0|rmnet/.test(raw), raw.slice(0, 80));
      break;
    }
    case 'framestats': {
      let r = null, threw = null;
      try { r = A.parseFramestatsFlags(raw); } catch (e) { threw = e.message; }
      check('framestats: parseFramestatsFlags 不抛异常', threw === null, threw);
      if (r !== null) check('framestats: total 非负整数',
        Number.isInteger(r.total) && r.total >= 0, r);
      break;
    }
    case 'exitInfo': {
      let r = null, threw = null;
      try { r = A.parseExitInfo(raw); } catch (e) { threw = e.message; }
      check('exitInfo: parseExitInfo 不抛异常', threw === null, threw);
      if (r !== null) check('exitInfo: supported 为布尔且计数非负',
        typeof r.supported === 'boolean' && (r.total == null || r.total >= 0), r);
      break;
    }
    default:
      skip(`通道 ${channel}: 无回放规则`, '本版回放器未覆盖，按缺通道跳过');
  }
}

function main() {
  console.log('=== 设备原始样本回放（无设备）===');
  if (!fs.existsSync(DEVICES_DIR)) {
    console.log('  SKIP 无 fixtures/devices 目录');
    summary();
    return;
  }
  const dirs = fs.readdirSync(DEVICES_DIR, { withFileTypes: true })
    .filter(d => d.isDirectory() && fs.existsSync(path.join(DEVICES_DIR, d.name, 'meta.json')))
    .map(d => path.join(DEVICES_DIR, d.name));
  if (dirs.length === 0) {
    console.log('  SKIP 无含 meta.json 的样本目录（录制脚本见 tools/record_device_samples.py）');
    summary();
    return;
  }
  console.log(`  发现 ${dirs.length} 份样本`);
  for (const dir of dirs) {
    let meta;
    try { meta = JSON.parse(fs.readFileSync(path.join(dir, 'meta.json'), 'utf8')); }
    catch (e) { check(`${path.basename(dir)}: meta.json 合法`, false, e.message); continue; }
    check(`${path.basename(dir)}: meta.schema=1`, meta.schema === 1, meta.schema);
    check(`${path.basename(dir)}: source 合法`,
      meta.source === 'seed' || meta.source === 'real-device', meta.source);
    // 脱敏守卫：meta 与所有样本里不得出现真实设备标识
    const metaText = JSON.stringify(meta);
    check(`${path.basename(dir)}: meta 无真实包名`,
      !/com\.(?!example)/.test(metaText.replace(/<DEVICE_SERIAL>/g, '')), meta.device);
    for (const channel of Object.keys(meta.samples || {})) {
      const raw = readSample(meta, dir, channel);
      if (raw == null) { skip(`${path.basename(dir)}/${channel}`, '文件缺失，按缺通道跳过'); continue; }
      // 脱敏文本守卫：禁止真实包名 / 已知串号形态残留。
      // 注意 dumpsys 含大量纳秒时间戳（15~16 位数字，如 Stats since: ...ns、framestats
      // 的单调时钟列），是解析器必需数据，不能笼统按「长数字串」判未脱敏。
      const leakedPkg = /(?:^|[^a-z])com\.(?!example\b)[a-z][a-z0-9_.]*\.[a-z]{2,}/i.test(raw);
      check(`${path.basename(dir)}/${channel}: 无真实包名残留`, !leakedPkg,
        (raw.match(/com\.(?!example\b)[a-z][a-z0-9_.]*\.[a-z]{2,}/i) || [])[0]);
      replayChannel(channel, raw, meta.source, meta.device);
    }
  }
  summary();
}

function summary() {
  console.log(`\nRESULT ${passed} passed / ${failed} failed / ${skipped} skipped`);
  if (failed) { console.log('FAILED: ' + FAILED.join(' | ')); process.exitCode = 1; }
}

main();
