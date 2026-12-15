'use strict';

// 空 catch 约定（S-05）：本文件的 `catch (_) {}` 只出现在两类地方——
//   ① 对 adb 子进程 / socket 的 best-effort 清理（kill、destroy、释放 inflight）；
//   ② 「本机路径探测」这种『这个位置没有就试下一个』的试探（existsSync / realpathSync）。
// 成败由调用方的返回值或随后的回读判定，不在这里抛；真要报给用户的错误不走空 catch。

const { execFile } = require('child_process');
const path = require('path');
const fs   = require('fs');
const net  = require('net');

// Prefer bundled adb; fall back to system adb
function resolveAdb() {
  if (process.platform === 'win32') {
    const candidates = [
      path.join(__dirname, '../adb/win/adb.exe'),                      // dev
      path.join(process.resourcesPath || '', 'adb/win/adb.exe'),       // packaged
    ];
    for (const p of candidates) {
      try { if (fs.existsSync(p)) return p; } catch (_) {}
    }
    return 'adb.exe';
  }
  const localUnix = path.join(__dirname, '../adb/adb');
  try { if (fs.existsSync(localUnix)) return localUnix; } catch (_) {}
  return 'adb';
}

const ADB_BIN = resolveAdb();

/**
 * 单指标 adb 调用超时。
 * 必须显著小于采样间隔（1 s），否则设备一卡就会出现 tick 叠加：
 * 旧值 10 s 意味着最多叠 10 个 tick × 9 个 adb 进程 = 90 个进程，越卡越卡。
 * 配合 collector.js 的重入门闩，两处一起才能根除雪崩。
 */
const SHELL_TIMEOUT_MS = 4000;
/**
 * dumpsys 类大命令超时。这类命令输出几 KB~几十 KB，慢机型要 2~3 s，
 * 用 4 s 容易误判超时、直接丢样本（表现为 FPS 曲线断点），故单独放宽。
 */
const DUMPSYS_TIMEOUT_MS = 10000;
/** FPS 上限：需覆盖 144 / 165 / 240Hz 高刷机；旧值 120 会把高刷帧率削平，误报掉帧 */
const FPS_CAP = 240;

// Track inflight adb child processes so we can cancel stale tasks
const _inflight = new Set();

/**
 * adb 客户端认 `ANDROID_ADB_SERVER_PORT`（多设备/多工具共存时常用）。
 * 探测必须跟它走同一个端口，否则要么探测不到自己拉起的 server，要么去杀别人的。
 */
function resolveServerPort() {
  const raw = parseInt(process.env.ANDROID_ADB_SERVER_PORT || '', 10);
  return Number.isInteger(raw) && raw > 0 && raw < 65536 ? raw : 5037;
}
const ADB_SERVER_PORT = resolveServerPort();

// 职责模块：server 归属判定 + 传输层。adb.js 保留产品侧 facade 与静态守卫锚点。
const { createServerRuntime } = require('./adb-server');
const { createTransport } = require('./adb-transport');
const _server = createServerRuntime({ execFile, net, adbBin: ADB_BIN, port: ADB_SERVER_PORT });
const _transport = createTransport({
  adbBin: ADB_BIN, server: _server, execFile, net,
  inflight: _inflight, shellTimeout: SHELL_TIMEOUT_MS, serverPort: ADB_SERVER_PORT,
});


// 纯算法职责模块：单一实现源，adb.js 仅保留产品侧 facade 与运行时状态。
const _frame = require('./adb-frame-metrics');
const _thermal = require('./adb-thermal-metrics');
const _gpu = require('./adb-gpu-metrics');
const {
  parseHistogram, histDelta, detectVsync, analyseHistogram, parseFramestats,
  calcJankFramestats, vsyncMsFromRefreshRate, selectFramestatsWindow,
  FRAMESTATS_MAX_GAP_FACTOR, nearestRank, histNearestRank, frameStatsFromBuckets,
  pickFrameStats, EMPTY_FRAME_STATS, REFRESH_RATES,
  MOVIE_FRAME_X1_MS, MOVIE_FRAME_X2_MS, MOVIE_FRAME_X3_MS,
  JANK_TS_FIELDS, JANK_TS_META, jankAttrDelta,
} = _frame;
const {
  normalizeBatteryVoltageMv, normalizeCurrentMa, parseBatteryDump,
  THERMAL_NAME_ALIAS, THERMAL_TYPE_CATEGORY, classifyThermalRow,
  buildThermalSysfsScript, parseThermalSysfsDump, normalizeThermalSysfsTemp,
  parseThermalService, _r1,
} = _thermal;
const {
  GPU_NODE_PROBES, gpuPatternToRegex, gpuPathToTag, buildGpuProbeScript,
  splitProbeOutput, pctFromText, parseGpuBusyCounters, gpuBusyDeltaPct,
  interpretGpuProbe,
} = _gpu;

// GPU busy 累计计数的上一拍快照（运行时状态，按设备缓存；非纯算法，故留在 facade）。
const _gpuBusyState = new Map();
// root 探测结果缓存（会话级，清了每轮都要多探一次 su）。
const _rootState = new Map();

const ensureServerOwnership = _server.ensureServerOwnership;
const __setServerRunner = _server.setServerRunner;

/** 子进程 adb 入口：先确认 server 归属再 spawn（顺序不能反，见 ensureServerOwnership） */
function adb(args, timeout = 10000) {
  return ensureServerOwnership().then(() => _transport.adb(args, timeout));
}

/** shell facade：直连优先，失败回退子进程（回退在 transport 内完成） */
function adbShell(deviceId, cmd, timeout = SHELL_TIMEOUT_MS) {
  return _transport.adbShell(deviceId, cmd, timeout);
}

/** 设备侧 shell 的单引号安全包裹。 */
function shellArg(value) { return "'" + String(value == null ? '' : value).replace(/'/g, "'\\''") + "'"; }

/** 截取设备当前画面（PNG 原始字节）。必须用 exec-out（避免 Windows 换行破坏 PNG）。 */
function captureScreen(deviceId, timeout = 8000) {
  return ensureServerOwnership().then(() => _transport.captureScreen(deviceId, timeout));
}

/** 直连层健康度（诊断用）：成功 / 回退 spawn 的次数 */
function getDirectStats() { return _transport.getDirectStats(); }

function cancelAllInflight() { return _transport.cancelAllInflight(); }

/** 退出清理：只收本进程拉起的 adb server（见 ensureServerOwnership）。 */
function killServerIfOwned(timeout = 3000) {
  return ensureServerOwnership().then(() => _server.killServerIfOwned(timeout));
}

// ─── Devices ─────────────────────────────────────────────────────────────────

async function getDevices() {
  const out = await adb(['devices', '-l']);
  const devices = [];
  for (const line of out.split('\n').slice(1)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('*')) continue;
    const parts = trimmed.split(/\s+/);
    if (parts.length >= 2 && parts[1] === 'device') {
      const id    = parts[0];
      const isWifi = id.includes(':');   // IP:PORT → wireless
      const model = ((trimmed.match(/model:(\S+)/) || [])[1] || id)
                      + (isWifi ? '-wifi' : '');
      devices.push({ id, model, wifi: isWifi });
    }
  }
  return devices;
}

/** 供 UI 展示：品牌 / 名称 / 系统（仅返回能读到的字段） */
async function getDeviceInfo(deviceId) {
  if (!deviceId) return null;
  const getProp = async (p) => {
    try {
      const v = (await adbShell(deviceId, `getprop ${p}`, 6000)).trim().replace(/\r/g, '');
      return v || null;
    } catch (_) {
      return null;
    }
  };
  const brand = await getProp('ro.product.brand');
  const manufacturer = await getProp('ro.product.manufacturer');
  const model = await getProp('ro.product.model');
  const marketName = await getProp('ro.product.marketname');
  const release = await getProp('ro.build.version.release');

  const info = {};
  const b = brand || manufacturer;
  if (b) info.brand = b;

  let name = marketName;
  if (!name && (b || model)) name = [b, model].filter(Boolean).join(' ').trim();
  if (name) info.name = name;

  if (release) info.system = `Android ${release}`;

  return Object.keys(info).length ? info : null;
}

/**
 * 反向转发：手机上的 127.0.0.1:phonePort 落到本机 pcPort（省略则为同号端口）。
 * 手机接管弱网靠它 —— 手机系统代理指向 127.0.0.1:port 时，流量经 USB 进到
 * 本机的 WeakNet 代理；全程只用 adb，手机不需要装任何东西。
 */
async function reverseTcp(deviceId, phonePort, pcPort) {
  const remote = pcPort || phonePort;
  await adb(['-s', deviceId, 'reverse', `tcp:${phonePort}`, `tcp:${remote}`], 6000);
}

/** 撤掉 reverseTcp；映射不存在时 adb 会报错，交给调用方忽略 */
async function removeReverse(deviceId, port) {
  await adb(['-s', deviceId, 'reverse', '--remove', `tcp:${port}`], 6000);
}

/** 当前设备上的反向映射列表（`adb reverse --list` 的原文行） */
async function listReverses(deviceId) {
  const out = await adb(['-s', deviceId, 'reverse', '--list'], 6000);
  return String(out || '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
}

/** 把本机文件推到手机上（弱网守护脚本用；脚本里必须保留 LF，不能走 shell 重定向） */
async function pushFile(deviceId, localPath, remotePath, timeout = 15000) {
  await adb(['-s', deviceId, 'push', localPath, remotePath], timeout);
}

async function connectWifi(ipPort) {
  try {
    const out = await adb(['connect', ipPort.trim()], 10000);
    const msg = out.trim();
    return { ok: msg.includes('connected'), msg };
  } catch (e) {
    return { ok: false, msg: e.message };
  }
}

// Auto-detect device WiFi IP and connect wirelessly
async function autoConnectWifi(deviceId) {
  // Only works for USB-connected devices (no ':' in ID)
  if (!deviceId || deviceId.includes(':')) {
    return { ok: false, msg: '请先选择一个 USB 连接的设备' };
  }
  try {
    // Get WiFi IP via ip route or ip addr
    let ip = '';
    try {
      const out = await adb(['-s', deviceId, 'shell', 'ip route 2>/dev/null'], 8000);
      // e.g. "192.168.1.0/24 dev wlan0  proto kernel  scope link  src 192.168.1.100"
      const m = out.match(/src\s+([\d.]+)/);
      if (m) ip = m[1];
    } catch (_) {}

    if (!ip) {
      try {
        const out = await adb(['-s', deviceId, 'shell', 'ip addr show wlan0 2>/dev/null'], 8000);
        const m = out.match(/inet\s+([\d.]+)/);
        if (m) ip = m[1];
      } catch (_) {}
    }

    if (!ip) return { ok: false, msg: '无法获取设备 WiFi IP，请确认设备已连接 WiFi' };

    // Switch device to TCPIP mode on port 5555
    await adb(['-s', deviceId, 'tcpip', '5555'], 8000).catch(() => {});

    // Small delay for device to restart adbd in tcp mode
    await new Promise(r => setTimeout(r, 1500));

    // Connect
    const ipPort = `${ip}:5555`;
    const out = await adb(['connect', ipPort], 10000);
    const msg = out.trim();
    return { ok: msg.includes('connected'), msg, ipPort };
  } catch (e) {
    return { ok: false, msg: e.message };
  }
}

async function disconnectWifi(ipPort) {
  try {
    await adb(['disconnect', ipPort.trim()], 5000);
    return { ok: true };
  } catch (e) {
    return { ok: false };
  }
}

/**
 * 第三方应用列表。带 versionCode 是为了给「应用名缓存」做失效键：
 * 应用一升级，缓存的桌面名就可能过期，必须重解。
 * Android 7 以下没有 --show-versioncode，退回纯包名（versionCode=null）。
 */
async function getThirdPartyPackages(deviceId) {
  let pkgOut = '';
  try {
    pkgOut = await adbShell(deviceId, 'pm list packages -3 --show-versioncode', 15000);
  } catch (_) {}
  if (!/versionCode:/.test(pkgOut)) {
    pkgOut = await adbShell(deviceId, 'pm list packages -3', 15000);
  }
  const rows = [];
  for (const line of pkgOut.split('\n')) {
    const s = line.replace(/\r/g, '').trim();
    const m = /^package:(\S+?)(?:\s+versionCode:(\d+))?$/.exec(s);
    if (!m) continue;
    rows.push({ pkg: m[1], label: m[1], versionCode: m[2] ? parseInt(m[2], 10) : null });
  }
  rows.sort((a, b) => (a.pkg < b.pkg ? -1 : a.pkg > b.pkg ? 1 : 0));
  return rows;
}

/** 设备界面语言（取 resources.arsc 里对应语言的 string），拿不到返回 null */
async function getDeviceLocale(deviceId) {
  try {
    const out = await adbShell(
      deviceId,
      'getprop persist.sys.locale; getprop persist.sys.language; getprop persist.sys.country',
      4000,
    );
    const [localeRaw = '', langRaw = '', countryRaw = ''] = out
      .split('\n').map(s => s.trim().toLowerCase());
    const m = /^([a-z]{2,3})(?:[-_]([a-z0-9]{2,4}))?$/.exec(localeRaw);
    if (m) return { lang: m[1], country: m[2] || '' };
    if (/^[a-z]{2,3}$/.test(langRaw)) return { lang: langRaw, country: countryRaw };
    return null;
  } catch (_) {
    return null;
  }
}

/** 包的 base.apk 路径；未安装/取不到返回 null */
async function getApkPath(deviceId, packageName) {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const out = await adbShell(deviceId, `pm path ${shellArg(packageName)}`, 8000);
      const paths = out.split('\n')
        .map(l => l.replace(/^package:/, '').trim().replace(/\r/g, ''))
        .filter(Boolean);
      if (paths.length > 0) return paths.find(p => /base\.apk$/i.test(p)) || paths[0];
    } catch (_) {}
    // 一次失败可能只是 adb 通道抖动（实测偶发 device not found），等一下再问
    await new Promise(r => setTimeout(r, 400));
  }
  return null;
}

/**
 * 从设备 APK 里直接读一个条目的原始字节（exec-out + 设备端 unzip）。
 * 不把整个 APK 拉回 PC：一个 resources.arsc 就有 1.8~6.4 MB，整包只会更大。
 */
function readApkEntry(deviceId, apkPath, entry, timeout = 25000, maxBytes = 32 * 1024 * 1024) {
  return ensureServerOwnership().then(() => new Promise((resolve, reject) => {
    const child = execFile(
      ADB_BIN,
      ['-s', deviceId, 'exec-out', `unzip -p ${shellArg(apkPath)} ${shellArg(entry)}`],
      { timeout, encoding: 'buffer', maxBuffer: maxBytes },
      (err, stdout) => {
        const buf = Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout || '');
        if (err) {
          // 撑满缓冲说明是被截断的，宁可当失败下次再取，也别拿半个资源表当「没有名字」
          if (buf.length >= maxBytes) return reject(new Error('entry 超过缓冲上限，已截断'));
          if (buf.length > 0) return resolve(buf); // 部分 ROM 的 unzip 退出码非 0 但数据完整
          return reject(err);
        }
        resolve(buf);
      },
    );
    try {
      _inflight.add(child);
      child.once('exit', () => _inflight.delete(child));
      child.once('error', () => _inflight.delete(child));
    } catch (_) {}
  }));
}

/**
 * 解析包的桌面显示名。
 * @returns {Promise<string|null|undefined>} 名字；'' = 确认没有名字（可缓存）；
 *          null/undefined = 这次没成功（adb 抖动等），不要缓存，下次重试
 */
async function resolveAppLabel(deviceId, packageName, locale) {
  const { readManifestLabel, readArscString } = require('./apk-label');
  try {
    const apk = await getApkPath(deviceId, packageName);
    if (!apk) return null;
    const manifest = await readApkEntry(deviceId, apk, 'AndroidManifest.xml', 15000);
    const m = readManifestLabel(manifest);
    if (!m) return '';
    if (m.text) return String(m.text).trim();
    if (!m.resId) return '';
    // 个别 APK 的资源表能到 47 MB（booking），缓冲给足，不然会静默截断
    const arsc = await readApkEntry(deviceId, apk, 'resources.arsc', 40000, 64 * 1024 * 1024);
    const label = readArscString(arsc, m.resId, locale);
    return label ? String(label).trim() : '';
  } catch (_) {
    return null;
  }
}

/**
 * 判断包是否安装在设备上。
 *
 * `pm path <pkg>` 无输出即未安装（真机实测 ~90ms），
 * 比逐条尝试启动命令再轮询 PID 快两个数量级。
 */
async function isPackageInstalled(deviceId, packageName) {
  if (!packageName) return false;
  try {
    const out = await adbShell(deviceId, `pm path ${shellArg(packageName)} 2>/dev/null`, 6000);
    return /package:/.test(out);
  } catch (_) {
    return false;
  }
}

