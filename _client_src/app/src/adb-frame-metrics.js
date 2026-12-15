'use strict';

/**
 * 帧指标纯算法（从 adb.js 拆出的职责模块）。
 * 口径未变：函数名、常量、阈值与 adb.js 原有实现逐字一致，仅迁出为单一实现源。
 * adb.js 通过 require 引入并在 __algo 中原名 re-export，测试与报告口径不变。
 */

const FRAMESTATS_MAX_GAP_FACTOR = 2.5;

/**
 * 从 PROFILEDATA 滚动窗口里挑出「本次采样周期新产生」的帧。
 * @param {Array<{vsync:number,completed:number}>} frames 已按 vsync 升序
 * @param {{ts:number,lastCompleted:number,tail:Array}|undefined} prev 上次快照
 * @param {number} now 本次采样开始时间
 * @param {number} intervalMs 采样周期
 * @returns {{frames:Array, dt:number|null, tail:Array, usable:boolean,
 *            reason:string, state:Object}}
 */
function selectFramestatsWindow(frames, prev, now, intervalMs) {
  const state = {
    ts: now,
    lastCompleted: frames.length ? frames[frames.length - 1].completed : 0,
    tail: frames.slice(-4),          // 给下一帧的「前三帧均值」留基准
  };
  const dt = prev ? (now - prev.ts) / 1000 : null;
  const maxGap = Math.max((intervalMs / 1000) * FRAMESTATS_MAX_GAP_FACTOR, 3);
  const usableDt = dt != null && dt > 0 && dt <= maxGap;
  const fresh = (prev && usableDt)
    ? frames.filter(f => f.completed > prev.lastCompleted)
    : [];
  const reason = !prev ? 'init' : (!usableDt ? 'stale-window' : (!fresh.length ? 'no-frames' : ''));
  return {
    frames: fresh,
    dt,
    tail: prev ? (prev.tail || []) : [],
    usable: fresh.length > 0,
    reason,
    state,
  };
}

// Parse "Xms=N Yms=M …" into { X: N, Y: M, … }
function parseHistogram(line) {
  const hist = {};
  const re = /(\d+)ms=(\d+)/g;
  let m;
  while ((m = re.exec(line)) !== null) hist[parseInt(m[1])] = parseInt(m[2]);
  return hist;
}

// Delta between two cumulative histograms → only positive increments
function histDelta(prev, curr) {
  const delta = {};
  for (const ms of new Set([...Object.keys(prev || {}), ...Object.keys(curr || {})])) {
    const d = (curr[ms] || 0) - (prev[ms] || 0);
    if (d > 0) delta[ms] = d;
  }
  return delta;
}

/** 常见屏幕刷新率档位（Hz）。P-04：补 185（ROG 9 Game Genie / REDMI K100 Pro Max /
 * 荣耀 WIN 实际存在，非 30 倍数——任何 ceil(p95/30)*30 兜底都会把它算成 210） */
const REFRESH_RATES = [24, 30, 48, 60, 90, 100, 120, 144, 165, 185, 240];
/** 1 个电影帧：1000/24 ≈ 41.67ms —— SmallJank 的绝对门槛。P-01：PerfDog 从未公布
 * SmallJank 的毫秒阈值（只有语义描述），按其电影帧 1/2/3 倍算术推导补齐第 1 档，
 * 使 Tiny/Small/Jank/Big 四档单调不减；41.67 是推导值，不是官方口径 */
const MOVIE_FRAME_X1_MS = 1000 / 24;
/** 2 个电影帧：1000/24×2 ≈ 83.34ms —— Jank 的绝对门槛（PerfDog 口径） */
const MOVIE_FRAME_X2_MS = 1000 / 24 * 2;
/** 3 个电影帧：1000/24×3 = 125ms —— BigJank 的绝对门槛（PerfDog 口径） */
const MOVIE_FRAME_X3_MS = 1000 / 24 * 3;

