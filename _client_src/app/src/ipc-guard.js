'use strict';
/**
 * IPC 来源守卫（P2-7）。
 *
 * 背景：全部 `ipcMain.handle` 此前都不看调用方是谁。Electron 的 IPC 默认只对
 * 「本进程创建的渲染进程」开放，但下面两条路径会把攻击面放大：
 *   1. 报告页是纯静态 HTML，一旦被替换/注入脚本（例如用户把报告目录指向共享盘），
 *      该页面同样能用同一个 preload 发起 IPC；
 *   2. 任何能在应用内打开 `file://` 或 `javascript:` 的导航漏洞，都会继承 preload。
 * 因此这里做一层「来源必须是应用自己的 file:// 页面」的白名单校验，
 * 与导航限制（src/nav-guard.js 的 will-navigate / setWindowOpenHandler /
 * will-attach-webview）互补。
 *
 * S-01：此前这里只是**注释声称**有导航限制，实际全仓零命中；现已由 nav-guard.js
 * 真正实现，并由 perfara/tests/nav_guard_test.js 守卫。
 *
 * 只做纯函数 + 一次安装，不依赖 Electron 运行时，便于单测。
 */
const path = require('path');

/** 把 file:// URL 还原成本地路径；非 file 协议返回 null。 */
function fileUrlToPath(url) {
  const s = String(url == null ? '' : url);
  if (!/^file:\/\//i.test(s)) return null;
  let p = s.slice('file://'.length);
  // 去掉 query / hash：报告页会带 ?id=xxx
  const cut = p.search(/[?#]/);
  if (cut >= 0) p = p.slice(0, cut);
  try {
    p = decodeURIComponent(p);
  } catch (_) {
    return null;
  }
  // Windows 盘符：/C:/dir -> C:/dir
  if (/^\/[A-Za-z]:/.test(p)) p = p.slice(1);
  // POSIX 下 file:///a/b 会变成 /a/b，无需处理
  return p || null;
}

/** 判断 target 是否落在 root 目录内（含 root 本身），大小写按平台处理。 */
function isInside(target, root) {
  if (!target || !root) return false;
  let a;
  let b;
  try {
    a = path.resolve(target);
    b = path.resolve(root);
  } catch (_) {
    return false;
  }
  if (process.platform === 'win32') {
    a = a.toLowerCase();
    b = b.toLowerCase();
  }
  const rel = path.relative(b, a);
  if (rel === '') return true;
  return !rel.startsWith('..') && !path.isAbsolute(rel);
}

/**
 * 该 IPC 事件是否来自受信任页面。
 * @param {*} event Electron IpcMainInvokeEvent / IpcMainEvent
 * @param {string[]} roots 白名单：目录条目按目录放行；以 .html/.htm 结尾的条目
 *        按**精确文件**放行。S-01：报告目录里的 history/*.js 是用户可写的，
 *        不能因为 library.html 在目录内就放行整个目录里的脚本。
 */
function isTrustedSender(event, roots) {
  if (!event || !Array.isArray(roots) || !roots.length) return false;
  // senderFrame 在帧已销毁时为 null；此时无法判定来源，直接拒绝
  let frame = null;
  try {
    frame = event.senderFrame;
  } catch (_) {
    frame = null;
  }
  if (!frame) return false;
  const p = fileUrlToPath(frame.url);
  if (!p) return false;
  return roots.some((root) => {
    if (!root) return false;
    if (/\.html?$/i.test(root)) {
      let a = path.resolve(p);
      let b = path.resolve(root);
      if (process.platform === 'win32') { a = a.toLowerCase(); b = b.toLowerCase(); }
      return a === b;
    }
    return isInside(p, root);
  });
}

/**
 * 给 ipcMain 装上来源校验。必须在注册任何 handler 之前调用。
 *
 * @param {*} ipcMain Electron ipcMain
 * @param {string[]|Function} roots 允许目录，或返回目录数组的函数（延迟求值，
 *        因为 `app.isPackaged` / `process.resourcesPath` 在模块加载早期可能还不准）
 * @returns {boolean} 是否本次完成安装（重复调用返回 false）
 */
function installIpcGuard(ipcMain, roots) {
  if (!ipcMain || typeof ipcMain.handle !== 'function') return false;
  if (ipcMain.__perfaraIpcGuard) return false;
  const resolveRoots = typeof roots === 'function' ? roots : () => roots;
  const rootList = () => {
    try {
      const v = resolveRoots();
      return Array.isArray(v) ? v.filter(Boolean) : [];
    } catch (_) {
      return [];
    }
  };
  const deny = (channel, event) => {
    let url = '';
    try {
      url = (event && event.senderFrame && event.senderFrame.url) || '';
    } catch (e) {
      url = '(frame destroyed)';
    }
    console.warn('[ipc] 拒绝不可信来源:', channel, url || '(unknown)');
  };

  const origHandle = ipcMain.handle;
  ipcMain.handle = function handle(channel, listener) {
    if (typeof listener !== 'function') return origHandle.call(this, channel, listener);
    return origHandle.call(this, channel, function guarded(event, ...args) {
      if (!isTrustedSender(event, rootList())) {
        deny(channel, event);
        return { ok: false, error: 'untrusted sender' };
      }
      return listener.apply(this, [event, ...args]);
    });
  };

  const origOn = ipcMain.on;
  if (typeof origOn === 'function') {
    ipcMain.on = function on(channel, listener) {
      if (typeof listener !== 'function') return origOn.call(this, channel, listener);
      return origOn.call(this, channel, function guarded(event, ...args) {
        if (!isTrustedSender(event, rootList())) {
          deny(channel, event);
          return undefined;
        }
        return listener.apply(this, [event, ...args]);
      });
    };
  }

  ipcMain.__perfaraIpcGuard = true;
  return true;
}

module.exports = { fileUrlToPath, isInside, isTrustedSender, installIpcGuard };