async function getPid(deviceId, packageName) {
  try {
    const out = await adbShell(deviceId, `pidof -s ${shellArg(packageName)} 2>/dev/null`);
    const pid = parseInt(out.trim(), 10);
    if (!isNaN(pid) && pid > 0) return pid;
  } catch (_) {}
  try {
    const out = await adbShell(deviceId, `ps -A 2>/dev/null | grep ${shellArg(packageName)} | head -1`);
    for (const line of out.split('\n')) {
      const cols = line.trim().split(/\s+/);
      const pid = parseInt(cols[1], 10);
      if (!isNaN(pid) && pid > 0) return pid;
    }
  } catch (_) {}
  return null;
}

/**
 * 若目标包无进程则尝试通过 adb 拉起；已在运行则直接返回。
 * @returns {{ ok: boolean, launched: boolean, pid: number|null, error?: string }}
 */
/**
 * 解析包的 Launcher 组件（形如 `pkg/cls`），解析不到返回 null。
 *
 * 为什么必须解析组件：部分定制 ROM / Android 13（真机）上
 * `am start -a MAIN -c LAUNCHER -p <pkg>` 会直接返回
 *   `Error: Activity not started, unable to resolve Intent { ... pkg=... }`
 * 但同一个包 `cmd package resolve-activity` 能正常解析出组件，
 * 用 `am start -n <pkg/cls>` 也一定能起来。Unity 游戏（SurfaceView/BLAST）
 * 普遍是这个表现 —— 不解析组件就等于「所有游戏都无法从界面启动」。
 */
async function resolveLauncherComponent(deviceId, packageName) {
  const pkg = shellArg(packageName);
  // 1) Android 8+：cmd package resolve-activity（输出最后一行就是 pkg/cls）
  try {
    const out = await adbShell(deviceId,
      `cmd package resolve-activity --brief -c android.intent.category.LAUNCHER ${pkg} 2>/dev/null`, 6000);
    const hit = out.split('\n').map((s) => s.trim()).filter(Boolean)
      .find((s) => s.startsWith(packageName + '/'));
    if (hit) return hit;
  } catch (_) {}
  // 2) 老机型兜底：dumpsys package 里 LAUNCHER 分类附近的 activity 名
  try {
    const out = await adbShell(deviceId, `dumpsys package ${pkg} 2>/dev/null`, DUMPSYS_TIMEOUT_MS);
    const lines = out.split('\n');
    for (let i = 0; i < lines.length; i++) {
      if (!/android\.intent\.category\.LAUNCHER/.test(lines[i])) continue;
      for (let j = i; j >= Math.max(0, i - 15); j--) {
        const m = lines[j].match(/^\s*([\w.]+)\/([\w.$]+)\s/);
        if (m && m[1] === packageName) return `${m[1]}/${m[2]}`;
      }
    }
  } catch (_) {}
  return null;
}

/**
 * 判断包是否在前台（resumed activity）。
 * 性能采集的取帧通道都依赖**可见渲染层**：应用进程活着但在后台时，
 * timestats 匹配不到层、gfxinfo 也没有新帧，三条通道全废 → 采到的 fps 全是 null。
 * 真机实测：目标游戏在后台时 method=none，整段曲线没有 FPS。
 */
async function isAppForeground(deviceId, packageName) {
  try {
    const out = await adbShell(deviceId,
      'dumpsys activity activities 2>/dev/null | grep -m1 ResumedActivity', 6000);
    return out.includes(packageName);
  } catch (_) {
    return false;
  }
}

/**
 * 采集「启动时要不要自动选中前台应用」所需的三路原始输出。
 * 判定逻辑全在 src/foreground-app.js（纯函数），这里只负责取数：
 *   - dumpsys 两路互为兜底（部分 ROM 只在 window 里写 mCurrentFocus）
 *   - HOME resolver 给出设备自己的桌面包名，避免硬编码厂商 launcher 清单
 * 三路并行、各自吞异常；任何一路失败都只是少一个判据，绝不让启动卡住。
 */
async function getForegroundSnapshot(deviceId) {
  const quiet = (p) => p.catch(() => '');
  const [activityDump, windowDump, homeResolve] = await Promise.all([
    quiet(adbShell(deviceId,
      "dumpsys activity activities 2>/dev/null | grep -m2 -E 'ResumedActivity'", DUMPSYS_TIMEOUT_MS)),
    quiet(adbShell(deviceId,
      "dumpsys window 2>/dev/null | grep -m2 -E 'mCurrentFocus|mFocusedApp'", DUMPSYS_TIMEOUT_MS)),
    quiet(adbShell(deviceId,
      'cmd package resolve-activity --brief -a android.intent.action.MAIN'
      + ' -c android.intent.category.HOME 2>/dev/null', 6000)),
  ]);
  return { activityDump, windowDump, homeResolve };
}

async function ensureAppRunning(deviceId, packageName, logFn) {
  const log = typeof logFn === 'function' ? logFn : () => {};
  if (!deviceId || !packageName) {
    return { ok: false, launched: false, pid: null, error: 'deviceId 或 packageName 为空' };
  }

  // ── 前置检查：包是否装在设备上 ──────────────────────────────────────────
  // 必须在尝试启动之前做：包根本没装时，任何启动命令都不可能成功，
  // 逐条尝试 + 轮询 PID 会白白耗掉 20+ 秒才报错（真机实测 23.5s），
  // 用户看到的就是「点了开始没反应」。
  const installed = await isPackageInstalled(deviceId, packageName);
  if (!installed) {
    log(`[adb] 设备上未安装该应用: ${packageName}`);
    return {
      ok: false, launched: false, pid: null,
      error: `该应用未安装在设备上：${packageName}。请先在设备上安装后再开始采集。`,
    };
  }

  let pid = await getPid(deviceId, packageName).catch(() => null);
  /** 进程在本次调用之前就已经存在 —— 用于区分「真启动」与「复用已有进程」 */
  const hadProcess = !!pid;
  if (pid) {
    // 进程活着还不够：必须在**前台**才有可见图层可供取帧，否则整段 FPS 都是 null
    if (await isAppForeground(deviceId, packageName)) {
      log(`[adb] 应用已在前台运行，无需启动 (PID=${pid})`);
      return { ok: true, launched: false, pid, launch: null };
    }
    log(`[adb] 应用在后台运行 (PID=${pid})，切到前台以便取帧`);
  } else {
    log(`[adb] 未检测到进程，尝试启动应用: ${packageName}`);
  }
  const pkg = shellArg(packageName);

  // 启动方式按可靠性从高到低排：
  //   ① am start -n <组件>   —— 先解析出 Launcher 组件再精确启动，最可靠
  //   ② am start -p <包>     —— 老路径，部分定制 ROM 解析不到隐式 Intent
  //   ③ monkey -p <包>       —— 老设备兜底（Android 10 以下 am start 不支持 -p）
  const comp = await resolveLauncherComponent(deviceId, packageName);
  if (comp) log(`[adb] Launcher 组件: ${comp}`);
  const attempts = [];
  // 冷启动耗时只在「进程原本不存在」时才有意义：进程活着时 am start 只是把
  // 已有任务带到前台，TotalTime 只有几十毫秒，标成冷启动会严重低估。
  // -W 让 am 等到首屏绘制完成再返回，顺带输出 LaunchState / TotalTime，
  // 等于零成本拿到冷启动指标 —— 但它也会**一直等**首帧：设备忙 / 熄屏 / 首屏慢时
  // 会拖到 adb 超时（真机实测熄屏状态下 start() 被拖到 17.9s，第一个样本迟迟不出）。
  // 所以：① 只给带 -W 的这一轮短超时；② 一旦这轮结束，后面的兜底路径都不再带 -W。
  // 代价最多是丢掉「冷启动耗时」这一个指标，绝不能让整轮采集卡在启动阶段。
  const WAIT_TIMEOUT_MS = 4000;
  let useWait = !hadProcess;
  if (comp) attempts.push(['am start -n', (w) => `am start${w} -n ${shellArg(comp)} 2>&1`, true]);
  attempts.push(
    ['am start -p', (w) => `am start${w} -a android.intent.action.MAIN -c android.intent.category.LAUNCHER -p ${pkg} 2>&1`, true],
    ['monkey', () => `monkey -p ${pkg} -c android.intent.category.LAUNCHER 1 2>&1`, false],
  );

  /** 本次尝试是否明确报「解析不到入口」 */
  const isNoEntry = (s) => /unable to resolve|No activity found|Error type 3|not found|No activities found to run/i.test(s);
  let noEntryCount = 0;
  /** 最近一次 am start -W 解析出的启动计时（monkey 路径没有） */
  let launch = null;

  for (const [label, build, canWait] of attempts) {
    const w = (useWait && canWait) ? ' -W' : '';
    const cmd = build(w);
    let out = '';
    try {
      out = await adbShell(deviceId, cmd, w ? WAIT_TIMEOUT_MS : 10000);
    } catch (e) {
      // execFile 在退出码非 0 时 reject，错误信息里带着设备端输出
      out = String((e && e.message) || '');
    }
    if (launch == null) launch = parseAmStartTimings(out);
    // 带 -W 的这一轮结束就收起 -W：拿到了计时（正常）或没拿到（超时/被 kill）都不该再等一次
    if (w) {
      if (launch == null) {
        log(`[adb] ${label}: -W 未在 ${WAIT_TIMEOUT_MS}ms 内返回，放弃启动计时（不影响采集）`);
      }
      useWait = false;
    }
    const noEntry = isNoEntry(out);
    // 累计计数，**不要**在非 noEntry 时清零：
    // 之前写成 `else noEntry = 0`，导致「三种方式都报无入口」的判定永远不成立，
    // 无入口应用会白等满 3 轮轮询（真机实测 24s）才落到通用错误文案。
    if (noEntry) noEntryCount++;
    log(`[adb] ${label}: ${out.trim().split('\n').slice(0, 2).join(' / ').slice(0, 160)}`);

    // 明确报「无入口」时不再空转轮询 —— 该方式不可能成功，直接换下一种。
    // （此前这里无条件轮询 5s × 3 种方式 = 15~24 秒，是「点了没反应」的根因）
    if (noEntry) {
      log(`[adb] ${label}: 无可启动入口，跳过等待`);
      continue;
    }

    // 应用启动通常 1~3 秒；轮询 5 秒足够
    for (let i = 0; i < 20; i++) {
      await new Promise((r) => setTimeout(r, 250));
      pid = await getPid(deviceId, packageName).catch(() => null);
      if (pid) {
        // 进程本来就活着时，系统只是把已有任务带到前台
        // （输出 "Warning: Activity not started, its current task has been brought to the front"）。
        // 这**不是**新启动，没必要再等 5 秒稳定期 —— 之前误报 launched=true，
        // 会让采集白白晚 5 秒才开始，日志也误导成「应用已启动」。
        if (hadProcess) {
          log(`[adb] 应用已切换到前台 (PID=${pid})`);
          return { ok: true, launched: false, switched: true, pid, launch: null };
        }
        log(`[adb] 应用已启动 (PID=${pid})`
          + (launch && launch.totalTimeMs != null
            ? `，${launch.state || '启动'} 耗时 ${launch.totalTimeMs}ms` : ''));
        return { ok: true, launched: true, pid, launch: launch };
      }
    }
  }

  // 三种方式都没起来：只有「组件解析不到」且「每种方式都报无入口」才判定没有入口
  if (!comp && noEntryCount >= attempts.length) {
    return {
      ok: false,
      launched: false,
      pid: null,
      error: `该应用没有可启动入口（无 Launcher Activity），无法自动拉起：${packageName}。`
        + '请换选一个应用，或先在手机上打开它再点开始。',
    };
  }
  return {
    ok: false,
    launched: true,
    pid: null,
    error: '未能拉起该应用：请先在手机上手动打开它再点开始。'
      + '若需自动拉起，请在系统设置中允许该应用「自启动/后台弹出界面」，'
      + '并关闭省电限制（部分厂商 ROM 默认会拦截 adb 拉起）。',
  };
}

async function getUid(deviceId, packageName) {
  try {
    const out = await adbShell(deviceId, `dumpsys package ${shellArg(packageName)} 2>/dev/null | grep -m1 userId=`, DUMPSYS_TIMEOUT_MS);
    const m = out.match(/userId=(\d+)/);
    if (m) return parseInt(m[1], 10);
  } catch (_) {}
  return null;
}

// ─── CPU ─────────────────────────────────────────────────────────────────────

const _cpuState = new Map();

/**
 * 解析 /proc/<pid>/stat 的 utime + stime（累计 jiffies）。
 *
 * 不能按 split(/\s+/) 的固定下标 p[13]/p[14] 取：第 2 字段 comm 是用括号包住的
 * 进程名，内核允许它含空格甚至右括号（"Render Thread"、"foo) bar"）。按空格切
 * 会让后续字段整体右移，把 ppid / minflt 之类当成 CPU 时间，下一帧算出的增量
 * 被 clamp 成 100%，看起来像「应用吃满 CPU」——典型的错误采集。
 *
 * 正确做法：找最后一个 ')'，从它之后重新编号。')' 后第 1 个字段是 state
 * （/proc/<pid>/stat 的第 3 字段），于是 utime(第 14 字段) = rest[11]、
 * stime(第 15 字段) = rest[12]。
 * 抽成纯函数并导出，便于用「带空格 comm」的原始 stat 行离线锁定口径。
 */
function parsePidStat(raw) {
  const s = String(raw || '');
  const close = s.lastIndexOf(')');
  if (close < 0) return null;
  const rest = s.slice(close + 1).trim().split(/\s+/);
  if (rest.length < 13) return null;
  const utime = parseInt(rest[11], 10);
  const stime = parseInt(rest[12], 10);
  return (isFinite(utime) && isFinite(stime)) ? utime + stime : null;
}

/**
 * 由两次快照算 CPU 使用率（纯函数，便于离线锁定口径）。
 *   sysCpu  = 整机占用，0~100
 *   procCpu = 进程占用，**按单核百分比**（单核跑满 = 100，N 核可到 N×100）
 * 分母必须是「单核平均总时长」= 整机总增量 ÷ 在线核数；直接除以整机总增量
 * 得到的是「占整机百分比」，8 核机上会只剩 1/8，系统性低估。
 */
function calcCpuPct(prevPid, currPid, totalDelta, idleDelta, coreCount) {
  const n = Math.max(coreCount || 1, 1);
  let sysCpu = null, procCpu = null;
  if (!(totalDelta > 0)) return { sysCpu, procCpu };
  sysCpu = clamp(Math.round(((totalDelta - idleDelta) / totalDelta) * 100), 0, 100);
  const singleCoreTotal = totalDelta / n;
  if (prevPid != null && currPid != null && singleCoreTotal > 0) {
    procCpu = clamp(Math.round(((currPid - prevPid) / singleCoreTotal) * 100), 0, n * 100);
  }
  return { sysCpu, procCpu };
}

/**
 * 一次 shell 取「整机 + 进程 + 逐核」的完整 CPU 快照。
 *
 * 合并原因（重复采集）：旧实现 getCpuStats 与 getCpuCoreStats 各自 `cat /proc/stat`，
 * 同一 tick 读两次同一文件 —— 两次读数相隔几毫秒到上百毫秒，整机使用率与逐核均值
 * 对不上（同源不同刻），而且每 tick 多起一个 adb 进程（实测 60~120 ms）。
 * 合并后三个结果出自同一份 /proc/stat，口径与时刻都一致，还少一次往返。
 *
 * 进程 CPU 口径（必须对齐文档「utime+stime 差值 ÷ 间隔时长」）：
 *   /proc/stat 的 `cpu ` 行是**所有核**的 jiffies 之和。直接拿它当分母得到的是
 *   「占整机百分比」——8 核机上单核跑满只有 12.5%，与 PerfDog / 任务管理器的
 *   「占单核百分比」（单核跑满 = 100%，多线程可超 100%）差一个核数倍，属系统性低估。
 *   这里除以在线核数还原成单核口径，上限放宽到 N×100%。
 */