/**
 * 由屏幕刷新率推算 vsync 周期（ms，向下取整以对齐直方图的整数桶）。
 * 这是最可靠的来源：不能依赖 present2present 直方图的最大桶 —— 锁 30fps 的应用
 * 绝大多数帧落在 33ms，会把 60Hz 屏误判成 vsync=33ms，使所有卡顿阈值翻倍、
 * Jank/TinyJank 恒为 0（真机 / Android 13 实测复现）。
 */
function vsyncMsFromRefreshRate(refreshRate) {
  if (!refreshRate || !(refreshRate > 0)) return 0;
  let best = 60, bestDiff = Infinity;
  for (const rr of REFRESH_RATES) {
    const d = Math.abs(rr - refreshRate);
    if (d < bestDiff) { bestDiff = d; best = rr; }
  }
  return Math.floor(1000 / best);
}

/**
 * 无刷新率时的兜底：present2present 直方图的最大桶同样不可靠（锁帧时是 2×vsync），
 * 改为取「计数显著的最低桶」——单帧最快间隔才对应 1 个 vsync，再吸附到标准刷新率档。
 * @param {Object} hist present2present 直方图 { ms: count }
 * @param {number} [refreshRate] 若有，优先用它（唯一可信来源）
 */
function detectVsync(hist, refreshRate) {
  const fromRR = vsyncMsFromRefreshRate(refreshRate);
  if (fromRR) return fromRR;

  const entries = Object.entries(hist || {})
    .map(([ms, c]) => ({ ms: parseInt(ms, 10), c }))
    .filter(e => e.c > 0 && e.ms >= 1);
  if (!entries.length) return 16;

  const peak = Math.max(...entries.map(e => e.c));
  // 计数达到峰值 15% 的最低桶：能容纳抖动，又能排掉噪声桶
  const candidates = entries.filter(e => e.c >= peak * 0.15).sort((a, b) => a.ms - b.ms);
  const minMs = candidates.length ? candidates[0].ms : entries.sort((a, b) => a.ms - b.ms)[0].ms;

  // 吸附到最接近的标准刷新率
  let best = 60, bestDiff = Infinity;
  for (const rr of REFRESH_RATES) {
    const d = Math.abs(1000 / rr - minMs);
    if (d < bestDiff) { bestDiff = d; best = rr; }
  }
  return Math.floor(1000 / best);
}

// ── 帧耗时分位数 / hitch / overrun（跨刷新率可比的现代口径）────────────────
const EMPTY_FRAME_STATS = {
  ftP50: null, ftP90: null, ftP95: null, ftP99: null,
  jankyRatio: null, hitchMsPerSec: null, overrunP95: null, overrunP99: null,
  overrunMax: null,
};

/** 从算法结果里只挑出现代帧指标，避免把 jank 家族重复塞进返回对象 */
function pickFrameStats(r) {
  const src = r || {};
  const out = {};
  for (const k of Object.keys(EMPTY_FRAME_STATS)) {
    out[k] = (typeof src[k] === 'number' && isFinite(src[k])) ? src[k] : null;
  }
  return out;
}

/**
 * 最近秩分位数（入参必须升序）。
 * 统一用最近秩而不用线性插值：直方图桶只有整数毫秒，两条通道若用不同算法，
 * 同一段帧序列会给出不同的 P99，反而制造新的不可比。
 */
function nearestRank(sortedAsc, p) {
  if (!sortedAsc.length) return null;
  const i = Math.min(sortedAsc.length - 1, Math.max(0, Math.ceil(p * sortedAsc.length) - 1));
  return sortedAsc[i];
}

/** 直方图分位数：按累计计数定位到桶 */
function histNearestRank(entriesAsc, total, p) {
  if (!total) return null;
  const target = total * p;
  let acc = 0;
  for (const e of entriesAsc) {
    acc += e.c;
    if (acc >= target) return e.ms;
  }
  return entriesAsc.length ? entriesAsc[entriesAsc.length - 1].ms : null;
}

