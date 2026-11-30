'use strict';
/**
 * 导航限制单测（S-01）。
 *
 * 背景：IPC 来源守卫（ipc-guard.js）拦的是「谁在调 IPC」，它假定还有一层
 * 「窗口不会被导航到别处」的前提 —— 那层前提此前**根本不存在**：
 * 全仓检索 will-navigate / setWindowOpenHandler / will-attach-webview 零命中，
 * 只有 ipc-guard.js 的注释声称「与导航限制互补」。
 *
 * 覆盖三件事：
 *   ① isAllowedNavigation：白名单内的本地 file:// 放行，其余一律拒绝；
 *   ② installNavGuard：will-navigate 拦截、setWindowOpenHandler 一律 deny、
 *      will-attach-webview 阻止挂载；
 *   ③ bfcache 语义：pagehide(persisted=true) 不释放（与报告页 perf.html 对齐）。
 *
 * 不需要 Electron：用一个最小的 webContents 假对象即可。
 */
const path = require('path');
const APP = path.resolve(__dirname, '..', '..', '_client_src', 'app');
const G = require(path.join(APP, 'src', 'nav-guard.js'));

let pass = 0, fail = 0;
function check(name, cond, detail) {
  if (cond) { pass++; console.log('  PASS ' + name); }
  else { fail++; console.log('  FAIL ' + name + ' -> ' + JSON.stringify(detail)); }
}

const ROOT = process.platform === 'win32' ? 'C:\\app\\resources\\app.asar' : '/app/resources/app.asar';
const REPORTS = process.platform === 'win32' ? 'C:\\app\\resources\\reports' : '/app/resources/reports';
const fileUrl = (p) => 'file:///' + String(p).replace(/\\/g, '/');

console.log('\n[A] isAllowedNavigation 白名单');
const roots = [ROOT, REPORTS];
check('应用内页面放行', G.isAllowedNavigation(fileUrl(path.join(ROOT, 'renderer', 'index.html')), roots));
check('报告页放行', G.isAllowedNavigation(fileUrl(path.join(REPORTS, 'perf.html')), roots));
check('报告库放行', G.isAllowedNavigation(fileUrl(path.join(REPORTS, 'library.html')), roots));
check('history 子目录放行（报告页要读 history/）',
  G.isAllowedNavigation(fileUrl(path.join(REPORTS, 'history', 'index.js')), roots));
check('query/hash 不影响判定',
  G.isAllowedNavigation(fileUrl(path.join(REPORTS, 'perf.html')) + '?r=abc#top', roots));
check('白名单外本地文件拒绝',
  !G.isAllowedNavigation('file:///C:/Users/public/evil.html', roots));
check('同前缀兄弟目录拒绝',
  !G.isAllowedNavigation(fileUrl(ROOT + '2/x.html'), roots));
check('远程页面拒绝', !G.isAllowedNavigation('https://evil.example/x.html', roots));
check('javascript: 拒绝', !G.isAllowedNavigation('javascript:alert(1)', roots));
check('data: 拒绝', !G.isAllowedNavigation('data:text/html,<script>1</script>', roots));
check('about:blank 拒绝', !G.isAllowedNavigation('about:blank', roots));
check('空 URL 拒绝', !G.isAllowedNavigation('', roots));
check('空白名单拒绝', !G.isAllowedNavigation(fileUrl(path.join(ROOT, 'a.html')), []));

console.log('\n[B] 精确文件白名单');
const exact = [path.join(REPORTS, 'perf.html'), path.join(REPORTS, 'library.html')];
check('确切 HTML 放行', G.isAllowedNavigation(fileUrl(path.join(REPORTS, 'library.html')), exact));
check('同目录其他 HTML 拒绝',
  !G.isAllowedNavigation(fileUrl(path.join(REPORTS, 'evil.html')), exact));
check('history/index.js 拒绝（用户可写）',
  !G.isAllowedNavigation(fileUrl(path.join(REPORTS, 'history', 'index.js')), exact));

console.log('\n[C] installNavGuard 接线');
function makeWebContents() {
  const handlers = new Map();
  return {
    _handlers: handlers,
    on(ev, fn) { handlers.set(ev, fn); return this; },
    setWindowOpenHandler(fn) { this._openHandler = fn; return this; },
    emit(ev, ...args) {
      const fn = handlers.get(ev);
      if (!fn) throw new Error('没有注册 ' + ev);
      return fn(...args);
    },
  };
}

const wc = makeWebContents();
const res = G.installNavGuard(wc, roots);
check('安装返回 installed=true', res && res.installed === true, res);
check('will-navigate 已注册', wc._handlers.has('will-navigate'));
check('will-attach-webview 已注册', wc._handlers.has('will-attach-webview'));
check('setWindowOpenHandler 已设置', typeof wc._openHandler === 'function');

// will-navigate：白名单内不拦截
let prevented = false;
const evOk = { preventDefault() { prevented = true; } };
wc.emit('will-navigate', evOk, fileUrl(path.join(ROOT, 'renderer', 'pc.html')));
check('白名单内跳转不被拦截', prevented === false);

// will-navigate：白名单外必须拦截
wc.emit('will-navigate', evOk, 'https://evil.example/x.html');
check('白名单外跳转被拦截', prevented === true);

// will-navigate：javascript: 必须拦截
prevented = false;
wc.emit('will-navigate', evOk, 'javascript:alert(1)');
check('javascript: 跳转被拦截', prevented === true);

// window.open 一律 deny
const openRes = wc._openHandler({ url: 'https://evil.example/x.html' });
check('window.open 返回 deny', openRes && openRes.action === 'deny', openRes);

// webview 挂载被阻止
prevented = false;
wc.emit('will-attach-webview', evOk);
check('webview 挂载被阻止', prevented === true);

// 重复安装不叠加
const again = G.installNavGuard(wc, roots);
check('重复安装不叠加监听', again.installed === true && again.blocked === 0, again);

console.log('\n[D] 主进程接线（S-01：注释与实现必须一致）');
const fs = require('fs');
const mainJs = fs.readFileSync(path.join(APP, 'main.js'), 'utf8');
check('main.js 引入 nav-guard', mainJs.includes("require('./src/nav-guard')"));
check('main.js 主窗口装了导航限制',
  /installNavGuard\(mainWindow\.webContents/.test(mainJs));
check('main.js 报告库窗口装了导航限制',
  /installNavGuard\(libraryWin\.webContents/.test(mainJs));
check('主窗口装导航限制在 loadFile 之前',
  mainJs.indexOf('installNavGuard(mainWindow.webContents') < mainJs.indexOf('mainWindow.loadFile('));
const ipcGuard = fs.readFileSync(path.join(APP, 'src', 'ipc-guard.js'), 'utf8');
check('ipc-guard 注释指向真实存在的 nav-guard', ipcGuard.includes('src/nav-guard.js'));

console.log('\n[E] 报告页 bfcache 语义对齐（perf.html）');
const perfHtml = fs.readFileSync(
  path.resolve(__dirname, '..', 'collector', 'resources', 'reports', 'perf.html'), 'utf8');
check('perf.html pagehide 判 persisted', perfHtml.includes('e.persisted'));
check('perf.html pageshow 触发 resume', perfHtml.includes('chartMgr.resume()'));

console.log('\nRESULT: ' + pass + ' passed, ' + fail + ' failed');
process.exit(fail ? 1 : 0);