async function getCpuSnapshot(deviceId, pid, staleGapMs = STALE_GAP_MS) {
  const key = `${deviceId}_${pid || 'sys'}`;
  const coreKey = `${deviceId}_cores`;
  const now = Date.now();
  const cmd = 'cat /proc/stat 2>/dev/null; echo "---PIDSTAT---"; '
    + (pid ? `cat /proc/${pid}/stat 2>/dev/null; ` : '')
    + 'echo "---FREQ---"; '
    // 频率用一个 awk 进程读完所有核：旧写法是 for 循环里每个核起一次 cat，
    // 8 核就是 8 次 fork/exec（真机实测省 50~60ms/拍），而这只是采集器自己要的
    // 数据，没必要让被测应用跟着付调度开销。awk 取不到时退回原循环，保证兼容。
    // FIX-14：优先 cpuinfo_cur_freq（核心实际运行频率；DVFS 快速切换 / 被限频时
    // scaling 只是 governor 目标值），部分设备需 root / 内核支持 —— 取不到退回
    // scaling，并把来源写进 FSRC 行，解析成 freqSource 供 provenance 标注精度。
    + 'F=$(awk \'FNR==1{split(FILENAME,a,"/"); print a[6]" "$1}\' '
    + '/sys/devices/system/cpu/cpu[0-9]*/cpufreq/cpuinfo_cur_freq 2>/dev/null); '
    + 'FSRC=cpuinfo; '
    + 'if [ -z "$F" ]; then '
    + 'F=$(awk \'FNR==1{split(FILENAME,a,"/"); print a[6]" "$1}\' '
    + '/sys/devices/system/cpu/cpu[0-9]*/cpufreq/scaling_cur_freq 2>/dev/null); '
    + 'FSRC=scaling; fi; '
    + 'printf "%s\\n" "FSRC=$FSRC"; '
    + 'if [ -n "$F" ]; then printf "%s\\n" "$F"; else '
    + 'for f in /sys/devices/system/cpu/cpu[0-9]*/cpufreq/scaling_cur_freq; do '
    + 'n=${f#/sys/devices/system/cpu/}; n=${n%%/*}; '
    + 'echo "$n $(cat "$f" 2>/dev/null || echo 0)"; done; fi';

  let out = '';
  try {
    out = await adbShell(deviceId, cmd, 6000);
  } catch (_) {
    return { sysCpu: null, procCpu: null, cores: { usage: [], freq: [] }, coreCount: 0,
      freqSource: null };
  }

  const PID_MARK = '---PIDSTAT---';
  const FREQ_MARK = '---FREQ---';
  const pIdx = out.indexOf(PID_MARK);
  const fIdx = out.indexOf(FREQ_MARK);
  const statPart = pIdx >= 0 ? out.slice(0, pIdx) : (fIdx >= 0 ? out.slice(0, fIdx) : out);
  const pidPart  = pIdx >= 0 ? out.slice(pIdx + PID_MARK.length, fIdx >= 0 ? fIdx : out.length) : '';
  const freqPart = fIdx >= 0 ? out.slice(fIdx + FREQ_MARK.length) : '';

  const parseSys = (raw) => {
    const nums = raw.trim().split(/\s+/).slice(1).map(Number);
    if (nums.length < 5 || nums.some((n) => !isFinite(n))) return null;
    return { idle: nums[3] + (nums[4] || 0), total: nums.reduce((a, b) => a + b, 0) };
  };

  // 整机汇总行（`cpu `，注意带空格）与逐核行（`cpuN`）来自同一份输出
  const sysLine = statPart.split('\n').find((l) => l.startsWith('cpu ')) || '';
  const coreLines = statPart.split('\n').filter((l) => /^cpu\d+/.test(l));
  const coreIds = coreLines.map((l) => l.trim().split(/\s+/)[0]);
  const coreData = coreLines.map((line) => {
    const nums = line.trim().split(/\s+/).slice(1).map(Number);
    return { idle: nums[3] + (nums[4] || 0), total: nums.reduce((a, b) => a + b, 0) };
  });
  const coreCount = coreIds.length;

  let pidRaw = '';
  if (pid && pidPart) {
    pidRaw = pidPart.split('\n').find((l) => {
      const p = l.trim().split(/\s+/);
      return p.length > 14 && parseInt(p[0], 10) === pid;
    }) || '';
  }

  // 频率按 cpuN 名称配对：glob 顺序是 cpu0,cpu1,cpu10,…,cpu2，按下标硬对齐会张冠李戴
  let freqSource = null;   // FIX-14：cpuinfo（实际频率）| scaling（governor 目标）| null
  const freqMap = new Map();
  for (const line of freqPart.split('\n')) {
    const ms = line.trim().match(/^FSRC=(\w+)$/);
    if (ms) { freqSource = ms[1]; continue; }
    const m = line.trim().match(/^(cpu\d+)\s+(-?\d+)/);
    if (!m) continue;
    const v = parseInt(m[2], 10);
    freqMap.set(m[1], isFinite(v) && v > 0 ? Math.round(v / 1000) : null);
  }
  const freq = coreIds.map((id) => (freqMap.has(id) ? freqMap.get(id) : null));

  // FIX-13：快照统一存单调时钟；与上一拍隔太久（设备休眠 / 看门狗恢复 /
  // 跳过重叠拍）时，jiffies 差值是「长窗口平均」—— 瞬时使用率写 null，
  // 下一拍基线自然重建（curr 每拍都会 set）。
  const mono = monoMs();
  const curr = { sys: sysLine ? parseSys(sysLine) : null,
                 pid: (pid && pidRaw) ? parsePidStat(pidRaw) : null, ts: now, mono };
  const prev = _cpuState.get(key);
  _cpuState.set(key, curr);
  const cpuStale = !!(prev && prev.mono != null && mono - prev.mono > staleGapMs);

  const currCores = { ids: coreIds, cores: coreData, ts: now, mono };
  const prevCores = _coreState.get(coreKey);
  _coreState.set(coreKey, currCores);
  // 逐核使用率同样受长间隔影响：stale 时全部 null（不要把 10 秒压进一个点）
  const usage = (coreCount && !cpuStale) ? pairCoreUsage(prevCores, currCores)
    : coreCount ? coreIds.map(() => null) : [];

  // 首帧没有基线、本次读失败、或间隔过长：使用率「未测量」，不是 0%
  let pct = { sysCpu: null, procCpu: null };
  if (!cpuStale && prev && prev.sys && curr.sys) {
    pct = calcCpuPct(prev.pid, curr.pid,
      curr.sys.total - prev.sys.total,
      curr.sys.idle - prev.sys.idle,
      coreCount);
  }
  return { sysCpu: pct.sysCpu, procCpu: pct.procCpu, cores: { usage, freq }, coreCount, freqSource };
}

/** 兼容包装：只取整机 / 进程两项。采集主循环请直接用 getCpuSnapshot 避免重复读。 */
async function getCpuStats(deviceId, pid) {
  const s = await getCpuSnapshot(deviceId, pid);
  return { sysCpu: s.sysCpu, procCpu: s.procCpu };
}

// ─── Memory ──────────────────────────────────────────────────────────────────

/**
 * 解析 dumpsys meminfo + /proc/meminfo（纯函数，便于离线锁定分项口径）。
 * 分项统一取 App Summary 区块（形如 "Native Heap:  1360"，带冒号、纯 Pss）；
 * 取不到才回退明细表（"Native Heap  1901"）。两者可差数 MB，混用会让同一张表
 * 出现两种口径（旧实现正是 nativeHeap 走明细表、其余走汇总表）。
 */
function parseMemInfoSections(out, mi) {
  const text = String(out || '');
  const mem  = String(mi || '');
  // 明细表 TOTAL 行（行首 + 第一个数字）优先。部分 ROM 只给 App Summary，
  // 而汇总行把三个值挤在一起：
  //   "TOTAL PSS: 142988   TOTAL RSS: 171234   TOTAL SWAP PSS: 271"
  // 必须只认 key 后紧跟的第一个数字；取行内最后一个会拿到 SWAP PSS（差数百倍），
  // 正是 WeakNet v1.1.16 修掉的同类缺陷。
  const totalMatch = text.match(/^\s*TOTAL\s+(\d+)/m)
    || text.match(/(?:^|\s)TOTAL\s+PSS:\s*(\d+)/);
  const summary = (label) => {
    const m = text.match(new RegExp(`^\\s*${label}:\\s+(\\d+)`, 'm'));
    return m ? Math.round(parseInt(m[1], 10) / 1024) : null;
  };
  const detail = (label) => {
    const m = text.match(new RegExp(`^\\s*${label}\\s{2,}(\\d+)`, 'm'));
    return m ? Math.round(parseInt(m[1], 10) / 1024) : null;
  };
  const nativeHeap = summary('Native Heap') ?? detail('Native Heap');
  // 老 ROM 的汇总行叫 Dalvik Heap，明细表同样叫 Dalvik Heap
  const javaHeap = summary('Java Heap') ?? summary('Dalvik Heap') ?? detail('Dalvik Heap');

  let memTotalMB = null, memAvailableMB = null;
  const mt = mem.match(/^MemTotal:\s+(\d+)/m);
  const ma = mem.match(/^MemAvailable:\s+(\d+)/m);
  if (mt) memTotalMB = Math.round(parseInt(mt[1], 10) / 1024);
  if (ma) memAvailableMB = Math.round(parseInt(ma[1], 10) / 1024);

  return {
    totalPss:     totalMatch ? Math.round(parseInt(totalMatch[1], 10) / 1024) : null,
    nativeHeap,
    javaHeap,
    dalvikHeap:   javaHeap,   // legacy alias
    code:         summary('Code') ?? detail('Code'),
    stack:        summary('Stack') ?? detail('Stack'),
    graphics:     summary('Graphics') ?? detail('Graphics'),
    privateOther: summary('Private Other'),
    system:       summary('System'),
    memTotalMB,
    memAvailableMB,
  };
}

/**
 * 解析 /proc/meminfo + /proc/<pid>/status（纯函数）。
 * RSS 是内核计数字段，读它不遍历被测进程的地址空间；这就是它能做到
 * 「几乎零干扰」的原因（对照：dumpsys meminfo 要逐个 VMA 统计 smaps）。
 */
function parseMemLite(mi, status) {
  const mem = String(mi || '');
  const st  = String(status || '');
  const kb = (re) => {
    const m = st.match(re);
    return m ? Math.round(parseInt(m[1], 10) / 1024) : null;
  };
  const mt = mem.match(/^MemTotal:\s+(\d+)/m);
  const ma = mem.match(/^MemAvailable:\s+(\d+)/m);
  // FIX-07：/proc/<pid>/status 同一份输出里现成可得的三项 —— 零额外 adb 开销
  // （该文件每拍已读）。读不到写 null，不补 0。
  const int = (re) => {
    const m = st.match(re);
    return m ? parseInt(m[1], 10) : null;
  };
  const ctx = st.match(/^voluntary_ctxt_switches:\s+(\d+)/m);
  // D-01（r4）：内核字段名是 nonvoluntary_ctxt_switches（fs/proc/array.c:401），
  // 旧正则写的 voluntary_ctxt_switches_nonvoluntary 在 /proc/<pid>/status 里
  // 永远不存在 → 非自愿上下文切换恒 null（真机佐证：同一份 status 里
  // ctxVoluntary 正常递增、ctxNonvoluntary 全程 null）。
  const ctxNV = st.match(/^nonvoluntary_ctxt_switches:\s+(\d+)/m);
  return {
    memTotalMB:     mt ? Math.round(parseInt(mt[1], 10) / 1024) : null,
    memAvailableMB: ma ? Math.round(parseInt(ma[1], 10) / 1024) : null,
    rss: kb(/^VmRSS:\s+(\d+)/m),
    hwm: kb(/^VmHWM:\s+(\d+)/m),
    // 线程数（Threads）：native 线程暴涨（泄漏 / 排查并发问题）的第一手证据
    threads:        int(/^Threads:\s+(\d+)/m),
    // swap 换出页（VmSwap，KB→MB）：内存压力下被换出的大小
    swapMB:         kb(/^VmSwap:\s+(\d+)/m),
    // 自愿 / 非自愿上下文切换累计：非自愿高 = CPU 争抢；累计值由上层取差算速率
    ctxVoluntary:   ctx ? parseInt(ctx[1], 10) : null,
    ctxNonvoluntary: ctxNV ? parseInt(ctxNV[1], 10) : null,
  };
}

/**
 * 轻量内存通道：只读整机内存水位与进程 RSS/HWM。
 *
 * 真机实测（游戏 30fps 场景，A/B 交替）：
 *   dumpsys meminfo 每拍 → 帧间隔 P95 +12.5ms / P99 +20.1ms
 *   本函数每拍         → P95 ±0 / P99 ±0（在噪声内）
 * 所以高频内存采样走这条路，PSS 家族降频到 5s 一次（见 collector._collectMem）。
 */
async function getMemInfoLite(deviceId, pid) {
  const cmd = 'cat /proc/meminfo 2>/dev/null; echo "---PROCSTATUS---"; '
    + (pid ? `cat /proc/${pid}/status 2>/dev/null` : 'true');
  try {
    const raw = await adbShell(deviceId, cmd, DUMPSYS_TIMEOUT_MS);
    const MARK = '---PROCSTATUS---';
    const idx = raw.indexOf(MARK);
    const mi = idx >= 0 ? raw.slice(0, idx) : raw;
    const st = idx >= 0 ? raw.slice(idx + MARK.length) : '';
    return parseMemLite(mi, st);
  } catch (_) {
    return { memTotalMB: null, memAvailableMB: null, rss: null, hwm: null,
      threads: null, swapMB: null, ctxVoluntary: null, ctxNonvoluntary: null };
  }
}

/**
 * P2a：mem 重通道超时预算的解析（纯函数，离线可测）。
 * 非法/缺省值回落到 dumpsys 默认值，保证预检与其它调用方行为不变。
 */
function resolveMemInfoTimeout(timeoutMs) {
  return (typeof timeoutMs === 'number' && isFinite(timeoutMs) && timeoutMs > 0)
    ? timeoutMs : DUMPSYS_TIMEOUT_MS;
}

async function getMemInfo(deviceId, packageName, pid, timeoutMs) {
  // 一次 shell 取三段：dumpsys meminfo（进程 PSS 家族） + /proc/meminfo（整机）
  // + /proc/<pid>/status（RSS，和轻量通道同源，保证两个通道的 rss 口径一致）。
  // 旧实现分多次 adb，几个值来自不同时刻；合并后只解析同一份输出。
  const cmd = `dumpsys meminfo ${shellArg(packageName)} 2>/dev/null; `
    + 'echo "---PROCMEM---"; cat /proc/meminfo 2>/dev/null; '
    + 'echo "---PROCSTATUS---"; '
    + (pid ? `cat /proc/${pid}/status 2>/dev/null` : 'true');
  // timeoutMs 可选：采集端对「重通道」传熔断预算（P2a），超时由 adb 层 kill 子进程
  // 并 reject → 下方 catch 返回全 null → collector 走「沿用缓存 PSS + 标 lite」回退。
  // 默认仍用 DUMPSYS_TIMEOUT_MS，保持其它调用方（预检/工具）行为不变。
  const budget = resolveMemInfoTimeout(timeoutMs);
  try {
    const raw = await adbShell(deviceId, cmd, budget);
    const M1 = '---PROCMEM---';
    const M2 = '---PROCSTATUS---';
    const i1 = raw.indexOf(M1);
    const i2 = raw.indexOf(M2);
    const out = i1 >= 0 ? raw.slice(0, i1) : raw;
    const mi  = i1 >= 0 ? raw.slice(i1 + M1.length, i2 >= 0 ? i2 : undefined) : '';
    const st  = i2 >= 0 ? raw.slice(i2 + M2.length) : '';
    const base = parseMemInfoSections(out, mi);
    const lite = parseMemLite(mi, st);
    base.rss = lite.rss;
    base.hwm = lite.hwm;
    // D-02（r4）：这条命令里 cat /proc/<pid>/status 明明在跑，threads/swap/ctx
    // 四个字段已经解析到手 —— 旧实现只往外带 rss/hwm，collector 再显式置空，
    // 造成「每 5 拍有 1 拍四项为 null」的规律性断点（依据不成立的主动丢弃）。
    base.threads = lite.threads;
    base.swapMB = lite.swapMB;
    base.ctxVoluntary = lite.ctxVoluntary;
    base.ctxNonvoluntary = lite.ctxNonvoluntary;
    return base;
  } catch (_) {
    return { totalPss: null, nativeHeap: null, javaHeap: null, dalvikHeap: null, code: null, stack: null,
             graphics: null, privateOther: null, system: null, memTotalMB: null, memAvailableMB: null,
             rss: null, hwm: null,
             threads: null, swapMB: null, ctxVoluntary: null, ctxNonvoluntary: null };
  }
}

// ─── 采集前健康检查（preflight） ──────────────────────────────────────────────
//
// 要解决的事：设备卡住时，旧链路会把「卡」一路传导到 PC 界面 —— 点开始之后
// ensureAppRunning 逐条尝试启动命令 + 轮询 PID，最坏要等 20 多秒才有反应，
// 用户看到的就是「点了没反应」；即便最后启动了，采到的也可能是一段整段 0/null
// 的废数据。这一层在**动应用之前**用 3 个有界检查把设备状态探清楚，任一项
// 不健康都立刻给出可操作的失败原因，而不是让用户干等：
//
//   responsive —— adb 通道是否还通（设备离线 / 锁屏认证 / USB 抖动 / adb server 卡死）
//   memory     —— 整机可用内存（见底时目标进程会被 LMK 杀，数据没有意义）
//   gpu        —— GPU 负载（已满载说明有别的应用占着 GPU，测到的是别人的负载）
//   screen     —— 屏幕是否点亮（灭屏时没有可见渲染层，三条取帧通道全废；
//                真机实测熄屏时 ResumedActivity 仍是目标应用，不查这一项
//                就会「采集中」跑满全程、曲线一片空白）
//
// 设计约束：
//   * 三项并行执行、各自有硬超时，总耗时有界（最坏 ~3s）；
//   * 读不到一律降级成「未知」，**不**因此判失败 —— 机型/权限差异太大，
//     误判失败比漏判更糟（会把本来能测的用户挡在门外）；
//   * 只读不写，不改变设备任何状态。