/**
 * 从帧间隔分布算出现代帧指标：
 *   - jankyRatio     帧间隔 > 2×deadline 的帧占比（%）。分母是总帧数，
 *                    与采样窗口长短无关，天然可跨设备比较。
 *   - hitchMsPerSec  每秒累计超出 1 个 deadline 的时间（ms/s），即 Apple 的
 *                    Hitch Time Ratio 口径（参考阈值 10 / 25 / 50）。
 *   - overrunP95/P99 单帧超出 deadline 的时长分位数（ms）。
 *
 * ⚠️ deadline ≠ 屏幕刷新周期：它必须是 max(屏幕刷新周期, 本段实际帧节奏 P50)。
 *   只用面板 vsync 当锚的话，锁 30fps（33ms/帧）在 120Hz 面板（8.33ms）上
 *   33 > 2×8.33 → 帧帧都算卡顿（jankyRatio=100%），换一块 60Hz 屏又变 0% ——
 *   同一份帧数据跨面板差 100 个百分点。Jank 家族用 baseline 防了自我遮蔽，
 *   现代帧指标必须用同一个 deadline（FIX-02，schema v4）。
 *
 * 与 Jank 家族的关系：Jank 是「按 PerfDog 绝对阈值判定的次数」，用于兼容旧报告；
 * 这里三项是新口径的补充，不是替换。
 *
 * deadline 未知（<=0）时无法定义「超时」，这三项一律返回 null（未测量），
 * 不编造 0。
 */
function frameStatsFromBuckets(entriesAsc, total, deadlineMs) {
  const vs = deadlineMs > 0 ? deadlineMs : 0;
  if (!total) return { ...EMPTY_FRAME_STATS };
  const out = {
    ftP50: histNearestRank(entriesAsc, total, 0.5),
    ftP90: histNearestRank(entriesAsc, total, 0.9),
    ftP95: histNearestRank(entriesAsc, total, 0.95),
    ftP99: histNearestRank(entriesAsc, total, 0.99),
    jankyRatio: null,
    hitchMsPerSec: null,
    overrunP95: null,
    overrunP99: null,
    overrunMax: null,
  };
  if (!vs) return out;

  let spanMs = 0, hitchMs = 0, janky = 0;
  const overruns = [];
  for (const e of entriesAsc) {
    spanMs += e.ms * e.c;
    if (e.ms > 2 * vs) janky += e.c;
    const over = e.ms - vs;
    if (over > 0) hitchMs += over * e.c;
    // 分位数分布必须包含「零超时」的帧：只统计超时帧的话，P99 会退化成
    // 「最差那 1% 帧的典型值」，反而把偶发长帧说得比实际更严重。
    overruns.push({ ms: over > 0 ? over : 0, c: e.c });
  }
  out.jankyRatio = Math.round((janky / total) * 1000) / 10;
  // 分母用实际被覆盖的时间（所有帧间隔之和），不是墙钟时长：
  // 采集窗口内可能有「无帧」间隙，那部分不属于渲染节奏。
  if (spanMs > 0) out.hitchMsPerSec = Math.round((hitchMs / (spanMs / 1000)) * 10) / 10;
  const overTotal = overruns.reduce((s, e) => s + e.c, 0);
  out.overrunP95 = overTotal ? histNearestRank(overruns, overTotal, 0.95) : 0;
  out.overrunP99 = overTotal ? histNearestRank(overruns, overTotal, 0.99) : 0;
  // 最差单帧超时：回答「这一秒最长卡了多久」，不受分位数分布影响
  // 向上取整到 0.1ms：最差帧与 P99 常常就是同一帧，四舍五入会让 max 比 P99 小
  // 0.01ms（真机踩到过 492.50 < 492.51），既违反 max ≥ P99 的单调关系，也会被
  // 下游当成脏数据。向上取整只会让「最长」更保守，永远不会低估。
  const worst = entriesAsc.length ? entriesAsc[entriesAsc.length - 1].ms - vs : 0;
  out.overrunMax = worst > 0 ? Math.ceil(worst * 10) / 10 : 0;
  return out;
}

