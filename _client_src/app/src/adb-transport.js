'use strict';

/**
 * adb 传输层：子进程 spawn、TCP 直连 shell、截图与文件推送（从 adb.js 拆出的职责模块）。
 *
 * 依赖全部通过工厂注入（adbBin / server / execFile / net / inflight / shellTimeout），
 * 离线测试不碰真实 adb.exe，也不需要真实 5037。adb.js 保留产品侧 facade 与静态守卫锚点。
 */

// ─── TCP 直连 adb server（shell 类命令的低开销通道）──────────────────────────
// 每拍 7 组并发采集各起一个 adb.exe 子进程时，Windows 的进程创建 + adb 握手
// 占掉单拍的大头（实测 spawn ~180ms/条、7 条并发竞争拉到 ~400ms，而设备端
// 命令本身只跑 20~50ms、全量串行也只有 344ms）。adb server 的协议就是本地
// TCP：4 位十六进制长度 + 服务名，host:transport:<serial> 握手 OKAY 后
// shell: 服务的输出是裸流直到连接关闭。直连把每拍的 spawn 全部省掉，
// 真机实测整拍 589ms → 192ms（观测者效应 59% → ~20%）。
// 任何失败都回退到子进程路径，调用方语义不变；pull / push / exec-out /
// 设备管理等仍走子进程（协议不同，不在此覆盖）。

/**
 * @param {object} deps
 * @param {string} deps.adbBin        adb 可执行文件路径
 * @param {object} deps.server        adb-server 运行时（提供 ensureServerOwnership）
 * @param {function} deps.execFile    child_process.execFile（可注入桩）
 * @param {object} deps.net           net 模块（可注入桩）
 * @param {Set} deps.inflight         在途任务集合（与 adb.js 共享，cancelAllInflight 统一取消）
 * @param {number} deps.shellTimeout  单条 shell 默认超时
 * @param {number} deps.serverPort    adb server 端口
 */