const PREFLIGHT_RESPONSE_TIMEOUT_MS = 2500;
const PREFLIGHT_MEM_TIMEOUT_MS     = 3000;
const PREFLIGHT_GPU_TIMEOUT_MS     = 3000;
const PREFLIGHT_SCREEN_TIMEOUT_MS  = 2500;
/** 唤醒后等渲染层恢复的时间 */
const SCREEN_WAKE_SETTLE_MS        = 600;
/** 可用内存低于此值判失败（MB）—— LMK 随时会杀目标进程，测了也白测 */
const MEM_CRITICAL_MB = 200;
/** 可用内存低于此值给警告（MB） */
const MEM_LOW_MB = 600;
/** GPU 负载高于此值给警告（%） */
const GPU_BUSY_PCT = 95;

/** 读整机内存；读不到返回 null（降级为未知，不判失败） */
async function probeDeviceMemory(deviceId, shell) {
  try {
    const out = await shell(deviceId, 'cat /proc/meminfo 2>/dev/null', PREFLIGHT_MEM_TIMEOUT_MS);
    const mt = out.match(/^MemTotal:\s+(\d+)/m);
    const ma = out.match(/^MemAvailable:\s+(\d+)/m);
    if (!mt || !ma) return null;
    const totalMB = Math.round(parseInt(mt[1], 10) / 1024);
    const availMB = Math.round(parseInt(ma[1], 10) / 1024);
    if (!(totalMB > 0) || !(availMB >= 0)) return null;
    return { totalMB, availMB, availPct: Math.round((availMB / totalMB) * 100) };
  } catch (_) {
    return null;
  }
}

/**
 * 读 GPU 负载（%）；节点不开放返回 null。
 * 不带 root 兜底（getGpuUsage 才有）：健康检查必须快，不能为一次 root 探测
 * 再多等几秒——那正是要消灭的「点了没反应」。
 */
async function probeGpuLoad(deviceId, shell) {
  try {
    const out = await shell(deviceId, buildGpuProbeScript(), PREFLIGHT_GPU_TIMEOUT_MS);
    const parts = splitProbeOutput(out);
    for (const [tag] of GPU_NODE_PROBES) {
      // gpubusy 是开机至今的累计平均，拿它判断「此刻是否被别人占满」没有意义
      if (tag === 'kgsl_busy') continue;
      const v = interpretGpuProbe(tag, parts[tag]);
      if (v != null) return v;
    }
  } catch (_) {}
  return null;
}

/**
 * 屏幕/锁屏状态探测。
 *
 * 真机实测的坑：熄屏时 `ResumedActivity` 仍然是目标应用，isAppForeground 返回
 * true、ensureAppRunning 认为「已在前台」直接放行；但屏幕熄灭就没有可见渲染层，
 * timestats/gfxinfo 都取不到帧 → 每个采样点都是 null。用户点开始后看到「采集中」，
 * 曲线却全程空白——这就是「点了没反应」最隐蔽的一种形态。
 *
 * @returns {Promise<{known:boolean, awake:boolean, locked:boolean|null, woke:boolean, wake:string}>}
 *   known=false 表示读不到（机型差异），调用方不得据此判失败
 */
async function probeScreenState(deviceId, shell) {
  const readWake = async () => {
    try {
      const out = await shell(deviceId, 'dumpsys power 2>/dev/null | grep -m1 mWakefulness', PREFLIGHT_SCREEN_TIMEOUT_MS);
      const m = String(out).match(/mWakefulness=(\w+)/);
      return m ? m[1] : '';
    } catch (_) {
      return '';
    }
  };

  let wake = await readWake();
  if (!wake) return { known: false, awake: true, locked: null, woke: false, wake: '' };

  let woke = false;
  if (wake !== 'Awake') {
    // 熄屏/休眠：用户刚在 PC 上点了「开始」，意图明确，直接替它点亮
    // （KEYCODE_WAKEUP）。点不亮再报错，别让用户对着一屏空数据猜原因。
    try { await shell(deviceId, 'input keyevent 224', PREFLIGHT_SCREEN_TIMEOUT_MS); } catch (_) {}
    await new Promise((r) => setTimeout(r, SCREEN_WAKE_SETTLE_MS));
    const after = await readWake();
    if (after) { woke = after === 'Awake'; wake = after; }
  }

  // 锁屏：亮着但被 keyguard 挡住，应用同样不可见
  let locked = null;
  try {
    const out = await shell(deviceId,
      'dumpsys window 2>/dev/null | grep -m1 -E "mShowingLockscreen|mDreamingLockscreen"',
      PREFLIGHT_SCREEN_TIMEOUT_MS);
    if (/mShowingLockscreen=true/.test(out)) locked = true;
    else if (/mShowingLockscreen=false/.test(out)) locked = false;
  } catch (_) {}

  return { known: true, awake: wake === 'Awake', locked, woke, wake };
}

/**
 * 采集前健康检查。
 * @param {string} deviceId
 * @param {Function} [shellFn] 依赖注入：底层 shell 执行器，默认 adbShell。
 *   离线测试用它喂假输出，验证阈值/降级/fail-fast 判定（不依赖真机）。
 * @returns {Promise<{level:'ok'|'warn'|'fail', ok:boolean, reason:string|null,
 *                    warnings:string[], notes:string[], summary:string, checks:Object}>}
 */
/**
 * 轻量通道探活：adb 能否在 timeout 内正常返回。
 *
 * 用途：getPid 在「应用被杀」和「adb 连接断了」两种情况下**都返回 null**，
 * 采集器据此直接报「应用进程已退出」会把 USB 掉线误诊成应用崩溃 ——
 * 用户会去重启应用，而不是检查线缆。这里用一次 echo 把两者区分开。
 *
 * @returns {Promise<boolean>} true=通道可用；false=不可用（或超时）
 */
async function probeChannel(deviceId, timeoutMs = 1500) {
  if (!deviceId) return false;
  try {
    const out = await adbShell(deviceId, 'echo __perfara_ok__', timeoutMs);
    return String(out).includes('__perfara_ok__');
  } catch (_) {
    return false;
  }
}

async function preflightCheck(deviceId, shellFn) {
  const shell = typeof shellFn === 'function' ? shellFn : adbShell;
  const result = {
    level: 'ok',
    ok: true,
    reason: null,
    warnings: [],
    notes: [],
    summary: '',
    checks: {},
  };
  if (!deviceId) {
    result.level = 'fail';
    result.ok = false;
    result.reason = '未选择设备，无法开始采集。';
    return result;
  }

  // ① 设备响应：最便宜也最关键的一项，单独跑，失败就不再往下探
  let responsive = false;
  let responseErr = '';
  try {
    const out = await shell(deviceId, 'echo __perfara_ok__', PREFLIGHT_RESPONSE_TIMEOUT_MS);
    responsive = String(out).includes('__perfara_ok__');
  } catch (e) {
    responsive = false;
    responseErr = String((e && e.message) || '').trim();
  }
  result.checks.responsive = responsive;
  if (!responsive) {
    result.level = 'fail';
    result.ok = false;
    result.reason = `设备无响应（${PREFLIGHT_RESPONSE_TIMEOUT_MS / 1000}s 内 adb 命令未返回）。`
      + '请检查：USB 线是否松动、屏幕是否已解锁并在弹窗中允许 USB 调试、'
      + '是否误触了「仅充电」以外的 USB 模式；无线连接请确认手机与电脑在同一网段。'
      // 带上设备端原文（如 "device not found" / "device offline"），排错时能少绕一圈
      + (responseErr ? `\n（adb 返回：${responseErr.split('\n')[0].slice(0, 120)}）` : '');
    return result;
  }

  // ②③④ 内存 / GPU / 屏幕 并行探（响应已确认，这里不会长时间挂起）
  const [mem, gpu, screen] = await Promise.all([
    probeDeviceMemory(deviceId, shell),
    probeGpuLoad(deviceId, shell),
    probeScreenState(deviceId, shell),
  ]);
  result.checks.memory = mem;
  result.checks.gpu = gpu;
  result.checks.screen = screen;

  // ④ 屏幕：熄灭且唤不醒 → 失败（帧数据依赖可见渲染层，此时采集必然全 null）
  if (screen.known && !screen.awake) {
    result.level = 'fail';
    result.ok = false;
    result.reason = `设备屏幕处于熄灭/休眠状态（mWakefulness=${screen.wake}），已尝试自动唤醒但未成功。`
      + '灭屏时没有可见渲染层，采不到任何帧数据。请手动点亮屏幕后重新开始。';
    return result;
  }
  if (screen.woke) {
    result.notes.push('检测到屏幕处于熄灭状态，已自动唤醒');
  }
  if (screen.locked === true) {
    result.warnings.push('设备处于锁屏状态，应用可能不可见，建议先解锁再采集');
  }

  // ② 内存
  if (mem) {
    if (mem.availMB < MEM_CRITICAL_MB) {
      result.level = 'fail';
      result.ok = false;
      result.reason = `设备可用内存仅剩 ${mem.availMB}MB（共 ${mem.totalMB}MB），`
        + '系统随时会杀掉目标进程，此时采到的数据不可用。'
        + '请先关闭后台应用或重启手机，再开始采集。';
      return result;
    }
    if (mem.availMB < MEM_LOW_MB) {
      result.warnings.push(`设备可用内存偏低（${mem.availMB}MB / 共 ${mem.totalMB}MB），建议先清理后台应用`);
    }
  } else {
    result.notes.push('未读到整机内存信息（/proc/meminfo 不可用），已跳过内存检查');
  }

  // ③ GPU
  if (gpu != null) {
    if (gpu >= GPU_BUSY_PCT) {
      result.warnings.push(`设备 GPU 负载 ${gpu}%，可能有其他应用正在占用 GPU，本次结果会偏高`);
    }
  } else {
    result.notes.push('该机型未开放 GPU 负载节点，报告页 GPU 利用率将显示为无数据');
  }

  const memTxt = mem ? `可用内存 ${(mem.availMB / 1024).toFixed(1)}G/${(mem.totalMB / 1024).toFixed(0)}G` : '内存不可读';
  const gpuTxt = gpu != null ? `GPU ${gpu}%` : 'GPU 负载不可读';
  const scrTxt = !screen.known ? '屏幕状态不可读' : (screen.awake ? '屏幕已点亮' : '屏幕熄灭');
  result.summary = `设备响应正常 · ${memTxt} · ${gpuTxt} · ${scrTxt}`;
  result.level = result.warnings.length ? 'warn' : 'ok';
  return result;
}

// ─── FPS + Jank + BigJank ─────────────────────────────────────────────────────
//
// Strategy (by priority):
//
//  Method 1 — SurfaceFlinger --timestats (BLAST/Unity, Android 11+)
//    ● Confirmed working on 某机型（中端 SoC）:
//        `adb shell dumpsys SurfaceFlinger --timestats -enable`
//        `adb shell dumpsys SurfaceFlinger --timestats -dump`
//    ● Fields used: totalFrames (delta→FPS), averageFPS, present2present histogram
//    ● Histogram enables accurate Jank / BigJank without per-frame data
//
//  Method 2 — gfxinfo framestats (View-based / non-Unity apps, Android 6+)
//    ● Per-frame timestamps: IntendedVsync, FrameCompleted
//    ● BigJank: frameTime > 2×avg(prev3) AND frameTime > 125ms (exact definition)
//
//  Method 3 — gfxinfo "Total frames" delta (broad fallback)
//
// BigJank definition:
//   Both conditions must hold:
//     1. DisplayFrameTime > 2 × avg(prev 3 frames)
//     2. DisplayFrameTime > 125 ms (= 1000/24 × 3 cinema frames)
//
// ─────────────────────────────────────────────────────────────────────────────

const _fpsState        = new Map();
const _timestatsEnabled = new Set();
// FIX-10：timestats「未匹配目标 layer」的失败记忆 —— 命不中的设备上每拍都先白跑
// 一条 dump（实测 16 条日志 / 15 拍全 miss），再降级 framestats。连续 miss 满
// TIMESTATS_MISS_SKIP_TICKS 拍后暂停 timestats 一个窗口（TIMESTATS_SKIP_TICKS 拍），
// 期间直接走 framestats；窗口结束后重试（应用可能换了渲染层）。
const _timestatsMiss = new Map();
const TIMESTATS_MISS_SKIP_TICKS = 10;
const TIMESTATS_SKIP_TICKS = 10;
/**
 * framestats 通道的上一帧快照（按 device_pkg 缓存）。
 * PROFILEDATA 是「最近 N 帧」的**滚动窗口**，同一帧会在连续多个采样点里反复出现。
 * 旧实现直接拿整个窗口算 frames/dur：每个点报的都是「过去 N 帧的平均值」，
 * 旧帧被反复计入卡顿、帧率无法反映这一秒（真机 48 帧 / 190.56s → fps 恒 0）。
 * 这里保存上次窗口末尾的 completed 时间戳与尾部帧，本帧只统计新产生的帧。
 */
const _fsState = new Map();

/** 两次采样间隔超过「采样周期 × 该系数」即认为窗口已过期（中途切通道 / tick 被跳过） */

// Main FPS entry point — returns { fps, jank, bigJank, jankRate, method }
// intervalMs 由采集器传入：framestats 要据此判断「上次快照是否已过期」。
/**
 * 从 gfxinfo 输出里取 "Total frames rendered" 做增量。
 * framestats 的输出是普通 gfxinfo 的超集，同一行就在里面 ——
 * 帧窗口不可用时直接复用它，不必再跑一遍 `dumpsys gfxinfo`（那是重复采集）。
 * 返回完整结果对象；无可用增量返回 null。
 */
function gfxTotalDelta(out, key, now, log) {
  const m = String(out || '').match(/^\s*Total frames rendered:\s*(\d+)/m);
  if (!m) return null;
  const total = parseInt(m[1], 10);
  const gKey = key + '_gfx';
  const gPrev = _fpsState.get(gKey);
  // now 由调用方传入单调时钟（见 getFps 的 mono）：墙钟回拨会让 dt 触底 0.5s，
  // 把「1 秒内的增量」当成 0.5 秒的增量，帧率凭空翻倍。
  _fpsState.set(gKey, { total, ts: now });
  if (!gPrev || total === gPrev.total) return null;
  const dtMs = now - gPrev.ts;
  if (!(dtMs > 0)) return null;   // 时钟异常：本帧增量不可信，写 null 不编数
  const dt = Math.max(dtMs / 1000, 0.5);
  // 计数器被重置 / 应用重启时 delta 可能为负，钳到 0 而不是报负帧率
  const fps = Math.min(Math.round(Math.max(0, total - gPrev.total) / dt), FPS_CAP);
  log(`[FPS] gfxinfo delta ✓ fps=${fps}`);
  // 这条通道只数得出帧，测不到卡顿分级：未测量写 null，不能报「零卡顿」
  return { fps, jank: null, bigJank: null, smallJank: null, tinyJank: null,
           jankRate: null, method: 'gfxinfo-delta' };
}

/**
 * timestats「Jank payload for this layer」字段 → FrameTimeline jankType 名称。
 *
 * 真机实测（Android 13 / 14）这个区块就在每个 layer 的 totalFrames 之后：
 *   Jank payload for this layer:
 *     totalTimelineFrames = 122
 *     jankyFrames = 0
 *     sfLongCpuJankyFrames = 0
 *     sfLongGpuJankyFrames = 0
 *     sfUnattributedJankyFrames = 0
 *     appUnattributedJankyFrames = 0
 *     sfSchedulingJankyFrames = 0
 *     sfPredictionErrorJankyFrames = 0
 *     appBufferStuffingJankyFrames = 0
 *
 * 这是 SurfaceFlinger 的 FrameTimeline 归因（与 Perfetto 里读出来的是同一份数据），
 * 关键的是：**它已经在我们每拍必跑的 `--timestats -dump` 输出里** ——
 * 拿它做归因不需要任何额外 adb 调用，也不像 gfxinfo framestats 那样会重置帧缓冲。
 * 全部字段都是累计计数，每拍必须取差（见 jankAttrDelta）。
 */