// Analyse a (delta) present2present histogram → { jank, bigJank, smallJank, tinyJank, totalFrames }
// 卡顿分级（逐级递进）。⚠️ 归属说明（Q-01）：Jank / BigJank / SmallJank 沿用
// PerfDog 口径（V7.1 发布说明新增 SmallJank「在 Jank 基础上捕捉更细微卡顿」）；
// TinyJank（≥1.5×基准）的**命名**属 PerfDog（客户端说明书有此指标），但这个**阈值**
// 是本项目自定 —— PerfDog 只公布过 Jank（83.34ms）与 BigJank（125ms）的数值。
//   TinyJank  极小卡顿：帧间隔 ≥ 1.5 × 基准（见下方 tinyMs 说明，锁帧时用实际帧节奏）
//   SmallJank 微小卡顿：帧间隔 > max(2×基准, 41.67ms)（P-01 档梯统一；PerfDog
//     未公布数值，41.67 按电影帧 1 倍推导；语义「在 Jank 基础上捕捉更细微卡顿」）
//     ⚠️ 与 PerfDog V7.1 官方语义**方向相反**：其 SmallJank 是「比 Jank 更细微的
//     卡顿」（阈值应低于 Jank），本实现却 ≥84ms ≈ Jank 上限——实际输出的是
//     「重度卡顿子集」。是否改口径 / 改名见参数准确性报告 P-01 待决策。
//   Jank              ：帧间隔 ≥ max(2×P50, 83.34ms)
//   BigJank           ：帧间隔 ≥ max(2×P50, 125ms)
//
// ⚠️ 基准从「整段平均帧间隔」改为「P50（中位数）」：
//    旧实现用 avgMs 再乘 2，而一段卡顿本身就会把平均值抬高，阈值跟着水涨船高，
//    越卡越测不出来（自我遮蔽）。中位数对少量超长帧不敏感，是稳健基准；
//    直方图又无法还原逐帧「前三帧均值」，因此用分布中位数是这里能做的最好近似。
function analyseHistogram(hist, vsyncMs) {
  const entries = Object.entries(hist)
    .map(([ms, c]) => ({ ms: +ms, c }))
    .filter(e => e.c > 0)
    .sort((a, b) => a.ms - b.ms);
  const totalFrames = entries.reduce((s, e) => s + e.c, 0);
  if (totalFrames === 0) {
    return { jank: 0, bigJank: 0, smallJank: 0, tinyJank: 0, totalFrames: 0,
      avgMs: null, vsyncMs, ...EMPTY_FRAME_STATS };
  }

  const avgMs = entries.reduce((s, e) => s + e.ms * e.c, 0) / totalFrames;
  const p50 = histNearestRank(entries, totalFrames, 0.5);

  // 锁低帧率的应用（典型如锁 30fps 的游戏）P50 ≈ 33ms，阈值随之抬高，
  // 避免「整段都被判成卡顿」；稳定 60/120fps 时 2×P50 远小于绝对门槛，
  // 最终由 83.34 / 125ms 兜底，与 PerfDog 口径一致。
  const baseline = Math.max(vsyncMs || 0, p50 || 0);
  const jankMs  = Math.max(2 * baseline, MOVIE_FRAME_X2_MS);
  const bigMs   = Math.max(2 * baseline, MOVIE_FRAME_X3_MS);
  // TinyJank 基准同样取「屏幕 vsync 与实际帧节奏（P50）的较大者」
  const tinyMs  = Math.max(vsyncMs || 0, p50 || 0) * 1.5;
  // P-01：SmallJank 档梯统一 —— 与 Jank/BigJank 同一相对条件（2×baseline），
  // 绝对门槛按电影帧 1/2/3 倍递进（41.67/83.34/125）。旧写法固定 84ms：
  // 正常帧率下（baseline≤41.67ms）jankMs 被钉在 83.34 → SmallJank(≥84) ⊂ Jank，
  // 「微小卡顿」实为「重度卡顿子集」，方向与 PerfDog「在 Jank 基础上捕捉更细微
  // 卡顿」的定义相反。PerfDog 从未公布 SmallJank 数值，41.67 是推导值非官方口径。
  const smallMs = Math.max(2 * baseline, MOVIE_FRAME_X1_MS);

  let jank = 0, bigJank = 0, smallJank = 0, tinyJank = 0;
  for (const { ms, c } of entries) {
    if (ms >= tinyMs)  tinyJank  += c;
    if (ms >= smallMs) smallJank += c;
    if (ms >= jankMs)  jank      += c;
    if (ms >= bigMs)   bigJank   += c;
  }
  return {
    jank, bigJank, smallJank, tinyJank, totalFrames, avgMs, vsyncMs,
    // FIX-02：现代帧指标与 Jank 家族共用同一个 deadline（baseline），
    // 不是裸面板 vsync —— 否则锁 30fps 在高刷面板上整段误判卡顿。
    ...frameStatsFromBuckets(entries, totalFrames, baseline),
  };
}

