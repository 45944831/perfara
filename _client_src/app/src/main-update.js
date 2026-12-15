'use strict';

/**
 * 版本更新与窗口标题运行时（从 main.js 拆出的职责模块）。
 *
 * 全部 Electron / 文件系统依赖通过工厂注入，模块本身零副作用、可在离线单测里加载。
 * 逻辑逐字取自 main.js：版本号一次运行只读一次、检查失败静默（离线是常态）、
 * 新增版本通过事件推送到渲染层并刷新标题栏标记。
 */

const {
  isValidVersion, normalizeVersion,
} = require('./version-scheme');
const {
  fetchLatestRelease, sanitizeReleaseUrl,
} = require('./update-check');
const { formatWindowTitle, DEFAULT_APP_NAME } = require('./window-title');

/**
 * @param {object} deps
 * @param {object} deps.app              Electron app
 * @param {object} deps.BrowserWindow    Electron BrowserWindow
 * @param {object} deps.shell            Electron shell
 * @param {object} deps.path             path 模块
 * @param {object} deps.fs               fs 模块
 * @param {object} deps.versionInfo      { APP_VERSION, GITHUB_OWNER, GITHUB_REPO }
 * @param {function} deps.getMainWindow  返回当前主窗口（可能 null）
 * @param {string} deps.updateChannel    IPC 推送通道名（'app-update'）
 */
function createUpdateRuntime({
  app, BrowserWindow, shell, path, fs, versionInfo, getMainWindow, updateChannel,
} = {}) {
  const info = versionInfo || {};
  const channel = updateChannel || 'app-update';
  let latestAppUpdate = null;
  let appUpdateCheckInflight = false;
  let windowAppName = DEFAULT_APP_NAME;
  let cachedAppVersion = null;
  // 不在工厂创建时调用 getMainWindow()：调用方可能在模块顶层创建工厂，此时主窗口
  // 变量尚未初始化（TDZ 会抛 ReferenceError）。窗口引用统一由 currentWindow() 现取。
  let mainWindow = null;

  /** 版本优先读包外 version.txt（发版脚本生成），否则用源码常量 */
  function readCurrentAppVersion() {
    const candidates = [];
    if (app && app.isPackaged && process.resourcesPath) {
      candidates.push(path.join(process.resourcesPath, 'version.txt'));
    }
    candidates.push(path.join(__dirname, 'version.txt'));
    for (const f of candidates) {
      try {
        if (!fs.existsSync(f)) continue;
        const v = String(fs.readFileSync(f, 'utf8')).trim();
        // 旧包残留的日期式版本号不合新规范，忽略它回退到源码常量
        if (isValidVersion(v)) return normalizeVersion(v);
      } catch (_) {}
    }
    return info.APP_VERSION;
  }

  /** 版本号一次运行只读一次：标题栏和新版本检查共用同一来源 */
  function getAppVersionCached() {
    if (cachedAppVersion === null) cachedAppVersion = readCurrentAppVersion();
    return cachedAppVersion;
  }

  function buildWindowTitle() {
    return formatWindowTitle({
      appName: windowAppName,
      version: getAppVersionCached(),
      hasUpdate: !!latestAppUpdate,
    });
  }

  function setWindowAppName(name) {
    if (typeof name === 'string' && name) windowAppName = name;
  }

  function setMainWindow(win) { mainWindow = win; }

  /** 窗口引用每次现取：main.js 在建窗/销毁时会重新赋值，缓存会指向已销毁的窗口 */
  function currentWindow() {
    if (typeof getMainWindow === 'function') {
      const win = getMainWindow();
      if (win !== undefined) return win;
    }
    return mainWindow;
  }

  function applyWindowTitle() {
    try {
      const win = currentWindow();
      if (win && !win.isDestroyed()) win.setTitle(buildWindowTitle());
    } catch (_) {}
  }

  function broadcastAppUpdate() {
    try {
      for (const win of BrowserWindow.getAllWindows()) {
        if (!win.isDestroyed()) win.webContents.send(channel, latestAppUpdate);
      }
    } catch (_) {}
    // 同一份检查结果也刷新标题栏上的「新版本可用」标记
    applyWindowTitle();
  }

  async function runAppUpdateCheck() {
    if (appUpdateCheckInflight) return latestAppUpdate;
    appUpdateCheckInflight = true;
    try {
      const r = await fetchLatestRelease({
        owner: info.GITHUB_OWNER,
        repo: info.GITHUB_REPO,
        currentVersion: getAppVersionCached(),
        timeoutMs: 5000,
      });
      if (r && r.ok && r.update) {
        latestAppUpdate = { ...r.update, currentVersion: getAppVersionCached() };
        broadcastAppUpdate();
      }
    } catch (_) {
      // 离线是常态，检查失败不提示
    } finally {
      appUpdateCheckInflight = false;
    }
    return latestAppUpdate;
  }

  function getAppUpdate() { return latestAppUpdate; }

  function getWindowTitleInfo() {
    return {
      title: buildWindowTitle(),
      version: getAppVersionCached(),
      hasUpdate: !!latestAppUpdate,
      updateTag: latestAppUpdate ? latestAppUpdate.tag : null,
    };
  }

  async function openAppUpdate() {
    const url = latestAppUpdate && sanitizeReleaseUrl(
      latestAppUpdate.url, info.GITHUB_OWNER, info.GITHUB_REPO);
    if (!url) return { ok: false, reason: '暂无可用的新版本' };
    try {
      await shell.openExternal(url);
      return { ok: true };
    } catch (e) {
      return { ok: false, reason: e.message || String(e) };
    }
  }

  return {
    readCurrentAppVersion, getAppVersionCached, buildWindowTitle, applyWindowTitle,
    setWindowAppName, setMainWindow, broadcastAppUpdate, runAppUpdateCheck,
    getAppUpdate, getWindowTitleInfo, openAppUpdate,
    get updateChannel() { return channel; },
  };
}

module.exports = { createUpdateRuntime };
