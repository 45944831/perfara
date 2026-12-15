'use strict';
/**
 * 主进程启动冒烟（离线）：用假的 electron 模块真实 require main.js。
 *
 * 背景（2026-12-15 真机批次发现）：main.js 顶层先调 createUpdateRuntime，而
 * main-update.js 工厂在创建时就调用了 getMainWindow() → 箭头函数读取尚未初始化
 * 的 `let mainWindow`（TDZ），打包后的 Perfara.exe 一启动就抛
 * "ReferenceError: mainWindow is not defined"。所有读源码的静态断言与渲染层 UI
 * 测试都发现不了，只有真正加载主进程入口才会暴露。
 *
 * 这里守两件事：
 *   1) createUpdateRuntime 创建时不调用 getMainWindow（窗口引用必须惰性读取）；
 *   2) main.js 在假 electron 下可完整加载，且关键 IPC handler 已注册、标题接口可用。
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const Module = require('module');

const ROOT = path.resolve(__dirname, '..', '..');
const APP = path.join(ROOT, '_client_src', 'app');

let pass = 0;
let fail = 0;
function check(name, cond, detail) {
  if (cond) { pass++; console.log('  PASS ' + name); }
  else { fail++; console.log('  FAIL ' + name + (detail === undefined ? '' : ' -> ' + JSON.stringify(detail))); }
}

// ── 1. 工厂创建时不得读取主窗口（惰性） ─────────────────────────────────────
const { createUpdateRuntime } = require(path.join(APP, 'src', 'main-update.js'));
let getterCalls = 0;
const rt = createUpdateRuntime({
  app: { isPackaged: false },
  BrowserWindow: { getAllWindows: () => [] },
  shell: { openExternal: async () => {} },
  path, fs,
  versionInfo: { APP_VERSION: '9.9', GITHUB_OWNER: 'o', GITHUB_REPO: 'r' },
  getMainWindow: () => { getterCalls++; return null; },
  updateChannel: 'app-update',
});
check('createUpdateRuntime 创建时不调用 getMainWindow', getterCalls === 0, getterCalls);
rt.applyWindowTitle();
check('applyWindowTitle 时按需读取主窗口', getterCalls >= 1, getterCalls);

// ── 2. main.js 在假 electron 下可完整加载 ───────────────────────────────────
const handlers = {};
const noop = () => {};
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-main-boot-'));
const fake = {
  app: {
    isPackaged: false,
    whenReady: () => new Promise(() => {}),
    on: noop, quit: noop, exit: noop,
    getPath: () => tmp,
    getAppPath: () => APP,
    setAppUserModelId: noop,
    requestSingleInstanceLock: () => true,
    commandLine: { appendSwitch: noop },
  },
  BrowserWindow: class {
    static getAllWindows() { return []; }
    static fromWebContents() { return null; }
    constructor() {
      this.webContents = { on: noop, send: noop, session: { webRequest: { onBeforeRequest: noop } } };
    }
    loadFile() {} on() {} once() {} isDestroyed() { return true; }
    show() {} focus() {} setTitle() {}
  },
  ipcMain: { handle: (n, fn) => { handlers[n] = fn; }, on: noop },
  dialog: { showOpenDialog: async () => ({ canceled: true }) },
  shell: { openExternal: noop, showItemInFolder: noop },
  Menu: { setApplicationMenu: noop, buildFromTemplate: () => ({}) },
  session: { defaultSession: { webRequest: { onBeforeRequest: noop } } },
  nativeTheme: { on: noop },
  screen: { getPrimaryDisplay: () => ({ workAreaSize: { width: 1280, height: 800 } }) },
};

const origLoad = Module._load;
let loadErr = null;
Module._load = function (request) {
  if (request === 'electron') return fake;
  return origLoad.apply(this, arguments);
};
try {
  require(path.join(APP, 'main.js'));
} catch (e) {
  loadErr = e;
}
Module._load = origLoad;

check('main.js 顶层加载不抛异常', loadErr === null, loadErr && (loadErr.stack || loadErr.message));
if (loadErr === null) {
  const need = ['get-app-update', 'get-window-title', 'open-app-update', 'weaknet-api', 'start-collect', 'stop-collect'];
  const missing = need.filter((n) => typeof handlers[n] !== 'function');
  check('关键 IPC handler 已注册', missing.length === 0, missing);
  check('IPC handler 数量完整', Object.keys(handlers).length >= 30, Object.keys(handlers).length);
  // IPC 来源守卫要求 file:// 且落在受信目录；用渲染页真实 URL 构造可信事件
  const trusted = {
    senderFrame: { url: require('url').pathToFileURL(path.join(APP, 'renderer', 'index.html')).href },
  };
  const titleInfo = handlers['get-window-title'](trusted);
  check('get-window-title 可调用并返回版本与标题',
    !!(titleInfo && typeof titleInfo.title === 'string' && titleInfo.title
      && typeof titleInfo.version === 'string' && titleInfo.version),
    titleInfo);
}

try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) {}
console.log(`\n结果: ${pass} PASS / ${fail} FAIL`);
process.exit(fail ? 1 : 0);