async function getFps(deviceId, packageName, logFn, intervalMs = 1000, actualIntervalMs = null) {
  // FIX-17：framestats 窗口过期判定用「上一拍实际周期」（门闩跳过重叠 / 设备
  // 休眠会让实际周期远大于配置值），配置 intervalMs 仅作首拍缺省。
  const effInterval = (Number(actualIntervalMs) > 0) ? Number(actualIntervalMs) : intervalMs;
  const log = logFn || (() => {});
  const key = `${deviceId}_${packageName}_fps`;
  // now 是墙钟，只用于 timestats 的 15s 失败节流（要的是真实日期时间）；
  // mono 是单调时钟，所有 dt 计算都用它 —— 墙钟回拨会把 dt 夹到下限、把 FPS 放大。
  const now = Date.now();
  const mono = monoMs();
  const prev = _fpsState.get(key);

  // ── Enable timestats once per device ──────────────────────────────────────
  // FIX-10：失败记忆窗口期内不再 enable / dump（省一条 adb/拍），走 framestats
  const miss = _timestatsMiss.get(deviceId) || { miss: 0, skipUntil: 0 };
  const timestatsSkipped = now < miss.skipUntil;
  if (!_timestatsEnabled.has(deviceId) && !timestatsSkipped) {
    try {
      await adbShell(deviceId, 'dumpsys SurfaceFlinger --timestats -enable -clear 2>/dev/null', DUMPSYS_TIMEOUT_MS);
      _timestatsEnabled.add(deviceId);
      log('[FPS] timestats 已启用');
    } catch (e) { log(`[FPS] timestats 启用失败: ${e.message}`); }
  }

  // ── Method 1: --timestats (BLAST/Unity layers) ────────────────────────────
  try {
    if (timestatsSkipped) {
      // 窗口期内静默跳过：这不是错误（是省一次白跑），不打日志刷屏
      throw { __skip: true };
    }
    const out = await adbShell(deviceId, 'dumpsys SurfaceFlinger --timestats -dump 2>/dev/null', DUMPSYS_TIMEOUT_MS);
    const lines = out.split('\n');

    let inLayer = false, layerTag = '';
    let totalFrames = -1, droppedFrames = 0, averageFPS = 0;
    let present2presentHist = null;
    // timestats 自带的 FrameTimeline 归因（累计值，见 JANK_TS_FIELDS）
    let jankRaw = null;
    let inJankPayload = false;
    // 最近读到的 displayRefreshRate：timestats 在每个 layer 块之前输出所属显示的刷新率，
    // 这是判定 vsync 的唯一可信来源（详见 detectVsync 注释）。
    let lastRefreshRate = 0, layerRefreshRate = 0;

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i].trim();

      if (line.startsWith('displayRefreshRate')) {
        const m = line.match(/([\d.]+)/);
        if (m) lastRefreshRate = +m[1];
        continue;
      }

      if (line.startsWith('layerName')) {
        // Commit previous layer result if it matched
        if (inLayer && totalFrames >= 0 && present2presentHist) break;
        inLayer = line.includes(packageName);
        layerTag = line;
        layerRefreshRate = inLayer ? lastRefreshRate : 0;
        totalFrames = -1; droppedFrames = 0; averageFPS = 0; present2presentHist = null;
        jankRaw = null; inJankPayload = false;
        continue;
      }
      if (!inLayer) continue;

      // ── FrameTimeline 归因区块（累计计数，见 JANK_TS_FIELDS）──────────────
      // 位置固定在 totalFrames 一组字段之后；只在本图层块内解析。
      if (line === 'Jank payload for this layer:') { inJankPayload = true; continue; }
      if (inJankPayload) {
        const jm = line.match(/^([A-Za-z][\w]*)\s*=\s*(\d+)$/);
        const mapped = jm ? (JANK_TS_FIELDS[jm[1]] || JANK_TS_META[jm[1]]) : null;
        if (mapped) {
          if (!jankRaw) jankRaw = {};
          jankRaw[mapped] = parseInt(jm[2], 10);
          continue;
        }
        // 该区块结束：后续字段（含另一个 "Jank payload" 的汇总块）不再当本图层归因
        inJankPayload = false;
      }

      const num = (field) => { const m = line.match(new RegExp(`${field}\\s*=\\s*([\\d.]+)`)); return m ? +m[1] : null; };

      if (line.startsWith('totalFrames'))        totalFrames  = num('totalFrames')  ?? totalFrames;
      if (line.startsWith('droppedFrames'))       droppedFrames = num('droppedFrames') ?? 0;
      if (line.startsWith('averageFPS'))          averageFPS   = num('averageFPS')   ?? 0;
      if (line.startsWith('present2present histogram')) {
        present2presentHist = parseHistogram(lines[i + 1] || '');
      }
    }

    if (inLayer && totalFrames >= 0) {
      const currState = { totalFrames, droppedFrames, hist: present2presentHist,
        jank: jankRaw, ts: now, mono, rr: layerRefreshRate };
      _fpsState.set(key, currState);

      if (prev && prev.totalFrames !== undefined) {
        // 优先用单调时间差；老状态没有 mono 时退回墙钟（仅热更新瞬间会走到）
        const dtMs = (prev.mono != null ? mono - prev.mono : now - prev.ts);
        // 间隔非正 = 时钟异常，本帧增量不可信：重新建立基线并报无数据
        if (!(dtMs > 0)) {
          log('[FPS] 采样间隔非正（时钟跳变），本拍 FPS 记无数据并重建基线');
          return { fps: null, jank: null, bigJank: null, smallJank: null,
                   tinyJank: null, jankRate: null, method: 'no-frames' };
        }
        const dt   = Math.max(dtMs / 1000, 0.1);
        const delta = Math.max(0, totalFrames - prev.totalFrames);

        // 本采样周期一帧都没产出（delta=0）：说明应用当前没有可见渲染 ——
        // 静止页面、被遮挡、已切到后台等。这**不是**「真的掉到 0 帧」，
        // 写成 fps=0 会把报告里的 FPS 均值、1%Low 全部拉低，是假数据。
        // 判为无数据（method='no-frames'），由采集端写 null、曲线断开。
        if (delta === 0) {
          log(`[FPS] timestats 本周期无新帧（应用无可见渲染/已静止）→ 记为无数据`);
          return {
            fps: 0, jank: 0, bigJank: 0, smallJank: 0, tinyJank: 0, jankRate: 0,
            method: 'no-frames',
          };
        }

        const fps   = Math.min(Math.round(delta / dt), FPS_CAP);

        let jank = 0, bigJank = 0, smallJank = 0, tinyJank = 0;
        let fstats = EMPTY_FRAME_STATS;

        if (present2presentHist && prev.hist) {
          const dHist  = histDelta(prev.hist, present2presentHist);
          const vsync  = detectVsync(present2presentHist, layerRefreshRate);
          const result = analyseHistogram(dHist, vsync);
          jank     = result.jank;
          bigJank  = result.bigJank;
          smallJank = result.smallJank;
          tinyJank  = result.tinyJank;
          fstats = pickFrameStats(result);
          log(`[FPS] timestats ✓ layer=${layerTag.split('=')[1]?.trim()} fps=${fps} avgFPS=${averageFPS.toFixed(1)} refreshRate=${layerRefreshRate || 'N/A'} vsync=${vsync}ms avgMs=${(result.avgMs ?? 0).toFixed(1)} jank=${jank} bigJank=${bigJank} smallJank=${smallJank} tinyJank=${tinyJank} δframes=${delta}`);
        } else {
          // Histogram not yet available — estimate from droppedFrames
          const dropped = Math.max(0, droppedFrames - (prev.droppedFrames || 0));
          jank = dropped;
          const framesPerBigJank = Math.ceil(125 / (1000 / Math.max(fps, 1)));
          bigJank = Math.floor(dropped / Math.max(framesPerBigJank, 1));
          // dropped 即丢帧档：与 TinyJank 同档估算；SmallJank 不外推（无 histogram 时不可靠）
          tinyJank = dropped;
          smallJank = 0;
          log(`[FPS] timestats (no hist) fps=${fps} dropped=${dropped} jank≈${jank} bigJank≈${bigJank} tinyJank≈${tinyJank}`);
        }

        // Jank 家族是「本采样周期的卡顿次数（帧）」，与卡片上的「帧」、报告页
        // Jank/10min 派生指标（累计次数 ÷ 时长）、iOS/PC 通道是同一口径。
        // 旧实现在这里额外除以 dt 归一化成「次/秒」：adb 一慢（实测 dt 可达数秒），
        // 同一次卡顿就被缩小 dt 倍，而 jank10 又把累计值按时长折算一次 —— 等于多除
        // 一次，数值随设备响应速度漂移，跨机型不可比。dt 只用于 fps。
        const jankRate = delta > 0 ? Math.round((jank / delta) * 100) : 0;
        // FIX-10：命中目标 layer → 清失败记忆（应用可能换回了可统计的渲染层）
        miss.miss = 0;
        miss.skipUntil = 0;
        _timestatsMiss.set(deviceId, miss);
        return {
          fps,
          jank, bigJank, smallJank, tinyJank,
          jankRate, method: 'timestats',
          // 本周期（差分后）的 FrameTimeline 归因；计数器重置 / 首次采样时为 null
          jankAttr: jankAttrDelta(prev.jank, jankRaw),
          ...fstats,
        };
      }

      log(`[FPS] timestats 首次采样 layer=${layerTag.split('=')[1]?.trim()} totalFrames=${totalFrames}`);
      return { fps: 0, jank: 0, bigJank: 0, smallJank: 0, tinyJank: 0, jankRate: 0, method: 'timestats-init' };
    }

    // FIX-10：未匹配目标 layer —— 记失败，连续满 10 拍后暂停 timestats 一个窗口
    miss.miss += 1;
    if (miss.miss >= TIMESTATS_MISS_SKIP_TICKS) {
      miss.skipUntil = Date.now() + TIMESTATS_SKIP_TICKS * (intervalMs || 1000);
      miss.miss = 0;
      log(`[FPS] timestats 连续 ${TIMESTATS_MISS_SKIP_TICKS} 拍未匹配层，暂停 ${TIMESTATS_SKIP_TICKS} 拍（期间走 framestats）`);
    }
    _timestatsMiss.set(deviceId, miss);
    log(`[FPS] timestats 未匹配层 "${packageName}"`);
  } catch (e) {
    // FIX-10：窗口期内的主动跳过（{__skip:true}）不是异常，静默走 framestats；
    // 真异常照常记日志。
    if (!(e && e.__skip)) log(`[FPS] timestats 异常: ${e.message}`);
  }

  // ── Method 2: gfxinfo framestats (View-based apps) ───────────────────────
  try {
    const out = await adbShell(deviceId, `dumpsys gfxinfo ${shellArg(packageName)} framestats 2>/dev/null`, DUMPSYS_TIMEOUT_MS);
    const parsed = parseFramestats(out);
    const frames = parsed.frames;
    const iCompleted = parsed.iCompleted;
    const sawHeader = parsed.sawHeader;

    if (frames.length >= 4) {
      frames.sort((a, b) => a.vsync - b.vsync);
      // 传单调时钟：窗口过期判定与 fps 的 dt 都基于同一基准，墙钟回拨不会误判 stale
      const win = selectFramestatsWindow(frames, _fsState.get(key), mono, effInterval);
      _fsState.set(key, win.state);
      if (win.usable) {
        // 只统计本周期新帧：fps = 新帧数 / 真实采样间隔，不再拿滚动窗口的
        // 「过去 N 帧平均」冒充这一秒的帧率，也不把旧帧的卡顿重复计入。
        const fps = Math.min(Math.round(win.frames.length / win.dt), FPS_CAP);
        // 上一周期尾部几帧只为 avg3 提供基准，calcJankFramestats 不会把它们计入。
        const seq = win.tail.concat(win.frames);
        const fsRes = calcJankFramestats(seq, win.frames[0].vsync);
        const { jank, bigJank, smallJank, tinyJank, evaluated } = fsRes;
        // 分母用「实际参与判定的帧数」，不是原始行数
        const jankRate = evaluated > 0 ? Math.round((jank / evaluated) * 100) : 0;
        log(`[FPS] gfxinfo framestats ✓ new=${win.frames.length} dt=${win.dt.toFixed(2)}s fps=${fps} jank=${jank} bigJank=${bigJank} smallJank=${smallJank} tinyJank=${tinyJank} cols=${iCompleted + 1}${sawHeader ? '(按表头)' : '(默认索引)'}`);
        return {
          fps, jank, bigJank, smallJank, tinyJank,
          jankRate, method: 'framestats',
          ...pickFrameStats(fsRes),
        };
      }
      // 首帧 / 窗口过期 / 本周期无新帧：framestats 的输出里已经带着
      // 「Total frames rendered」，直接用它做真实增量即可。再跑一次
      // `dumpsys gfxinfo` 只是把同一条命令重复执行一遍（framestats 是其超集）。
      log(`[FPS] gfxinfo framestats 本周期无可用新帧（${win.reason}，窗口 ${frames.length} 帧）→ 复用同一份输出的总帧数增量`);
      const d = gfxTotalDelta(out, key, mono, log);
      if (d) return d;
    } else {
      log(`[FPS] gfxinfo framestats 帧数不足 (${frames.length}) → 复用同一份输出的总帧数增量`);
      const d = gfxTotalDelta(out, key, mono, log);
      if (d) return d;
    }
  } catch (e) { log(`[FPS] gfxinfo 异常: ${e.message}`); }

  // ── Method 3: gfxinfo "Total frames" delta（framestats 本身抛异常时的兜底） ──
  try {
    const out = await adbShell(deviceId, `dumpsys gfxinfo ${shellArg(packageName)} 2>/dev/null`, DUMPSYS_TIMEOUT_MS);
    const d = gfxTotalDelta(out, key, mono, log);
    if (d) return d;
    log(`[FPS] gfxinfo 无可用帧增量（未取到 "Total frames rendered" 或无变化）`);
  } catch (e) { log(`[FPS] gfxinfo-delta 异常: ${e.message}`); }

  // 所有方案都失败：明确告知用户原因，避免「FPS=0 但不知道为什么」
  log(`[FPS] 未取到 ${packageName} 的帧数据：该应用当前无可见渲染层（未在前台 / 无 Surface / 非 View 渲染）。若正在测试游戏或前台应用请检查是否已切到前台`);
  return { fps: 0, jank: 0, bigJank: 0, smallJank: 0, tinyJank: 0, jankRate: 0, method: 'none' };
}

// ─── Network ─────────────────────────────────────────────────────────────────

/**
 * 该网络接口是否计入「应用流量」。
 *
 * 只统计真正承载被测应用流量的物理/蜂窝接口：
 *   wlan*    Wi-Fi
 *   rmnet*   高通 / 部分 MTK 蜂窝（rmnet_data0、rmnet0）
 *   ccmni*   MTK 蜂窝
 *   clat*    464xlat 的 IPv4→IPv6 转换接口（clat4）
 *   v4-*     同上，部分 ROM 命名 v4-wlan0
 *   eth* / rndis*   USB 共享
 * lo / ifb / dummy / sit0 / tunl0 / ip6tnl0 是回环与隧道，计入会重复或虚高，
 * 明确排除。漏掉 clat/v4- 会让 464xlat 机型的 IPv4 流量整段丢失（显示 0 KB/s）。
 */
const METERED_IFACE_RE = /^(?:wlan\d+|rmnet[\w]*|ccmni[\w-]*|clat\d*|v4-[\w.-]+|eth\d+|rndis\d+)$/;

function isMeteredIface(name) {
  return METERED_IFACE_RE.test(String(name || '').trim());
}

const _netState = new Map();
/** 口径探测缓存：记住上次走通的通道，避免每拍都去试一条不通的命令 */
const _netScopeCache = new Map();
/** 回退到整机口径后，隔多久再试一次应用口径（应用开始产生流量后才能命中） */
const NET_SCOPE_RETRY_MS = 15000;

/**
 * 解析 `/proc/net/xt_qtaguid/stats` 中指定 UID 的收发字节数。
 *
 * 列序：idx iface acct_tag_hex uid_tag_int cnt_set rx_bytes rx_packets tx_bytes tx_packets …
 * cnt_set 0=前台、1=后台，两者相加才是该 UID 的总量。
 *
 * 为什么需要它：`/proc/net/dev` 是**整机**流量，包含系统与其它应用；
 * 只有按 UID 统计才是「被测应用的流量」。xt_qtaguid 在 Android 9 起被逐步
 * 移除（改 eBPF），因此这是「能用就用、不能用就如实降级」的一层。
 *
 * @returns {{rx:number, tx:number}|null} 找不到该 UID 的任何记录时返回 null
 */
function parseQtaguidStats(text, uid) {
  const want = Number(uid);
  if (!Number.isFinite(want) || want <= 0) return null;
  let rx = 0, tx = 0, hit = false;
  for (const line of String(text || '').split(/\r?\n/)) {
    const c = line.trim().split(/\s+/);
    if (c.length < 8) continue;
    if (!/^\d+$/.test(c[0])) continue;                 // 跳过表头
    if (parseInt(c[3], 10) !== want) continue;         // uid_tag_int
    if (!isMeteredIface(c[1])) continue;               // 回环/隧道不计
    const r = parseInt(c[5], 10);                      // rx_bytes
    const t = parseInt(c[7], 10);                      // tx_bytes
    if (!Number.isFinite(r) || !Number.isFinite(t)) continue;
    rx += r; tx += t; hit = true;
  }
  return hit ? { rx, tx } : null;
}

