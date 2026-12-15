'use strict';

/**
 * 四平台采集会话注册表（M-1）。
 *
 * 纯 JS：不 require electron、不碰设备、不启动采集器。main.js 负责 IPC 编排与
 * Electron 副作用（窗口、对话框、webContents.send），本模块只管四套会话状态。
 *
 * 设计要点（与 M-1 回归计划一致）：
 * - 行为保持：四平台各自独立会话，均可并存；weaknetTracker 归属仍由 main.js
 *   的 startWeaknetTracking / stopWeaknetTracking 决定，本模块不介入。
 * - 代际号 generation：每次 begin() 递增；旧采集器的迟到 data / stopped 回调
 *   用旧 generation 调用 push / release / setExtra，会被静默拒绝，不会污染新会话。
 * - snapshot 返回浅拷贝，外部改不动内部状态（history/tags 用 slice）。
 *
 * 平台 key 用 renderer 传来的 category 值：android / ios / ios_gpu / pc。
 * 兼容文档里的 'ios-gpu' 写法（normalize 映射），避免两处口径分裂。
 */
const PLATFORMS = Object.freeze(['android', 'ios', 'ios_gpu', 'pc']);

function normalizePlatform(platform) {
  if (platform === 'ios-gpu') return 'ios_gpu';
  if (!PLATFORMS.includes(platform)) {
    throw new Error('未知平台: ' + String(platform));
  }
  return platform;
}

function createPlatformRegistry() {
  const states = new Map();
  for (const p of PLATFORMS) {
    states.set(p, {
      platform: p,
      generation: 0,
      collector: null,
      history: [],
      tags: [],
      session: null,
      extra: {},
    });
  }

  function get(platform) {
    return states.get(normalizePlatform(platform));
  }

  function begin(platform) {
    const s = get(platform);
    s.generation += 1;
    return s.generation;
  }

  function isCurrent(platform, generation) {
    return get(platform).generation === generation;
  }

  /** 挂上新采集器：仅当代际匹配时生效，避免旧流程覆盖新会话。 */
  function attach(platform, generation, collector) {
    if (!isCurrent(platform, generation)) return false;
    get(platform).collector = collector;
    return true;
  }

  /** 迟到 data 回调过滤：旧代际的点不入新会话的 history。 */
  function push(platform, generation, data) {
    if (!isCurrent(platform, generation)) return false;
    get(platform).history.push(data);
    return true;
  }

  /** 迟到 stopped 回调过滤：旧采集器不能把新采集器置 null。 */
  function release(platform, generation) {
    if (!isCurrent(platform, generation)) return false;
    get(platform).collector = null;
    return true;
  }

  /** 会话级附加数据（Android 的 lastLaunch 等）同样受代际保护。 */
  function setExtra(platform, generation, key, value) {
    if (!isCurrent(platform, generation)) return false;
    get(platform).extra[key] = value;
    return true;
  }

  /** 清空采集数据：只清 history + tags，不动 session / collector（对齐 clear-history 现状）。 */
  function clear(platform) {
    const s = get(platform);
    s.history = [];
    s.tags = [];
    return true;
  }

  function setTags(platform, tags) {
    get(platform).tags = Array.isArray(tags) ? tags : [];
    return true;
  }

  function setSession(platform, session) {
    get(platform).session = session;
    return true;
  }

  function snapshot(platform) {
    const s = get(platform);
    return {
      platform: s.platform,
      generation: s.generation,
      collector: s.collector,
      session: s.session && typeof s.session === 'object' ? Object.assign({}, s.session) : s.session,
      history: s.history.slice(),
      tags: s.tags.slice(),
      extra: Object.assign({}, s.extra),
    };
  }

  /** 关窗兜底：停掉全部平台仍在运行的采集器，返回实际 stop 的个数。 */
  function disposeAll() {
    let stopped = 0;
    for (const p of PLATFORMS) {
      const s = states.get(p);
      if (s.collector && typeof s.collector.stop === 'function') {
        try { s.collector.stop(); stopped += 1; } catch (err) {
          console.warn('[platform-registry] stop ' + p + ' 失败:', err && err.message ? err.message : err);
        }
      }
    }
    return stopped;
  }

  function activeCount() {
    return PLATFORMS.reduce((n, p) => n + (states.get(p).collector ? 1 : 0), 0);
  }

  return {
    PLATFORMS,
    get, begin, isCurrent, attach, push, release, setExtra,
    clear, setTags, setSession, snapshot, disposeAll, activeCount,
  };
}

module.exports = { PLATFORMS, normalizePlatform, createPlatformRegistry };