// 解析 `dumpsys gfxinfo <pkg> framestats` 的 ---PROFILEDATA--- 段 → [{ vsync, completed }]
// 抽成纯函数：既方便单测，也让真机用例能直接拿原始 dump 验算算法口径。
//
// 列索引必须**按表头名**取，不能写死。
// Android 10+ 在 Flags 之后插入了 FrameTimelineVsyncId / InputEventId /
// FrameInterval 等列（18 列 → 22 列），写死 cols[1]=vsync、cols[13]=completed
// 在 Android 13 上 cols[1] 是 FrameTimelineVsyncId（如 20368018），
// 会被 `vsync > 1e9` 全部丢掉 → 解析出 0 帧，Method 2 静默失效（真机 / Android 13 实测复现）。
function parseFramestats(out) {
  const frames = [];
  let inSection = false;
  let iVsync = 2;        // 18 列（Android 6~9）的默认位置
  let iCompleted = 15;
  let sawHeader = false;

  for (const line of String(out || '').split('\n')) {
    if (line.includes('---PROFILEDATA---')) { inSection = !inSection; continue; }
    if (!inSection) continue;
    const t = line.trim();
    if (/^Flags/i.test(t)) {
      const h = t.split(',');
      const vi = h.indexOf('Vsync');            // 精确匹配，避开 IntendedVsync
      const ci = h.indexOf('FrameCompleted');
      if (vi >= 0 && ci >= 0 && ci > vi) { iVsync = vi; iCompleted = ci; sawHeader = true; }
      continue;
    }
    const cols = t.split(',');
    if (cols.length <= iCompleted) continue;
    const vsync     = parseInt(cols[iVsync],     10);
    const completed = parseInt(cols[iCompleted], 10);
    if (vsync > 1e9 && completed > vsync) frames.push({ vsync, completed });
  }
  return { frames, iVsync, iCompleted, sawHeader };
}

