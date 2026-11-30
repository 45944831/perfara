'use strict';
/**
 * 导航限制（S-01）。
 *
 * 背景：IPC 来源守卫（ipc-guard.js）拦的是「谁在调 IPC」，但它假定还有一层
 * 「窗口不会被导航到别处」的前提 —— 那层前提此前**根本不存在**：
 * 全仓检索 `will-navigate` / `setWindowOpenHandler` / `will-attach-webview` 零命中，
 * 只有 ipc-guard.js 的注释声称「与导航限制互补」。
 *
 * 一旦主窗口被导航到非白名单页面（例如某个 <a href>、或渲染层被注入的
 * `location.href = 'file:///...'`），新页面仍处在带 preload.js 的窗口里：
 * preload 注入的 API 面向、window.open 派生窗口都不受控。
 *
 * 这里补齐三层：
 *   1. `will-navigate`   —— 渲染进程主动发起的前进/后退/跳转，只放行白名单本地页；
 *   2. `setWindowOpenHandler` —— window.open / target=_blank 一律拒绝派生窗口；
 *   3. `will-attach-webview` —— 禁止挂载 <webview>（它同样是带特权的内容）。
 *
 * 与 ipc-guard.js 一样：纯函数 + 一次安装，不依赖 Electron 运行时，便于单测。
 */
const path = require('path');
const { fileUrlToPath, isInside } = require('./ipc-guard');

/**
 * 判断一次导航是否允许。
 *
 * 白名单规则与 IPC 守卫一致：
 *   - 必须是 file:// 协议（http/https/javascript/data 一律拒绝）；
 *   - 落在白名单目录内（__dirname / 报告目录），或精确命中白名单里的 .html 文件。
 *
 * @param {string} url 目标 URL
 * @param {string[]|Function} roots 白名单目录/文件，或返回它们的函数
 * @returns {boolean}
 */
function isAllowedNavigation(url, roots) {
  const list = typeof roots === 'function' ? roots() : roots;
  if (!Array.isArray(list) || !list.length) return false;
  const p = fileUrlToPath(url);
  if (!p) return false;
  return list.some((root) => {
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
 * 给 webContents 装导航限制。必须在 loadFile / loadURL 之前调用。
 *
 * @param {*} webContents Electron webContents
 * @param {string[]|Function} roots 白名单目录/文件
 * @returns {{installed: boolean, blocked: number}} blocked 为被拦截的次数
 */
function installNavGuard(webContents, roots) {
  if (!webContents || typeof webContents.on !== 'function') {
    return { installed: false, blocked: 0 };
  }
  if (webContents.__perfaraNavGuard) return { installed: true, blocked: 0 };

  const state = { blocked: 0 };
  const resolveRoots = () => {
    try {
      const v = typeof roots === 'function' ? roots() : roots;
      return Array.isArray(v) ? v.filter(Boolean) : [];
    } catch (_) {
      return [];
    }
  };

  webContents.on('will-navigate', (event, url) => {
    if (isAllowedNavigation(url, resolveRoots)) return;
    state.blocked += 1;
    try { event.preventDefault(); } catch (err) { console.warn('[nav] preventDefault 失败:', err); }
    console.warn('[nav] 已阻止跳转:', url);
  });

  // window.open / target=_blank：统一拒绝派生窗口。
  // 应用内所有「打开报告」都走 IPC 另开窗口（openLibraryWindow / openReportWindow），
  // 不依赖渲染层自己开新窗。
  if (typeof webContents.setWindowOpenHandler === 'function') {
    webContents.setWindowOpenHandler(({ url } = {}) => {
      state.blocked += 1;
      console.warn('[nav] 已阻止新开窗:', url);
      return { action: 'deny' };
    });
  }

  // <webview> 是特权内容容器，同样禁止挂载。
  webContents.on('will-attach-webview', (event) => {
    state.blocked += 1;
    try { event.preventDefault(); } catch (err) { console.warn('[nav] 阻止 webview 挂载失败:', err); }
    console.warn('[nav] 已阻止挂载 webview');
  });

  webContents.__perfaraNavGuard = true;
  webContents.__perfaraNavGuardState = state;
  return { installed: true, blocked: 0 };
}

module.exports = { isAllowedNavigation, installNavGuard };