/**
 * `dumpsys netstats` 按 UID 汇总（qtaguid 被新内核移除后的第二选择）。
 *
 * 真机实测（Android 13 / SDK 33）这个命令的输出有**两种**格式，必须都认：
 *
 *   ① 缩写计数行（Android 11+ 常见）—— uid 头与计数行是**分开的两行**：
 *        ident=[{type=1, ...}] uid=10421 set=FOREGROUND tag=0x0
 *          NetworkStatsHistory: bucketDuration=7200
 *            st=1794556800 rb=13889 rp=48 tb=50648 tp=120 op=0
 *      字段名是缩写 rb/tb（不是 rxBytes/txBytes）。
 *
 *   ② 长字段计数行（旧格式）—— 同一行内含 uid= / set= / rxBytes= / txBytes=。
 *
 * set 口径（**这里最容易算错**）：set 之间是**互斥的流量分段**，不是包含关系。
 *   DEFAULT = 非前台流量，FOREGROUND = 前台流量，ALL = 两者之和。
 *   只取 DEFAULT 会漏掉前台流量 —— 实测某前台应用 DEFAULT 仅 18 KB、
 *   FOREGROUND 却有 22 MB，相差三个数量级。因此：有 ALL 就只用 ALL，
 *   否则 DEFAULT + FOREGROUND + BACKGROUND 三段相加。
 * tag 是同一 set 内的再分类（tag=0x0 = 未打标流量），同 set 内各 tag 相加才是该 set 总量。
 *
 * ⚠️ 新格式口径：bucket 是固定窗口（真机实测 7200s）内的累计，不是全局累计。
 * 若把全部 bucket 相加当「历史累计」，桶边界处全量会跳增一个「过去 2h 平均」，
 * 相邻两拍的差值瞬间放大 7200 倍 —— 速率假尖峰。因此新格式只取**当前进行中的
 * bucket**（st 最大的行）当作「自桶开始的累计」：同一桶内两拍差值即真实速率；
 * 跨桶时新桶累计变小，由调用方的回绕判空逻辑置 null 重建基线（2h 丢 1 拍，可接受）。
 * 解析不到就返回 null 交给下一级降级，**绝不拿整机数字凑数**。
 */
function parseNetstatsUid(text, uid) {
  const want = Number(uid);
  if (!Number.isFinite(want) || want <= 0) return null;
  const lines = String(text || '').split(/\r?\n/);

  // set → {rx, tx}
  const bySet = Object.create(null);
  let curUid = null;
  let curSet = null;
  let curBest = null; // 当前 ident 段里 st 最大的 bucket = 当前进行中的窗口
  let hit = false;

  const acc = (set, r, t) => {
    if (!set) return;
    if (!bySet[set]) bySet[set] = { rx: 0, tx: 0 };
    bySet[set].rx += r;
    bySet[set].tx += t;
    hit = true;
  };
  const flush = () => {
    if (curSet && curUid === want && curBest) acc(curSet, curBest.rx, curBest.tx);
    curBest = null;
  };

  for (const line of lines) {
    const mu = /\buid=(-?\d+)\b/.exec(line);
    const mset = /\bset=([A-Z_]+)\b/.exec(line);

    // ② 旧格式：同一行内带长字段名（Android 9~11 常见）
    if (mu && mset && line.indexOf('rxBytes=') >= 0 && line.indexOf('txBytes=') >= 0) {
      if (parseInt(mu[1], 10) !== want) continue;
      const mr = /\brxBytes=(\d+)\b/.exec(line);
      const mt = /\btxBytes=(\d+)\b/.exec(line);
      if (!mr || !mt) continue;
      acc(mset[1], parseInt(mr[1], 10), parseInt(mt[1], 10));
      continue;
    }

    // 头行：先结算上一段，再记住「接下来几行属于哪个 uid / 哪个 set」
    if (mu && mset) {
      flush();
      curUid = parseInt(mu[1], 10);
      curSet = mset[1];
      continue;
    }

    // ① 缩写 bucket 行：只记 st 最大的（当前进行中的桶），归属到上一个头行
    if (curUid !== want || !curSet) continue;
    const mb = /\bst=(\d+)\s+rb=(\d+)\b/.exec(line);
    const mt = /\btb=(\d+)\b/.exec(line);
    if (!mb || !mt) continue;
    const st = parseInt(mb[1], 10);
    const r = parseInt(mb[2], 10);
    const t = parseInt(mt[1], 10);
    if (!Number.isFinite(r) || !Number.isFinite(t)) continue;
    if (!curBest || st >= curBest.st) curBest = { st: st, rx: r, tx: t };
  }
  flush();

  if (!hit) return null;
  const sets = Object.keys(bySet);
  if (!sets.length) return null;

  let rx = 0;
  let tx = 0;
  if (bySet.ALL) {
    // ALL 已经是各 set 的和，混加会重复计数
    rx = bySet.ALL.rx;
    tx = bySet.ALL.tx;
  } else {
    const known = ['DEFAULT', 'FOREGROUND', 'BACKGROUND'];
    for (const s of known) {
      if (bySet[s]) { rx += bySet[s].rx; tx += bySet[s].tx; }
    }
    // 未知 set 名（定制 ROM 自造分段）也计入，宁可多算不漏算
    for (const s of sets) {
      if (known.indexOf(s) < 0 && s !== 'ALL') { rx += bySet[s].rx; tx += bySet[s].tx; }
    }
  }
  if (!Number.isFinite(rx) || !Number.isFinite(tx)) return null;
  return { rx, tx };
}

/** 设备峰值刷新率缓存：一次采集只读一次，刷新率不会在采集中途变 */
const _refreshRateCache = new Map();

/** 从 dumpsys display 文本里取峰值刷新率（纯函数，便于离线断言） */
function parsePeakRefreshRate(text) {
  const s = String(text || '');
  // D-19（2026-11-15 真机）：旧正则带 `i` 标志，`peakRefreshRate` 会命中
  // `mDefaultPeakRefreshRate: 90.0` —— 那是 DisplayManagerService 的**框架默认常量**，
  // 与面板能力无关。真机 120Hz 面板因此被报成 90，目标帧率与达帧率全线偏 25%。
  // 现在按可信度依次取，并且排除 Default 变体：
  //   ① PRIORITY_USER_SETTING_PEAK_REFRESH_RATE 的 maxRefreshRate —— 实际生效的用户投票
  //   ② mPeakRefreshRate / peakRefreshRate（排除 mDefault*）
  //   ③ peak_refresh_rate 键值
  const patterns = [
    /PRIORITY_USER_SETTING_PEAK_REFRESH_RATE[^\n]*?maxRefreshRate\s*=\s*([0-9]+(?:\.[0-9]+)?)/,
    /(?<!Default)\bmPeakRefreshRate(?:Hz)?\s*[=:]\s*([0-9]+(?:\.[0-9]+)?)/,
    /(?<!Default)\bpeakRefreshRate\s*[=:]\s*([0-9]+(?:\.[0-9]+)?)/i,
    /(?<!Default)\bpeak_refresh_rate\s*[=:]\s*([0-9]+(?:\.[0-9]+)?)/,
  ];
  for (const re of patterns) {
    const m = re.exec(s);
    if (!m) continue;
    const hz = parseFloat(m[1]);
    // P-04：上界 240 → 480（360Hz 屏已存在，旧上界会把它们判非法丢弃）
    if (Number.isFinite(hz) && hz >= 24 && hz <= 480) return hz;
  }
  return null;
}

/** dumpsys display 的 supportedModes 里最大的 fps —— 面板能力的兜底来源 */
function parseMaxSupportedFps(text) {
  const s = String(text || '');
  let max = null;
  for (const m of s.matchAll(/fps=([0-9]+(?:\.[0-9]+)?)/g)) {
    const v = parseFloat(m[1]);
    if (!Number.isFinite(v) || v < 24 || v > 480) continue;
    if (max == null || v > max) max = v;
  }
  return max;
}

/**
 * D-21（2026-11-17 真机）：把「声明的峰值刷新率」钳到面板物理能力（supportedModes 最大 fps）。
 *
 * `PRIORITY_USER_SETTING_PEAK_REFRESH_RATE -> Vote{maxRefreshRate=120}` 是 framework 的
 * **范围上限 vote**（`mDisplayModeSpecs primaryRefreshRateRange=[0 120]`），不是面板真实能力：
 * 120Hz 面板机上恰好等于面板能力，60Hz 面板机上却虚高 2 倍。只有 supportedModes 的 fps
 * 才是硬件真实支持的档位。因此任何来源取到的 hz 都要受 panelCap 约束：
 *   - hz ≤ panelCap×1.1（容 120.00001 之类浮点噪声）→ 保持原值与来源；
 *   - hz > panelCap×1.1 → 判为 framework vote 虚高，回退 panelCap，来源标 display-supported-modes。
 *
 * 纯函数，便于离线断言（不依赖真机）。
 */
function capRefreshRateToPanel(hz, panelCap) {
  const claimed = Number(hz);
  const cap = Number(panelCap);
  if (!Number.isFinite(claimed) || claimed <= 0) return { hz: null, source: null, capped: false };
  // 读不到 supportedModes（定制 ROM 不给 dump）：无法判定虚高，保留声明值
  if (!Number.isFinite(cap) || cap <= 0) return { hz: claimed, source: null, capped: false };
  if (claimed > cap * 1.1) return { hz: cap, source: 'display-supported-modes', capped: true };
  return { hz: claimed, source: null, capped: false };
}

/**
 * 1.1 目标帧率的唯一可信来源是设备自报的峰值刷新率，而不是 FPS 序列 P95。
 * 锁 30fps 的应用会把 P95 推成 30，但屏幕其实是 120Hz —— 用推断值当目标
 * 会把「主动限帧」误判成「达标」。两路都读不到时返回 null，报告回退旧推断并标注。
 */
async function getDeviceRefreshRate(deviceId) {
  const key = String(deviceId || '');
  if (_refreshRateCache.has(key)) return _refreshRateCache.get(key);
  const result = { hz: null, source: null };
  // D-21（2026-11-17）：先读一次 dumpsys display，同时拿到两样东西——
  //   ① supportedModes 最大 fps = 面板物理能力（panelCap，硬上界）；
  //   ② framework 的峰值 vote（parsePeakRefreshRate），供 settings 缺失时兜底。
  // 无论最终用哪个来源，都要经 capRefreshRateToPanel 用 panelCap 钳一遍，
  // 防止 60Hz 面板机被 framework vote 报成 120Hz。
  let displayDump = '';
  let panelCap = null;
  try {
    displayDump = await adbShell(deviceId, 'dumpsys display 2>/dev/null');
    panelCap = parseMaxSupportedFps(displayDump);
  } catch (_) { /* 定制 ROM 可能不给 display dump：panelCap=null，退回仅用声明值 */ }

  const accept = (hz, source) => {
    const capped = capRefreshRateToPanel(hz, panelCap);
    if (capped.hz != null) {
      result.hz = capped.hz;
      result.source = capped.capped ? capped.source : source;
    }
  };

  // D-19（2026-11-15 真机）：`settings get system peak_refresh_rate` 是用户实际设置，
  // 比 dumpsys display 里的内部状态更贴近「这块屏按多少刷新」——但仍受 panelCap 约束。
  try {
    const out2 = await adbShell(deviceId, 'settings get system peak_refresh_rate 2>/dev/null');
    const v = parseFloat(String(out2 || '').trim());
    if (Number.isFinite(v) && v >= 24 && v <= 480) accept(v, 'settings-system');
  } catch (_) { /* 权限不足：继续看 dumpsys */ }

  // settings 取不到时，用 dumpsys display 的峰值 vote 兜底（同样受 panelCap 约束）
  if (result.hz == null && displayDump) {
    const hz = parsePeakRefreshRate(displayDump);
    if (hz != null) accept(hz, 'dumpsys-display');
  }
  // 都取不到时用 supportedModes 的最大 fps 兜底（面板能力，不是当前模式）
  if (result.hz == null && panelCap != null) {
    result.hz = panelCap; result.source = 'display-supported-modes';
  }
  _refreshRateCache.set(key, result);
  return result;
}

/**
 * 网络速率（KB/s）。
 *
 * 口径分级（宁可标注，绝不冒充）：
 *   ① `/proc/net/xt_qtaguid/stats` 按 UID 汇总 → netScope='app'    —— 应用流量
 *   ② `dumpsys netstats` 按 UID 汇总          → netScope='app'    —— 应用流量（新内核）
 *   ③ `/proc/net/dev` 整机接口汇总            → netScope='device' —— 整机流量
 *
 * 调用方必须把 netScope 一起带到报告与 Excel：③的数值包含其它应用，
 * 不能当作被测应用的流量来解读。
 *
 * 换通道 / 计数器回绕 / 首拍时一律返回 null 速率（未测量），
 * 只带回新的 scope/source —— 把不可比的差值写成 0 才是假数据。
 */
async function getNetStats(deviceId, uid, staleGapMs = STALE_GAP_MS) {
  const key = `${deviceId}_net`;
  const now = Date.now();
  const prev = _netState.get(key);
  const cache = _netScopeCache.get(key) || {};
  let sample = null;

  // ① 应用口径：UID 已知，且 qtaguid 没被判死（或已过重试间隔）
  const uidNum = Number(uid);
  const uidOk = Number.isFinite(uidNum) && uidNum > 0;
  const qtaguidDead = cache.qtaguidDeadTs && (now - cache.qtaguidDeadTs <= NET_SCOPE_RETRY_MS);
  // 整机口径失败后的整体重试节流（与 qtaguid 判死是两件事，不能混用同一个条件）
  const appRetryDue = cache.mode !== 'device' || now - (cache.ts || 0) > NET_SCOPE_RETRY_MS;
  const canTryApp = uidOk && !qtaguidDead && appRetryDue;
  if (canTryApp) {
    try {
      const out = await adbShell(deviceId, 'cat /proc/net/xt_qtaguid/stats 2>/dev/null');
      const hit = parseQtaguidStats(out, uidNum);
      if (hit) sample = { rx: hit.rx, tx: hit.tx, scope: 'app', source: 'qtaguid' };
      else {
        // Android 9+ 已移除 qtaguid（改 eBPF）。旧实现每拍都白白 cat 一次这个
        // 不存在的文件——多一次 adb 往返，也就多一次对被测应用的扰动。
        // 判死后 15s 再试一次，兼顾「ROM 其实有、只是本拍没读到」的情况。
        _netScopeCache.set(key, Object.assign({}, cache, { qtaguidDeadTs: now }));
      }
    } catch (_) { /* 老系统无此文件：静默降级，不打断采集 */ }
  }

  // ② 按 UID 的第二通道：Android 9+ 逐步移除 qtaguid（改 eBPF），
  //    dumpsys netstats 仍能给出 per-UID 累计值。输出较重，只在 ① 失败时问，
  //    且失败后与 ① 共用 15s 重试节流（_netScopeCache）。
  //
  //    命令必须带 --uid：默认视图只有汇总段、不含 per-UID 计数行；
  //    `detail` 视图字节数是 --uid 视图的 2 倍，放兜底位。
  if (!sample && uidOk && appRetryDue) {
    const cmds = [
      `dumpsys netstats --uid ${uidNum} 2>/dev/null`,
      `dumpsys netstats detail --uid ${uidNum} 2>/dev/null`,
      'dumpsys netstats 2>/dev/null',
    ];
    for (const cmd of cmds) {
      try {
        const out = await adbShell(deviceId, cmd);
        const hit = parseNetstatsUid(out, uidNum);
        if (hit) { sample = { rx: hit.rx, tx: hit.tx, scope: 'app', source: 'netstats' }; break; }
      } catch (_) { /* 权限/ROM 不支持：试下一条命令 */ }
    }
  }

  // ③ 整机口径（回退）
  if (!sample) {
    try {
      const out = await adbShell(deviceId, 'cat /proc/net/dev 2>/dev/null');
      let rx = 0, tx = 0;
      for (const line of out.split('\n')) {
        // 接口白名单集中在 isMeteredIface（含 clat / v4-* 等 464xlat 接口）：
        // 旧实现内联正则只有 wlan/rmnet_data，MTK 的 ccmni*、USB 共享的 rndis* 全被漏掉。
        const iface = line.trim().split(':')[0];
        if (!isMeteredIface(iface)) continue;
        const cols = line.trim().split(/\s+/);
        rx += parseInt(cols[1], 10) || 0;
        tx += parseInt(cols[9], 10) || 0;
      }
      sample = { rx, tx, scope: 'device', source: 'proc-net-dev' };
    } catch (_) { /* 两条通道都读不到：返回未测量 */ }
  }

  if (!sample) {
    return { rxKBps: null, txKBps: null, netScope: null, netSource: null };
  }

  // FIX-04：速率分母的 dt 基准用「计数器读回时刻」，不是命令发起时刻 ——
  // 两者之间隔着 shell 往返（慢设备可达数百 ms），用发起时刻会把 shell 耗时
  // 算进分母、系统性低估速率；读回时刻才是计数窗口的真实端点。
  // （`now` 仍用于 15s 重试节流：那个语义是「距上次尝试多久」，发起时刻才对。）
  // 读回时刻取单调时钟：墙钟回拨时 dt 会被夹到下限、把速率放大 10 倍。
  const readAt = monoMs();

  // 合并写，保留 qtaguid 判死时间戳：整体覆盖会让下一拍又去试一次不存在的文件
  _netScopeCache.set(key, Object.assign({}, _netScopeCache.get(key), {
    mode: sample.scope, source: sample.source, ts: now,
  }));
  const scopeFields = { netScope: sample.scope, netSource: sample.source };

  // 首拍或换了通道：两套计数器没有可比性，本拍只建立基线
  if (!prev || prev.source !== sample.source) {
    _netState.set(key, { rx: sample.rx, tx: sample.tx, ts: readAt, source: sample.source });
    return { rxKBps: null, txKBps: null, ...scopeFields };
  }
  // 计数器回绕或接口重置 → 本帧差值不可信，同样不编造 0 KB/s
  if (sample.rx < prev.rx || sample.tx < prev.tx) {
    _netState.set(key, { rx: sample.rx, tx: sample.tx, ts: readAt, source: sample.source });
    return { rxKBps: null, txKBps: null, ...scopeFields };
  }
  const dtMs = readAt - prev.ts;
  // 单调时钟下 dtMs 理论上恒 > 0；这里仍守一道，避免状态错乱/热更新混用
  // 旧墙钟基线时把「负间隔」夹成 0.1s 反过来放大速率。读不出可信间隔就写 null。
  if (!(dtMs > 0)) {
    _netState.set(key, { rx: sample.rx, tx: sample.tx, ts: readAt, source: sample.source });
    return { rxKBps: null, txKBps: null, ...scopeFields };
  }
  // FIX-13：与上一拍隔太久（设备休眠 / 跳拍）时差值是长窗口平均 —— 写 null，
  // 基线照常更新；不要把 10 秒的量除以 1 秒伪装成瞬时速率。
  if (dtMs > staleGapMs) {
    _netState.set(key, { rx: sample.rx, tx: sample.tx, ts: readAt, source: sample.source });
    return { rxKBps: null, txKBps: null, ...scopeFields };
  }
  const dt = Math.max(dtMs / 1000, 0.1);
  _netState.set(key, { rx: sample.rx, tx: sample.tx, ts: readAt, source: sample.source });
  return {
    rxKBps: Math.max(0, Math.round(((sample.rx - prev.rx) / 1024) / dt)),
    txKBps: Math.max(0, Math.round(((sample.tx - prev.tx) / 1024) / dt)),
    ...scopeFields,
  };
}