// Per-frame Jank / BigJank / SmallJank / TinyJank from gfxinfo framestats timestamps
// minVsyncNs：只统计结束时间不早于该 vsync 的帧间隔。调用方会把上一周期尾部几帧
// 拼在 frames 前面给 avg3 提供基准，靠这个参数避免把旧帧再数一遍。
function calcJankFramestats(frames, minVsyncNs = 0) {
  let jank = 0, bigJank = 0, smallJank = 0, tinyJank = 0, evaluated = 0;

  // ── 帧间隔必须用相邻帧 Vsync 的差值 ────────────────────────────────────────
  // ⚠️ 不能用 FrameCompleted − Vsync：那是「本帧从 vsync 到渲染完成」的**呈现延迟**，
  //    跟帧节奏无关，且随缓冲深度/刷新率变化（真机实测：60Hz 三缓冲 ≈33.6ms，
  //    120Hz 设置页 ≈7.6ms）。一旦该值 ≥ 1.5×vsync（TinyJank 阈值），
  //    每一帧都会被判成微卡顿 → TinyJank ≈ 总帧数，指标彻底失去分辨力
  //    （真机复现，见报告第八节）。
  // 同一 vsync 内提交的多帧（Vsync 值相同）先去重，避免造出 0ms 的假间隔。
  const vsyncs = Array.from(new Set(frames.map(f => f.vsync))).sort((a, b) => a - b);
  const ft = [];
  for (let i = 1; i < vsyncs.length; i++) ft.push((vsyncs[i] - vsyncs[i - 1]) / 1e6); // ns → ms
  if (ft.length < 4) return { jank, bigJank, smallJank, tinyJank, evaluated, ...EMPTY_FRAME_STATS };

  // 估算 vsync：帧间隔中位数吸附到常见刷新率
  const sortedFt = ft.filter(v => v > 0).sort((a, b) => a - b);
  let vsyncMs = 16.67;
  if (sortedFt.length) {
    const med = sortedFt[Math.floor(sortedFt.length / 2)];
    if (med <= 10) vsyncMs = 8.33;        // 120Hz
    else if (med <= 13) vsyncMs = 11.11;  // 90Hz
    else vsyncMs = 16.67;                 // 60Hz
  }
  // TinyJank 基准与 analyseHistogram 保持同一口径：
  //   取「屏幕 vsync」与「段内实际帧节奏」的较大者 —— 锁 30fps 的应用每帧恒定 ≈33ms，
  //   若仍以 16.67ms 为基准，整段帧都会被判成微卡顿。
  // ⚠️ S-02：基准必须是 **P50（中位数）**，不能是均值。均值会被长帧抬高，
  //   卡得越狠阈值越高 —— 正是下面 ftP50Anchor 注释里批评的「自我遮蔽」。
  //   此前这里用 avgMs，与 analyseHistogram 的 p50 不同源：同一段帧序列两条通道
  //   给出 10 vs 50 的 TinyJank（抖动帧 + 长卡场景），长卡增到 40 帧时 40 vs 80。
  const ftP50All = sortedFt.length
    ? sortedFt[Math.min(sortedFt.length - 1, Math.max(0, Math.ceil(0.5 * sortedFt.length) - 1))]
    : 0;
  const TINY_JANK_MS = Math.max(vsyncMs, ftP50All) * 1.5;

  // 逐帧判定：evaluatedFt 只收「本周期、真正参与判定」的帧间隔，
  // 分位数/hitch/overrun 也只在同一批帧上算 —— 否则分位数会被上一周期的
  // 尾部帧稀释，同一份数据算出两套结论。
  const evaluatedFt = [];
  for (let i = 3; i < ft.length; i++) {
    // ft[i] 的结束时刻是 vsyncs[i + 1]；早于 minVsyncNs 的间隔属于上一周期，
    // 只用来算 avg3 基准，不计入本周期的卡顿次数 / evaluated 分母。
    if (minVsyncNs && vsyncs[i + 1] < minVsyncNs) continue;
    const avg3 = (ft[i - 1] + ft[i - 2] + ft[i - 3]) / 3;
    evaluated++;
    evaluatedFt.push(ft[i]);
    // Jank：PerfDog 双条件（> 2×前三帧均值 且 > 83.34ms）→ 取 max，与 histogram 路径同口径。
    //   ⚠️ 原实现为 ft > 16.67ms：60Hz 下任何正常帧都会被计成 Jank，指标失真。
    if (ft[i] > Math.max(2 * avg3, MOVIE_FRAME_X2_MS)) jank++;
    // TinyJank（阈值自定）：1.5×基准；SmallJank：P-01 统一档梯（与 Jank/BigJank
    // 同源 avg3 + 电影帧 1 倍递进），不再固定 84ms
    if (ft[i] >= TINY_JANK_MS) tinyJank++;
    if (ft[i] > Math.max(2 * avg3, MOVIE_FRAME_X1_MS)) smallJank++;
    // Exact BigJank definition: both conditions → max
    if (ft[i] > Math.max(2 * avg3, MOVIE_FRAME_X3_MS)) bigJank++;
  }

  // 现代帧指标：用帧间隔桶的形式复用同一套计算，保证与 timestats 通道同口径
  const buckets = Object.entries(
    evaluatedFt.reduce((m, v) => {
      const b = Math.round(v * 100) / 100;   // 保留两位：直接四舍五入到整毫秒会
                                            // 给每帧人为加上 0.3ms 超时（60Hz 尤甚）
      m[b] = (m[b] || 0) + 1;
      return m;
    }, {})
  ).map(([ms, c]) => ({ ms: +ms, c })).sort((a, b) => a.ms - b.ms);

  // FIX-02：deadline 与 histogram 通道对齐 = max(屏幕 vsync, 本段实际帧节奏 P50)。
  // S-02：TINY_JANK_MS 也已改用 P50（见上），与这里的锚同一口径 —— 三处（Tiny 基准、
  // 现代帧指标 deadline、histogram 通道）现在都锚在「vsync 与 P50 的较大者」上。
  const ftP50Anchor = histNearestRank(buckets, evaluatedFt.length, 0.5) || 0;
  return {
    jank, bigJank, smallJank, tinyJank, evaluated,
    vsyncMs,
    ...frameStatsFromBuckets(buckets, evaluatedFt.length, Math.max(vsyncMs, ftP50Anchor)),
  };
}