function createTransport({ adbBin, server, execFile, net, inflight, shellTimeout, serverPort } = {}) {
  const ADB_BIN = adbBin;
  const SHELL_TIMEOUT_MS = (typeof shellTimeout === 'number' && shellTimeout > 0) ? shellTimeout : 4000;
  const ADB_SERVER_PORT = (typeof serverPort === 'number' && serverPort > 0) ? serverPort : 5037;
  const ensureServerOwnership = (server && typeof server.ensureServerOwnership === 'function')
    ? server.ensureServerOwnership.bind(server)
    : () => Promise.resolve(false);
  const _inflight = inflight || new Set();

  let _directOkCount = 0;
  let _directFailCount = 0;

  /**
   * 子进程路径。单指标 adb 调用；确保 server 归属判定在 spawn 之前（与 adb.js facade 一致）。
   */
  function adb(args, timeout = 10000) {
    return ensureServerOwnership().then(() => new Promise((resolve, reject) => {
      const child = execFile(ADB_BIN, args, { timeout, encoding: 'utf8' }, (err, stdout, stderr) => {
        // If we were cancelled, treat as silent failure for callers to handle.
        if (err) {
          // 设备端的真实结论在 **stdout**（如 monkey 的 "No activities found to run"、
          // am start 的 "unable to resolve Intent"），而 adb 自身的报错在 stderr。
          const parts = [];
          if (stdout && String(stdout).trim()) parts.push(String(stdout).trim());
          if (stderr && String(stderr).trim()) parts.push(String(stderr).trim());
          const detail = parts.join('\n') || err.message;
          return reject(new Error(detail));
        }
        resolve(stdout);
      });
      try {
        _inflight.add(child);
        child.once('exit', () => _inflight.delete(child));
        child.once('error', () => _inflight.delete(child));
      } catch (_) {}
    }));
  }

  function _adbDirectShell(deviceId, cmd, timeout) {
    return new Promise((resolve, reject) => {
      let sock;
      try {
        sock = net.connect({ host: '127.0.0.1', port: ADB_SERVER_PORT });
      } catch (e) {
        return reject(e);
      }
      const chunks = [];
      let stage = 0;            // 0=等 transport OKAY，1=等 shell OKAY，2=流式读
      let acc = Buffer.alloc(0);
      let settled = false;
      const finish = (err, out) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        _inflight.delete(sock);
        try { sock.destroy(); } catch (_) {}
        err ? reject(new Error(err)) : resolve(out);
      };
      const timer = setTimeout(() => finish('adb 直连超时（' + timeout + 'ms）'), timeout);
      // cancelAllInflight 兼容：子进程用 kill()，socket 同样暴露 kill()
      sock.kill = () => finish('cancelled');
      _inflight.add(sock);
      const send = (s) => sock.write(Buffer.from(s.length.toString(16).padStart(4, '0') + s, 'ascii'));
      sock.on('error', (e) => finish('adb 直连: ' + e.message));
      sock.on('data', (d) => {
        if (settled) return;
        acc = Buffer.concat([acc, d]);
        for (;;) {
          if (stage < 2) {
            if (acc.length < 4) return;
            const head = acc.slice(0, 4).toString('ascii');
            if (head === 'OKAY') {
              acc = acc.slice(4);
              stage++;
              if (stage === 1) send('shell:' + cmd);
              continue;
            }
            if (head === 'FAIL') {
              if (acc.length < 8) return;
              const n = parseInt(acc.slice(4, 8).toString('ascii'), 16);
              if (acc.length < 8 + n) return;
              return finish('adb: ' + acc.slice(8, 8 + n).toString('utf8'));
            }
            return finish('adb 直连: 握手异常 ' + JSON.stringify(head));
          }
          chunks.push(acc);
          acc = Buffer.alloc(0);
          return;
        }
      });
      sock.on('close', () => {
        if (settled) return;
        clearTimeout(timer);
        settled = true;
        _inflight.delete(sock);
        // ⚠️ stage<2 = 握手（transport / shell OKAY）没走完连接就被关闭：
        // 这不是「命令成功但无输出」，而是 server 挂了 / 复位 / 拒绝 —— 必须
        // reject 让 adbShell 回退子进程路径，绝不能 resolve('') 静默吞掉。
        if (stage < 2) {
          reject(new Error('adb 直连: 连接在握手完成前关闭（server 未就绪或已退出）'));
          return;
        }
        resolve(Buffer.concat(chunks).toString('utf8'));
      });
      sock.on('connect', () => send('host:transport:' + deviceId));
    });
  }

  /** legacy shell: 服务的输出带 \r\n（adbd PTY 转换），与 execFile 输出对齐 */
  function _stripCr(s) {
    return String(s == null ? '' : s).replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  }

  function adbShell(deviceId, cmd, timeout = SHELL_TIMEOUT_MS) {
    return _adbDirectShell(deviceId, cmd, timeout)
      .then((out) => { _directOkCount++; return _stripCr(out); })
      .catch((e) => {
        // server 未起 / 设备刚插上 / 协议异常 / 超时：回退子进程路径
        _directFailCount++;
        return adb(['-s', deviceId, 'shell', cmd], timeout);
      });
  }

  /**
   * 截取设备当前画面（PNG 原始字节）。必须用 exec-out 而不是 shell screencap。
   */
  function captureScreen(deviceId, timeout = 8000) {
    return ensureServerOwnership().then(() => new Promise((resolve, reject) => {
      const child = execFile(
        ADB_BIN,
        ['-s', deviceId, 'exec-out', 'screencap', '-p'],
        { timeout, encoding: 'buffer', maxBuffer: 32 * 1024 * 1024 },
        (err, stdout, stderr) => {
          if (err) {
            const msg = (stderr && String(stderr).trim()) || err.message;
            return reject(new Error(msg));
          }
          const buf = Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout || '');
          if (buf.length < 100 || buf.slice(0, 8).toString('binary') !== '\x89PNG\r\n\x1a\n') {
            return reject(new Error(`screencap 返回非法 PNG（${buf.length} B）`));
          }
          resolve(buf);
        }
      );
      try {
        _inflight.add(child);
        child.once('exit', () => _inflight.delete(child));
        child.once('error', () => _inflight.delete(child));
      } catch (_) {}
    }));
  }

  /** 把本机文件推到手机上（弱网守护脚本用） */
  function pushFile(deviceId, localPath, remotePath, timeout = 15000) {
    return adb(['-s', deviceId, 'push', localPath, remotePath], timeout);
  }

  /** 直连层健康度（诊断用）：成功 / 回退 spawn 的次数 */
  function getDirectStats() {
    return { ok: _directOkCount, fallback: _directFailCount };
  }

  function cancelAllInflight() {
    for (const child of Array.from(_inflight)) {
      try { child.kill(); } catch (_) {}
      try { _inflight.delete(child); } catch (_) {}
    }
  }

  return {
    adb, adbShell, runAdb: adb, captureScreen, pushFile,
    cancelAllInflight, getDirectStats,
  };
}

module.exports = { createTransport };