// ─── Battery ─────────────────────────────────────────────────────────────────

/**
 * 电池电压统一成 mV。三种 ROM 口径：标准 mV(4200)、OPLUS V(4)、少数 µV(4200000)。
 * 读不到 / 非法一律 null，不能写 0V 冒充实测。
 * 抽成纯函数，让单位换算能被离线回归测试锁定（不依赖真机）。
 */
async function getBatteryInfo(deviceId) {
  // 一次 shell 取全部电池源。旧实现每读一个节点起一次 adb
  //（dumpsys battery + current_max + batt_current_ua_now + current_now，最坏 4 次
  // 进程创建、150~350 ms），四个值还来自四个不同时刻。合并后只解析同一份快照。
  const cmd = 'dumpsys battery 2>/dev/null; echo "---CMAX---"; '
    + 'cat /sys/class/power_supply/battery/current_max 2>/dev/null; echo "---CUA---"; '
    + 'cat /sys/class/power_supply/battery/batt_current_ua_now 2>/dev/null; echo "---CNOW---"; '
    + 'cat /sys/class/power_supply/battery/current_now 2>/dev/null';
  try {
    const raw = await adbShell(deviceId, cmd, DUMPSYS_TIMEOUT_MS);
    return parseBatteryDump(raw);
  } catch (_) {
    return { level: null, voltage: null, temperature: null, currentNow: null, power: null };
  }
}

// ─── Temperature ─────────────────────────────────────────────────────────────
// 语义分层（务必区分，否则会出现「手摸不热却显示 60 多度」的假高温）：
//   SKIN / BATTERY  = 机身（外壳）/ 电池温度，接近手感，是「温度」卡片该显示的值
//   CPU / GPU / NPU = SoC 芯片结温（die temperature），轻载下也常年在 55~70°C，
//                     比外壳高 20~30°C，不能冒充机身温度。
// 采集顺序：dumpsys thermalservice（Android 10+，具名、免 root）
//           → sysfs 具名机身/电池热区（老机型）→ dumpsys battery → 无数据。
// 结温不丢弃，单独写入 cpuTemp / gpuTemp，供降频分析使用。

/**
 * mName 别名兜底表（仅用于老格式缺 mType、或厂商用了非标准 mType 时）。
 *
 * 全网取证（2026-11-17）：
 *   - AOSP ThermalHAL 1.0/2.0 types.hal：mType 是强制枚举，mName 明确「not standardised」
 *   - Samsung A52 5G / Tab A7 Lite（StackExchange 246774 实测）：AP/BAT/LRB/LRF/LRP/PA/SUBBAT
 *   - MediaTek 平台（GitHub gist AndroidHQ254）：CPU/GPU/BATTERY/SKIN/POWER_AMPLIFIER/NPU
 *   - 廉价国产平板：mName="test temperature sensor"（带空格，旧正则整行丢弃）
 *   - bytescope.dev：mName 小写 battery 实例
 *   - 本机真机 <DEVICE_SERIAL>：AP=0 / BAT=2 / LRB,LRF,LRP=3 / USB=4 / PA=5
 * 结论：名字追不完，mType 才是跨品牌稳定的分类依据；别名表只做兜底。
 */
async function getThermalInfo(deviceId, opts = {}) {
  // 分项读数单独保存：即使采不到机身温度，thermalservice 已读到的 CPU/GPU 结温、
  // SKIN 估算值也不能丢。旧实现只在 r.main > 0 时返回整个 r，die-only 机型
  // （只有结温可读）会把 cpuTemp/gpuTemp 一起变成 null，白白丢掉可用数据。
  const extra = {
    gpuTemp: null, cpuTemp: null, batteryTemp: null, skinTemp: null,
    // ADPF 节流信号（thermalservice 通道才有）：thermalStatus 0~6、
    // coolingXxx = 动作量最大的冷却设备。读不到写 null，不编 0。
    thermalStatus: null, coolingName: null, coolingValue: null,
  };
  let dieOnlySource = null;
  const pack = (temperature, tempSource) =>
    Object.assign({ temperature, tempSource }, extra);

  // 1) dumpsys thermalservice：具名传感器，语义最可靠（Android 10+ 免 root）
  try {
    const out = await adbShell(deviceId, 'dumpsys thermalservice 2>/dev/null', DUMPSYS_TIMEOUT_MS);
    const r = parseThermalService(out);
    if (r) {
      extra.gpuTemp = r.gpu;
      extra.cpuTemp = r.cpu;
      extra.batteryTemp = r.battery;
      extra.skinTemp = r.skin;
      // 节流信号与温度无关：即使温度走的是下一级兜底，Status/Cooling 也已到手
      if (r.thermalStatus != null) extra.thermalStatus = r.thermalStatus;
      if (r.coolingName != null) { extra.coolingName = r.coolingName; extra.coolingValue = r.coolingValue; }
      if (r.main > 0) return pack(r.main, r.source);
      // 只有芯片结温：机身温度留空，但标记来源，卡片才会显示「仅结温」而非 0°C
      if (r.source === 'die') dieOnlySource = 'die';
    }
  } catch (_) {}

  // 2) sysfs：老机型 / root 可读。只读「具名」机身与电池热区；
  //    匿名 thermal_zone 大多是 CPU 各核结温，无差别求平均会系统性偏高，宁可放弃。
  //    FIX-09：28 个 zone × type/temp 两文件 = 旧写法 56 次 fork（实测整条 743ms）；
  //    改为单次 head -v -c 256 读全部文件（glob 展开在设备端 shell 内，仅 1 次 fork，
  //    实测 116ms）。⚠️ 只有 thermalservice 取不到机身温度的 die-only 机型才会走到。
  try {
    const out = await adbShell(deviceId, buildThermalSysfsScript());
    const rows = parseThermalSysfsDump(out);
    const isBody = (r) => /(SKIN|SHELL|CASE|BACK|SURFACE|PANEL|BATT|BOARD|AMBIENT)/.test(r.name)
      && !/(CPU|GPU|NPU|MODEM|DSP|CHG|WIFI|WLAN|CAM|DDR|PMIC|USB)/.test(r.name);
    const body = rows.filter(isBody);
    // sysfs 与 thermalservice 同为实时读数，同级覆盖；结温同样保留
    const die = rows.find(r => /(^|_)CPU(_|$)/.test(r.name));
    const gpuDie = rows.find(r => /(^|_)GPU(_|$)/.test(r.name));
    if (die) extra.cpuTemp = die.value;
    if (gpuDie) extra.gpuTemp = gpuDie.value;
    if (body.length) {
      const batt = body.find(r => /BATT/.test(r.name));
      const shell = body.find(r => /SKIN|SHELL|CASE|BACK|SURFACE|PANEL/.test(r.name));
      const main = batt || shell || body[0];
      if (batt) extra.batteryTemp = batt.value;
      if (shell) extra.skinTemp = shell.value;
      return pack(main.value, /BATT/.test(main.name) ? 'battery' : 'skin');
    }
  } catch (_) {}

  // 3) 电池温度（最低兜底，几乎所有机型可读；dumpsys battery 单位为十分度）
  //    注意：采集主循环同一 tick 已经通过 getBatteryInfo 读过电池温度，这里再读一次
  //    = 同一条命令跑两遍，两次读数还可能差 0.1°C，导致 temperature 与
  //    battery.temperature 两个字段互相矛盾（典型的重复采集）。
  //    调用方传 { noBatteryRead: true } 时跳过本段，由采集器用同一 tick 的
  //    battery 结果合并兜底，保证只有一个来源、一个值。
  if (!opts.noBatteryRead) {
    try {
      const out = await adbShell(deviceId, 'dumpsys battery 2>/dev/null', DUMPSYS_TIMEOUT_MS);
      const m = out.match(/^\s*temperature:\s*(\d+)/m);
      if (m) {
        const t = _r1(parseInt(m[1], 10) / 10);
        if (t > 0 && t < 120) {
          extra.batteryTemp = t;
          return pack(t, 'battery');
        }
      }
    } catch (_) {}
  }

  // 全部数据源都失败：机身温度 null（0°C 会被当成实测值计入均值），结温仍保留
  return pack(null, dieOnlySource);
}

// ─── GPU ─────────────────────────────────────────────────────────────────────
// GPU（某机型确认）:
//   gpu_busy_percentage → "89 %"   (primary)
//   gpubusy            → "N M"     (fallback ratio)
// 注意：不少机型（部分厂商 ROM）对 shell 全部关闭了这些节点，
// 此时返回 null 表示「设备未提供」，由报告页显示为无数据，而不是误导性的 0。

/**
 * GPU 利用率读取。
 *
 * 各厂商开放方式完全不同，而且多数节点默认只有 root 能读，所以这里按三层来：
 *   1) 把所有候选节点拼进「一条」shell 脚本一次下发 —— 一次 adb 往返，避免逐条探测时
 *      每次都要等 timeout，把 1s 的采样周期拖垮（旧实现是 4 次串行 adb，这是取不到数的主因之一）；
 *   2) 命中即用，按可靠性从高到低排列，命中后不再尝试后面的；
 *   3) 全部失败且设备有 su 时，走 root 再读一遍（MTK 的 /proc/mtk_mali、GED 节点都是 root-only）。
 *
 * 仍失败返回 null —— 不返回 0。0 会被当成「GPU 占用 0%」画出一条贴底直线，
 * 比没有数据更容易误导；null 由报告页显式标注「该机型未开放」。
 */
// FIX-08：探针表只存「tag + 节点路径（可含 glob）」—— cat 是唯一形式，无需重复。
// 读取方式从「14 次 echo+cat（设备端 14 次 fork，实测 187ms）」改为「过滤可读节点
// 后单次 head -v -c 4096（1 次 fork，实测 23~30ms，-84%）」：
//   - [ -r ] 过滤不可读节点：全部不可读时 head 都不执行（本机实测 14/14 不可读，
//     收益最大）；shell 内 glob 展开，无匹配时保留字面量、[ -r ] 判假，安全。
//   - head -v 的分节头 `==> path <==` 替代 @@tag；splitProbeOutput 两种格式都认。
//   - -c 4096 每节点限 4KB：util 类单行无损，gpufreq 表格截断部分行（解析找
//     gpu_util 字段，前 4KB 足够），换来 USB 传输大幅缩减。
async function hasRoot(deviceId) {
  if (_rootState.has(deviceId)) return _rootState.get(deviceId);
  let ok = false;
  try {
    const out = await adbShell(deviceId, 'su -c id', 3000);
    ok = /uid=0/.test(out);
  } catch (_) {
    ok = false;
  }
  _rootState.set(deviceId, ok);
  return ok;
}

/** root 兜底：只试最可能有效的几个 root-only 节点 */
async function readGpuUsageViaRoot(deviceId) {
  const probes = [
    ['mtk_mali',    'cat /proc/mtk_mali/utilization'],
    ['ged_hal',     'cat /sys/kernel/debug/ged/hal/gpu_utilization'],
    ['mtk_gpufreq', 'cat /proc/gpufreq/gpufreq_var_dump'],
    ['kgsl_pct',    'cat /sys/class/kgsl/kgsl-3d0/gpu_busy_percentage'],
    ['mali_util',   'cat /sys/class/misc/mali0/device/utilization'],
  ];
  // 脚本内没有单引号，整体用单引号包住交给 su -c
  const script = probes.map(([tag, cmd]) => `echo "@@${tag}"; ${cmd} 2>/dev/null`).join('; ');
  try {
    const out = await adbShell(deviceId, `su -c '${script}'`, 4000);
    const parts = splitProbeOutput(out);
    for (const [tag] of probes) {
      const v = interpretGpuProbe(tag, parts[tag]);
      if (v != null) return v;
    }
  } catch (_) {}
  return null;
}

async function getGpuUsage(deviceId, staleGapMs = STALE_GAP_MS) {
  try {
    const out = await adbShell(deviceId, buildGpuProbeScript(), 6000);
    const parts = splitProbeOutput(out);

    // gpubusy 的 busy/total 是**开机至今的累计值**：直接相除得到的是「设备启动以来
    // 的平均 GPU 占用」，画出来是一条几乎不动的线（常见恒定 10~20%），完全不能反映
    // 当前负载。只有两次采样的 Δbusy / Δtotal 才是本周期的利用率。
    // 即使本帧命中了更可靠的瞬时节点也照常记录基线，保证切回 gpubusy 时立刻有值。
    const busy = parseGpuBusyCounters(parts.kgsl_busy);
    let busyDelta = null;
    if (busy) {
      // FIX-13：与上一拍隔太久时 Δbusy/Δtotal 是长窗口平均 —— 写 null（基线
      // 照常更新，下一拍恢复）
      const prevRec = _gpuBusyState.get(deviceId);
      const monoNow = monoMs();
      const gpuStale = !!(prevRec && prevRec.mono != null && monoNow - prevRec.mono > staleGapMs);
      if (!gpuStale) {
        busyDelta = gpuBusyDeltaPct(prevRec, busy);
      }
      _gpuBusyState.set(deviceId, { busy: busy.busy, total: busy.total, mono: monoNow });
    }

    for (const [tag] of GPU_NODE_PROBES) {
      if (tag === 'kgsl_busy') {
        if (busyDelta != null) return busyDelta;
        continue;   // 首帧 / 计数器回绕 → 未测量，继续找别的瞬时节点
      }
      const v = interpretGpuProbe(tag, parts[tag]);
      if (v != null) return v;
    }
  } catch (_) {}

  // 普通权限全灭：设备有 su 的话再试一次
  if (await hasRoot(deviceId)) {
    const v = await readGpuUsageViaRoot(deviceId);
    if (v != null) return v;
  }
  return null;
}

// ─── Per-core CPU usage + frequency ──────────────────────────────────────────

const _coreState = new Map();

/**
 * 用 cpuN 名称把两次 /proc/stat 快照配对后算逐核使用率。
 *
 * 旧写法 prev.cores[i] 按下标对比：核心热插拔（关核 / 开核）时 /proc/stat 的
 * cpuN 行集合会变化，下标 i 指向的已经不是同一个核心，算出的 delta 是
 * 「A 核累计 tick 减 B 核累计 tick」的随机数，再 clamp 成 0~100% 的假曲线。
 * 按名字配对后，本次新上线、上次已下线、或计数器回绕的核心一律记 null（未测量）。
 */