const JANK_TS_FIELDS = {
  appUnattributedJankyFrames: 'AppDeadlineMissed',
  appBufferStuffingJankyFrames: 'BufferStuffing',
  sfLongCpuJankyFrames: 'SurfaceFlingerCpuDeadlineMissed',
  sfLongGpuJankyFrames: 'SurfaceFlingerGpuDeadlineMissed',
  sfSchedulingJankyFrames: 'SurfaceFlingerScheduling',
  sfPredictionErrorJankyFrames: 'PredictionError',
  sfUnattributedJankyFrames: 'Unknown',
};
/** 归因区块里的两个总量（下划线前缀＝元数据，报告层不当成 jank 类型渲染） */
const JANK_TS_META = {
  totalTimelineFrames: '_frames',
  jankyFrames: '_total',
};

/**
 * 两次 timestats 归因快照取差。
 *
 * 计数器是累计值；任一字段变小 = 图层换名/被重建/timestats 被 -clear 重置，
 * 说明这一拍的差值没有意义 → 返回 null（未测量），绝不把「重置后的绝对值」当增量。
 */
function jankAttrDelta(prev, curr) {
  if (!prev || !curr) return null;
  const raw = {};
  for (const k of Object.keys(curr)) {
    const a = prev[k];
    const b = curr[k];
    if (typeof a !== 'number' || typeof b !== 'number') return null;
    const d = b - a;
    if (d < 0) return null;
    raw[k] = d;
  }
  if (!Object.keys(raw).length) return null;
  // 只保留「窗口帧数 / 卡顿帧数」与真正发生过的类型：43200 点 × 9 个恒 0 的键
  // 会白占约 8 MB 内存，也会把报告 data.js 撑大。缺键 = 0，聚合时按缺省处理。
  const out = {};
  for (const k of Object.keys(raw)) {
    if (k.charAt(0) === '_' || raw[k] > 0) out[k] = raw[k];
  }
  return out;
}

module.exports = {
  parseHistogram, histDelta, detectVsync, analyseHistogram, parseFramestats,
  calcJankFramestats, vsyncMsFromRefreshRate, selectFramestatsWindow,
  FRAMESTATS_MAX_GAP_FACTOR, nearestRank, histNearestRank, frameStatsFromBuckets,
  pickFrameStats, EMPTY_FRAME_STATS, REFRESH_RATES,
  MOVIE_FRAME_X1_MS, MOVIE_FRAME_X2_MS, MOVIE_FRAME_X3_MS,
  JANK_TS_FIELDS, JANK_TS_META, jankAttrDelta,
};
