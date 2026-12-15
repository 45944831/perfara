'use strict';

/**
 * adb server 归属判定与退出清理（从 adb.js 拆出的职责模块）。
 *
 * adb 客户端执行任意命令时会自动 fork 一个常驻的 adb server（`fork-server server`），
 * 它**不随客户端退出**。本工具是「开着采完就关」的用法，如果不管它，adb.exe 就会以
 * 孤儿进程常驻：既占着 5037，又把便携包里的 adb.exe 文件锁住（整个目录都移不走 / 删不掉）。
 *
 * 但 5037 是全局共享的（Escrcpy、Android Studio、用户自己的 adb 都连它），无脑
 * `kill-server` 会打断别人。所以只在「本进程第一次调 adb 之前 5037 没人监听」时，
 * 认定这个 server 是我们拉起来的；退出时也只收自己拉起的那个。
 *
 * 依赖全部通过工厂注入（execFile / net / adbBin / port），离线测试不碰真实 5037。
 */

/**
 * adb 客户端认 `ANDROID_ADB_SERVER_PORT`（多设备/多工具共存时常用）。
 * 探测必须跟它走同一个端口，否则要么探测不到自己拉起的 server，要么去杀别人的。
 */
function resolveServerPort() {
  const raw = parseInt(process.env.ANDROID_ADB_SERVER_PORT || '', 10);
  return Number.isInteger(raw) && raw > 0 && raw < 65536 ? raw : 5037;
}

/**
 * @param {object} deps
 * @param {function} deps.execFile  child_process.execFile（可注入桩）
 * @param {object} deps.net         net 模块（可注入桩）
 * @param {string} deps.adbBin      adb 可执行文件路径
 * @param {number} deps.port        已解析的 server 端口
 */
function createServerRuntime({ execFile, net, adbBin, port } = {}) {
  const ADB_SERVER_PORT = (typeof port === 'number' && port > 0) ? port : resolveServerPort();
  let _serverProbe = null;        // Promise<boolean>，整个进程只探测一次
  let _serverStartedByUs = false;

  function _probeServerRunning() {
    return new Promise((resolve) => {
      let sock = null;
      let done = false;
      const finish = (running) => {
        if (done) return;
        done = true;
        try { if (sock) sock.destroy(); } catch (_) {}
        resolve(running);
      };
      try {
        sock = net.connect({ host: '127.0.0.1', port: ADB_SERVER_PORT });
      } catch (_) {
        return resolve(false);
      }
      sock.setTimeout(700);
      sock.once('connect', () => finish(true));
      sock.once('timeout', () => finish(false));
      sock.once('error', () => finish(false));
    });
  }

  // 测试注入点（离线套件不碰真实 5037，也不真的去杀 server）
  let _probeFn = _probeServerRunning;
  let _killFn = (cb) => execFile(
    adbBin, ['kill-server'], { timeout: 3000, windowsHide: true }, (err) => cb(err));

  /**
   * 首个 adb 命令之前探一次 5037。必须 await 在真正 spawn 之前，否则等第一条命令
   * 把 server 拉起来就分辨不出「本来就有」和「我们起的」。
   */
  function ensureServerOwnership() {
    if (!_serverProbe) {
      _serverProbe = Promise.resolve()
        .then(() => _probeFn())
        .then((running) => {
          if (!running) _serverStartedByUs = true;
          return !!running;
        })
        .catch(() => false);
    }
    return _serverProbe;
  }

  /**
   * 退出清理：只收本进程拉起的 adb server。
   * 直连 execFile 而不是走 adb()：kill 期间不该再登记 inflight，也别被探测/门闩顺序卡住。
   * 拿不到结果就放弃（最多 timeout+0.5 s），绝不拖住退出。
   * @returns {Promise<{ok:boolean, killed:boolean, reason?:string}>}
   */
  function killServerIfOwned(timeout = 3000) {
    return ensureServerOwnership().then(() => {
      if (!_serverStartedByUs) return { ok: true, killed: false, reason: 'not-ours' };
      return new Promise((resolve) => {
        let settled = false;
        let child = null;
        const finish = (killed) => {
          if (settled) return;
          settled = true;
          resolve({ ok: true, killed });
        };
        // 不要 unref：这个定时器就是「kill 卡住时的唯一出路」。unref 之后一旦事件循环
        // 没有别的句柄，计时器不会触发，promise 永远不 resolve —— 退出链又变成死等。
        const guard = setTimeout(() => {
          try { if (child) child.kill(); } catch (_) {}
          finish(false);
        }, timeout + 500);
        try {
          child = _killFn((err) => { clearTimeout(guard); finish(!err); });
        } catch (_) {
          clearTimeout(guard);
          finish(false);
        }
      });
    }).then((res) => {
      if (res && res.killed) _serverStartedByUs = false;
      return res;
    }).catch(() => ({ ok: false, killed: false }));
  }

  /** 测试用：替换探测/结束器，并在用例之间重置状态 */
  function setServerRunner(runner) {
    const r = runner || {};
    _probeFn = typeof r.probe === 'function' ? r.probe : _probeServerRunning;
    _killFn = typeof r.kill === 'function' ? r.kill : ((cb) => execFile(
      adbBin, ['kill-server'], { timeout: 3000, windowsHide: true }, (err) => cb(err)));
    _serverProbe = null;
    _serverStartedByUs = false;
  }

  return { ADB_SERVER_PORT, ensureServerOwnership, killServerIfOwned, setServerRunner };
}

module.exports = { createServerRuntime, resolveServerPort };