function pairCoreUsage(prev, curr) {
  if (!prev) return curr.cores.map(() => null);       // 首帧无基线
  const pmap = new Map(prev.ids.map((id, i) => [id, prev.cores[i]]));
  return curr.ids.map((id, i) => {
    const p = pmap.get(id);
    if (!p) return null;
    const td = curr.cores[i].total - p.total;
    const idl = curr.cores[i].idle - p.idle;
    return td > 0 ? clamp(Math.round(((td - idl) / td) * 100), 0, 100) : null;
  });
}

/**
 * 兼容包装：只取逐核使用率与频率。
 * 采集主循环请直接用 getCpuSnapshot —— 它与整机 / 进程 CPU 共用一次 /proc/stat 读取；
 * 这里若与 getCpuStats 同时调用，就会退回到「一个 tick 读两次」的旧行为。
 */
async function getCpuCoreStats(deviceId) {
  const s = await getCpuSnapshot(deviceId, null);
  return { usage: s.cores.usage, freq: s.cores.freq };
}

// ─── Cleanup ─────────────────────────────────────────────────────────────────

function resetDeviceState(deviceId) {
  _timestatsEnabled.delete(deviceId);
  // _fsState 也必须清：framestats 的窗口基线若跨采集会话残留（应用重启后
  // PROFILEDATA 窗口会重置），首帧就会被判成「无新帧 / 窗口过期」，白白丢点。
  // _gpuBusyState 同理：不清会用上一轮结束时的累计计数算出一个跨越整段停机
  // 时间的「平均 GPU 占用」当作本轮第一帧的利用率。
  // _rootState 是有意的会话级缓存（清了每轮都要多探一次 su）。
  for (const map of [_cpuState, _netState, _netScopeCache, _fpsState, _coreState, _fsState,
    _gpuBusyState, _refreshRateCache]) {
    for (const k of map.keys()) { if (k.startsWith(deviceId)) map.delete(k); }
  }
}

// ─── 会话级指标：冷启动 / 帧归因 / 退出原因 ─────────────────────────────────
//
// 这三项都是「一轮采集只有一两个点」的会话级事实，不进 1Hz 主采样：
//   - 冷启动：启动那一刻测一次（am start -W 的 TotalTime），之后不可能再测；
//   - 帧归因：旁路取证触发时测一次（约 150ms），回答「这些帧为什么算卡」；
//   - 退出原因：开始前取一次基线、保存报告时再取一次，差集就是本轮期间的
//     ANR / 崩溃 / 被系统杀 —— 0 额外常态开销。
// 全部失败即返回 supported=false 或 null，绝不编 0 冒充「没发生」。

/**
 * 解析 `am start -W` 的输出。
 *
 * 真机实测（Android 13）格式：
 *   Starting: Intent { cmp=... }
 *   Status: ok
 *   LaunchState: COLD
 *   Activity: ...
 *   TotalTime: 757
 *   WaitTime: 760
 *   Complete
 *
 * TotalTime 是「从 startActivityAndWait 到首帧上屏」的毫秒数，就是业界口径的
 * 冷启动耗时；LaunchState 区分 COLD/WARM/HOT —— 没有它就无法证明这是冷启动
 *（应用进程已存在时 TotalTime 只有几十毫秒，直接当冷启动会严重低估）。
 * 解析不到（老 ROM 不认 -W）返回 null，调用方按「未测量」处理。
 */
function parseAmStartTimings(out) {
  const text = String(out == null ? '' : out);
  const state = (text.match(/LaunchState:\s*([A-Z_]+)/) || [])[1] || null;
  const total = (text.match(/TotalTime:\s*(\d+)/) || [])[1];
  const wait = (text.match(/WaitTime:\s*(\d+)/) || [])[1];
  if (!state && total == null) return null;
  const n = (v) => (v == null ? null : parseInt(v, 10));
  return { state: state, totalTimeMs: n(total), waitTimeMs: n(wait) };
}

/**
 * 从 `dumpsys gfxinfo <pkg> framestats` 里取出 FLAGS 列（纯数字数组）。
 *
 * 输出形如：
 *   ---PROFILEDATA---
 *   Flags,FrameTimelineVsyncId,...,FrameCompleted,
 *   1,207390689,...
 *   ---PROFILEDATA---
 *   ...（可能还有第二个窗口的同样的两段）
 *
 * ⚠️ 真机实测（Android 14 / ColorOS）**一段输出里会有多个 PROFILEDATA 区块**
 *（多窗口/多 ViewRootImpl 各一段，实测第一段 3 行、第二段 120 行）。只读第一段
 * 会拿到 3 帧，把「120 帧里卡了 7 帧」读成「3 帧里卡了 1 帧」。所以按
 * `---PROFILEDATA---` 成对开关、把所有区块的行合并（与 parseFramestats 同口径）。
 *
 * 只做「取数」，位掩码语义在 trace-capture 的 countJankTypes 里翻译 ——
 * 避免同一张语义表在两个模块各写一份（项目里已有一类双实现漂移的教训）。
 *
 * @returns {{total:number, flags:number[]}}
 */
function parseFramestatsFlags(out) {
  const lines = String(out == null ? '' : out).split(/\r?\n/);
  const flags = [];
  let inSection = false;
  for (let i = 0; i < lines.length; i++) {
    // 区块标记可能与后续内容同处一行（真机见过 `---PROFILEDATA---com.x/...`）
    if (lines[i].indexOf('---PROFILEDATA---') >= 0) { inSection = !inSection; continue; }
    if (!inSection) continue;
    const t = lines[i].trim();
    if (!t) continue;
    if (/^Flags/i.test(t)) continue;      // 表头：列名/列数随 ROM 变化，只认首列
    const first = t.split(',')[0];
    const v = Number(first);
    // 非数据行（View hierarchy 标题、空行等）直接跳过，不当作数据段结束
    if (!Number.isFinite(v) || v < 0) continue;
    flags.push(v | 0);
    // 帧窗口上限（gfxinfo 每个窗口约 120 帧，多窗口合并后留 3 倍余量）
    if (flags.length >= 360) break;
  }
  return { total: flags.length, flags: flags };
}

/**
 * 帧归因快照：读一次 gfxinfo framestats 的 FLAGS 列。
 *
 * ⚠️ 这是**旁路**用途，绝不在 1Hz 主采样里调用：`dumpsys gfxinfo` 会重置帧统计
 * 缓冲区，若采集正在走 framestats/gfxinfo 通道，多插一次会让那一拍的帧数变少。
 * 调用方（main.js）在 fpsMethod 命中这两条通道时直接跳过，并如实标注。
 */
async function getJankSnapshot(deviceId, packageName) {
  if (!deviceId || !packageName) return { ok: false, reason: 'no-args' };
  try {
    const cmd = `dumpsys gfxinfo ${shellArg(packageName)} framestats 2>/dev/null`;
    const out = await adbShell(deviceId, cmd, DUMPSYS_TIMEOUT_MS);
    const parsed = parseFramestatsFlags(out);
    if (!parsed.total) return { ok: false, reason: 'no-frames' };
    return { ok: true, source: 'gfxinfo-framestats', total: parsed.total, flags: parsed.flags };
  } catch (_) {
    return { ok: false, reason: 'shell-failed' };
  }
}

/**
 * 解析 `dumpsys activity exit-info <pkg>`（纯函数）。
 *
 * 真机实测（Android 13，SDK 33）格式：
 *   ACTIVITY MANAGER PROCESS EXIT INFO (dumpsys activity exit-info)
 *     package: com.example.app
 *       Historical Process Exit for uid=10250
 *           ApplicationExitInfo #0:
 *             timestamp=2026-11-16 17:59:46.536 pid=22600 realUid=...
 *             process=com.example.app reason=10 (USER REQUESTED) subreason=21 (FORCE STOP) status=0
 *             importance=300 pss=0.00 rss=0.00 description=... state=empty trace=null
 *
 * Android 11（SDK 30）起才有这个命令；更老的设备输出里没有区块标题，
 * 这里返回 supported=false，由上层显示「本机不支持」，而不是显示 0 次 ANR。
 */
function parseExitInfo(out) {
  const text = String(out == null ? '' : out);
  const entries = [];
  if (!/ACTIVITY MANAGER PROCESS EXIT INFO/i.test(text)) {
    return { supported: false, entries: entries };
  }
  const blocks = text.split(/ApplicationExitInfo\s*#\d+\s*:/).slice(1);
  for (const b of blocks) {
    const ts = (b.match(/timestamp=(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d+)?)/) || [])[1] || null;
    const pid = (b.match(/\bpid=(\d+)/) || [])[1];
    const proc = (b.match(/\bprocess=(\S+)/) || [])[1] || null;
    const rm = b.match(/\breason=(\d+)\s*\(([^)]*)\)/);
    const sub = b.match(/\bsubreason=(\d+)\s*\(([^)]*)\)/);
    const desc = (b.match(/\bdescription=([\s\S]*?)(?:\s+state=|$)/) || [])[1];
    entries.push({
      // 时间戳 + pid 足够唯一：同进程反复重启也会有不同 pid
      key: (ts || '') + '#' + (pid || ''),
      timestamp: ts,
      pid: pid ? parseInt(pid, 10) : null,
      process: proc,
      reasonCode: rm ? parseInt(rm[1], 10) : null,
      reasonLabel: rm ? rm[2].trim() : null,
      subreasonCode: sub ? parseInt(sub[1], 10) : null,
      subreasonLabel: sub ? sub[2].trim() : null,
      description: desc ? desc.trim() : null,
    });
    if (entries.length >= 64) break; // 系统自身也按 64 条上限保留
  }
  return { supported: true, entries: entries };
}

// ApplicationExitInfo.REASON_*（android.app.ApplicationExitInfo，API 30+）
const EXIT_REASON_ANR = 6;
const EXIT_REASON_CRASH = 4;
const EXIT_REASON_CRASH_NATIVE = 5;

/**
 * 本轮期间的退出事件统计。
 *
 * baselineKeys 是开始采集前的快照 keys：用「差集」而不是时间戳比较 ——
 * 设备时间戳是设备本地时区，PC 端按秒对齐会错杀（跨时区 / 设备时间不准）。
 *
 * 只统计被测应用**自身进程**（process 等于包名或以 `包名:` 开头）：
 * exit-info 会把 WebView 沙箱等子进程一起列出来，它们被系统回收是常态，
 * 计进「其它退出」会让报告看起来像应用频繁被杀。
 */
async function getAppExitInfo(deviceId, packageName, baselineKeys) {
  const base = new Set(Array.isArray(baselineKeys) ? baselineKeys : []);
  const unsupported = {
    supported: false, anr: 0, crash: 0, nativeCrash: 0, other: 0,
    total: 0, entries: [], keys: [],
  };
  if (!deviceId || !packageName) return unsupported;
  try {
    const cmd = `dumpsys activity exit-info ${shellArg(packageName)} 2>/dev/null`;
    const out = await adbShell(deviceId, cmd, DUMPSYS_TIMEOUT_MS);
    const parsed = parseExitInfo(out);
    if (!parsed.supported) return unsupported;
    const keys = parsed.entries.map((e) => e.key);
    const fresh = parsed.entries.filter((e) => !base.has(e.key));
    const own = fresh.filter((e) => e.process === packageName
      || String(e.process || '').indexOf(packageName + ':') === 0);
    const counts = { anr: 0, crash: 0, nativeCrash: 0, other: 0 };
    for (const e of own) {
      if (e.reasonCode === EXIT_REASON_ANR || /^ANR$/i.test(String(e.reasonLabel || ''))) counts.anr += 1;
      else if (e.reasonCode === EXIT_REASON_CRASH) counts.crash += 1;
      else if (e.reasonCode === EXIT_REASON_CRASH_NATIVE) counts.nativeCrash += 1;
      else counts.other += 1;
    }
    return {
      supported: true,
      anr: counts.anr, crash: counts.crash,
      nativeCrash: counts.nativeCrash, other: counts.other,
      total: own.length,
      entries: own.slice(0, 20),
      keys: keys,
    };
  } catch (_) {
    return unsupported;
  }
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

/**
 * 单调时钟（毫秒）。
 *
 * 所有「速率类」指标的分母 dt 必须用它，不能用 Date.now()：
 * Windows 时间同步 / 用户改系统时间 / 跨时区都会让墙钟跳变，一旦回拨，
 * `Math.max((now - prev.ts)/1000, 0.1)` 会把 dt 夹到 0.1s，而计数器增量仍是
 * 真实增长 —— 速率被凭空放大（1s 的真实窗口算成 0.1s，读数 ×10）。
 * 网络 KB/s、FPS、framestats 的 dt 都受这条影响，且偶发尖峰会污染峰值统计。
 *
 * 墙钟仍保留给「展示时间戳」与「15s 重试节流」这类语义（那类要的是真实日期时间）。
 */
// FIX-13：状态间隔超过该阈值（设备休眠 / 看门狗恢复 / 跳过重叠拍）时，
// 差值是「长窗口平均」而不是瞬时值 —— 写 null 并让下一拍重建基线，
// 绝不把 10 秒压进一个点伪装成当前值。
// r3 遗留项闭环：默认 3000ms（1Hz 的 3 倍冗余）只是**无参兜底**——采集器会按
// 实际采样周期传 Math.max(3×intervalMs, 3000)，可配间隔 >3s 时阈值跟随，不误杀。
const STALE_GAP_MS = 3000;

function monoMs() {

  if (typeof process !== 'undefined' && process.hrtime && typeof process.hrtime.bigint === 'function') {
    return Number(process.hrtime.bigint() / 1000000n);
  }
  return Date.now();
}

function clamp(v, min, max) { return Math.max(min, Math.min(max, v)); }

/** 2.1 旁路取证用：原始 adb 参数入口（shell / pull 共用同一套超时与 inflight 管理） */
function runAdb(args, timeout) {
  return adb(args, timeout);
}

module.exports = {
  shell: adbShell, runAdb,
  getDevices, getDeviceInfo, getThirdPartyPackages, getPid, getUid, ensureAppRunning,
  getDeviceLocale, getApkPath, resolveAppLabel, readApkEntry,
  resolveLauncherComponent, isAppForeground, getForegroundSnapshot,
  getCpuStats, getCpuSnapshot, getMemInfo, getMemInfoLite, getFps,
  getNetStats, getBatteryInfo, getThermalInfo, parseThermalService, getGpuUsage,
  getDirectStats,
  getDeviceRefreshRate,
  getCpuCoreStats, captureScreen,
  // 会话级：冷启动 / 帧归因 / 退出原因（ANR、崩溃）
  getJankSnapshot, getAppExitInfo,
  preflightCheck, probeChannel,
  resetDeviceState, connectWifi, autoConnectWifi, disconnectWifi,
  reverseTcp, removeReverse, listReverses, pushFile,
  cancelAllInflight,
  // 退出清理：只收本进程拉起的 adb server（见 ensureServerOwnership）
  killServerIfOwned, ensureServerOwnership, ADB_SERVER_PORT,
  __setServerRunner,
  // 纯算法导出：供离线回归测试锁定采集口径（不影响运行时行为）
  __algo: {
    parseHistogram, histDelta, detectVsync, analyseHistogram,
    parseFramestats, calcJankFramestats, vsyncMsFromRefreshRate,
    selectFramestatsWindow, FRAMESTATS_MAX_GAP_FACTOR,
    normalizeBatteryVoltageMv, normalizeCurrentMa,
    normalizeThermalSysfsTemp,
    // 温度传感器跨品牌统一归类：mType 权威 + mName 别名兜底
    classifyThermalRow, THERMAL_NAME_ALIAS, THERMAL_TYPE_CATEGORY,
    parsePidStat, pairCoreUsage,
    // 采集口径纯函数：整机/单核 CPU、meminfo 分项、电池单位、网络接口白名单
    calcCpuPct, parseMemInfoSections, parseBatteryDump, isMeteredIface,
    parseQtaguidStats, parseNetstatsUid, parsePeakRefreshRate, parseMaxSupportedFps,
    capRefreshRateToPanel, parseMemLite, resolveMemInfoTimeout,
    nearestRank, frameStatsFromBuckets, pickFrameStats,
    parseGpuBusyCounters, gpuBusyDeltaPct, interpretGpuProbe,
    // FIX-08：GPU 探针脚本生成 / head -v 分节解析（离线用例锁定格式）
    buildGpuProbeScript, splitProbeOutput, gpuPathToTag,
    // FIX-09：thermal sysfs 单次读脚本 / type+temp 配对解析
    buildThermalSysfsScript, parseThermalSysfsDump,
    // 会话级指标的纯解析器（离线用例直接喂真机样本）
    parseAmStartTimings, parseFramestatsFlags, parseExitInfo,
    // timestats 自带 FrameTimeline 归因：字段表 + 差分（累计计数 → 本拍增量）
    JANK_TS_FIELDS, JANK_TS_META, jankAttrDelta,
    MOVIE_FRAME_X1_MS, MOVIE_FRAME_X2_MS, MOVIE_FRAME_X3_MS, EMPTY_FRAME_STATS,
    // 时间基准：所有速率类 dt 必须用单调时钟（墙钟回拨会放大速率）
    monoMs,
  },
};