'use strict';

/**
 * GPU 探针纯算法（从 adb.js 拆出的职责模块）。
 * 口径未变：函数名、常量、阈值与 adb.js 原有实现逐字一致，仅迁出为单一实现源。
 * adb.js 通过 require 引入并在 __algo 中原名 re-export。
 */

const GPU_NODE_PROBES = [
  // Qualcomm Adreno
  ['kgsl_pct',    '/sys/class/kgsl/kgsl-3d0/gpu_busy_percentage'],
  ['kgsl_busy',   '/sys/class/kgsl/kgsl-3d0/gpubusy'],
  ['kgsl_load',   '/sys/class/kgsl/kgsl-3d0/devfreq/gpu_load'],
  // ARM Mali（通用路径 / MTK 变体）
  ['mali_util',   '/sys/class/misc/mali0/device/utilization'],
  ['mtk_mali',    '/proc/mtk_mali/utilization'],
  ['mtk_mali_alt','/proc/mali/utilization'],
  ['mali_load',   '/sys/class/devfreq/*.mali/load'],
  // MTK GED（debugfs，通常 root-only）
  ['ged_hal',     '/sys/kernel/debug/ged/hal/gpu_utilization'],
  ['ged_proc',    '/proc/ged/hal/gpu_utilization'],
  // MTK gpufreq（root-only，文本里带 util/loading 字段）
  ['mtk_gpufreq', '/proc/gpufreq/gpufreq_var_dump'],
  ['mtk_opp',     '/proc/gpufreq/gpufreq_opp_dump'],
  // Samsung Exynos / PowerVR / 通用
  ['exynos',      '/sys/kernel/gpu/gpu_busy'],
  ['pvr',         '/sys/devices/platform/*.gpu/utilisation'],
  ['generic',     '/sys/class/gpu/gpu_busy_percentage'],
];

/** glob pattern → 正则（供 `==> 实际路径 <==` 反查 tag；* 匹配路径段内任意字符） */
function gpuPatternToRegex(pat) {
  return new RegExp('^' + pat.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*') + '$');
}
const _GPU_PATH_TAG = GPU_NODE_PROBES
  .map(([tag, pat]) => [gpuPatternToRegex(pat), tag]);

/** 节点实际路径 → tag；未知路径返回 null（忽略该节） */
function gpuPathToTag(p) {
  for (const [re, tag] of _GPU_PATH_TAG) {
    if (re.test(p)) return tag;
  }
  return null;
}

/**
 * FIX-08：GPU 探针脚本。设备端流程：
 *   1) 对每个 pattern 做 glob 展开并 [ -r ] 过滤（不可读/不存在的不进列表）；
 *   2) 有可读节点才执行一次 head -v -c 4096（1 次 fork 读全部节点）。
 * 全部不可读时整个脚本只有若干 [ -r ] 判断，≈0 次 fork —— 正是收益最大的情形。
 * ⚠️ 调用方：getGpuUsage（采集）与 probeGpuLoad（启动预检，要求必须快）共用。
 */
function buildGpuProbeScript() {
  const pats = GPU_NODE_PROBES.map(([, pat]) => `'${pat}'`).join(' ');
  return 'set --; '
    + `for pat in ${pats}; do for f in $pat; do [ -r "$f" ] && set -- "$@" "$f"; done; done; `
    + '[ $# -gt 0 ] && head -v -c 4096 "$@" 2>/dev/null; true';
}

function splitProbeOutput(out) {
  const parts = {};
  let cur = null;
  for (const line of String(out || '').split('\n')) {
    const t = line.trim();
    const m = /^@@(\w+)$/.exec(t);
    if (m) { cur = m[1]; parts[cur] = ''; continue; }
    // FIX-08：head -v 的分节头 `==> 路径 <==` → 反查 tag（未知路径整节忽略）
    const hv = /^==>\s+(.+?)\s+<==$/.exec(t);
    if (hv) {
      const tag = gpuPathToTag(hv[1]);
      cur = tag || null;
      if (cur) parts[cur] = '';
      continue;
    }
    if (cur) parts[cur] += line + '\n';
  }
  return parts;
}

/** 从一段文本里取第一个 0~100 的整数（带不带 % 都行） */
function pctFromText(txt) {
  const m = String(txt || '').match(/(\d+(?:\.\d+)?)/);
  if (!m) return null;
  const v = Math.round(parseFloat(m[1]));
  return (v >= 0 && v <= 100) ? v : null;
}

/** 每台设备上一帧的 gpubusy 累计计数，用于算区间增量 */
const _gpuBusyState = new Map();

/**
 * kgsl-3d0/gpubusy 输出的是「busy total」两个**累计**计数（自驱动加载起）。
 * 抽成纯函数，让区间 delta 能被离线测试锁定。
 */
function parseGpuBusyCounters(txt) {
  const p = String(txt || '').trim().split(/\s+/).map(Number);
  if (p.length < 2 || !(p[0] >= 0) || !(p[1] > 0)) return null;
  return { busy: p[0], total: p[1] };
}

/**
 * 两次累计计数的差值才是本采样区间的 GPU 利用率。
 * 首帧 / 计数器重置 / 设备重启 → null（未测量），绝不编造 0% 或沿用旧的累计均值。
 */
function gpuBusyDeltaPct(prev, curr) {
  if (!prev || !curr) return null;
  const dBusy  = curr.busy  - prev.busy;
  const dTotal = curr.total - prev.total;
  if (!(dTotal > 0) || dBusy < 0 || dBusy > dTotal) return null;
  return Math.round((dBusy / dTotal) * 100);
}

/** 按探针名把原始文本解释成百分比；解释不了返回 null */
function interpretGpuProbe(tag, txt) {
  const raw = String(txt || '').trim();
  if (!raw) return null;

  if (tag === 'kgsl_busy') {
    // 注意：这是「开机至今的累计平均占用」，只能给一次性健康检查当粗参考，
    // 不能当实时 GPU 利用率逐帧上报（getGpuUsage 会改用区间 delta）。
    const c = parseGpuBusyCounters(raw);
    if (!c) return null;
    const v = Math.round((c.busy / c.total) * 100);
    return (v >= 0 && v <= 100) ? v : null;
  }

  if (tag === 'mtk_gpufreq' || tag === 'mtk_opp') {
    // 形如 "gpu_util = 37" / "loading: 37" / "utilization 37"
    // 精确字段名 + 边界：旧写法 util\\w* 会命中 utilization_max=100 这类
    // 「上限常量」，把 GPU 显示成假满载。
    const m = raw.match(/(?:^|[^\w])(?:gpu_util|utilization|util|loading)\s*[:=]?\s*(\d+(?:\.\d+)?)/i);
    return m ? pctFromText(m[1]) : null;
  }

  // 其余节点都是「直接一个 0~100 的数」，但可能夹着 45% 这种写法
  const first = raw.split('\n')[0];
  return pctFromText(first);
}

/** 该设备是否可用 su（结果缓存，一次采集会话内只探一次） */
const _rootState = new Map();


module.exports = {
  GPU_NODE_PROBES, gpuPatternToRegex, gpuPathToTag, buildGpuProbeScript,
  splitProbeOutput, pctFromText, parseGpuBusyCounters, gpuBusyDeltaPct,
  interpretGpuProbe,
};
