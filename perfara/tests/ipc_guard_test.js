'use strict';
/**
 * IPC 来源守卫单测（P2-7）。
 *
 * 覆盖三件事：
 *   ① file:// → 本地路径的还原（大小写盘符、百分号编码、query/hash、非 file 协议）；
 *   ② 目录白名单判定（含「同前缀兄弟目录」这种经典绕过）；
 *   ③ installIpcGuard 包装后的 handle/on 是否真的拒绝外部页面、放行应用自己的页面。
 *
 * 不需要 Electron：用一个最小的 ipcMain 假对象即可。
 */
const path = require('path');
const APP = path.resolve(__dirname, '..', '..', '_client_src', 'app');
const G = require(path.join(APP, 'src', 'ipc-guard.js'));

let pass = 0, fail = 0;
function check(name, cond, detail) {
  if (cond) { pass++; console.log('  PASS ' + name); }
  else { fail++; console.log('  FAIL ' + name + ' -> ' + JSON.stringify(detail)); }
}

const ROOT = process.platform === 'win32' ? 'C:\\app\\resources\\app.asar' : '/app/resources/app.asar';
const REPORTS = process.platform === 'win32' ? 'C:\\app\\resources\\reports' : '/app/resources/reports';
const fileUrl = (p) => 'file:///' + String(p).replace(/\\/g, '/');
const ev = (url) => ({ senderFrame: { url } });

console.log('\n[A] file:// → 本地路径');
const p1 = G.fileUrlToPath(fileUrl(path.join(ROOT, 'renderer', 'index.html')));
check('普通 file URL 还原为路径', p1 && p1.replace(/\\/g, '/').toLowerCase()
  === path.join(ROOT, 'renderer', 'index.html').replace(/\\/g, '/').toLowerCase(), p1);
const p2 = G.fileUrlToPath('file:///C:/a/b%20c/report.html?id=12#top');
check('百分号编码 + query + hash 被正确处理',
  p2 && p2.replace(/\\/g, '/').toLowerCase() === 'c:/a/b c/report.html', p2);
check('http 协议返回 null', G.fileUrlToPath('http://evil.example/x.html') === null);
check('javascript: 返回 null', G.fileUrlToPath('javascript:alert(1)') === null);
check('about:blank 返回 null', G.fileUrlToPath('about:blank') === null);
check('坏编码返回 null', G.fileUrlToPath('file:///C:/a/%E0%A4%A') === null);
check('空值返回 null', G.fileUrlToPath(null) === null && G.fileUrlToPath(undefined) === null);

console.log('\n[B] 目录白名单');
check('同目录内放行', G.isInside(path.join(ROOT, 'renderer', 'index.html'), ROOT));
check('目录本身放行', G.isInside(ROOT, ROOT));
check('同前缀兄弟目录拒绝（app.asar2）', !G.isInside(ROOT + '2\\x.js', ROOT));
check('上级目录拒绝', !G.isInside(path.join(ROOT, '..', 'secret.txt'), ROOT));
check('空值拒绝', !G.isInside('', ROOT) && !G.isInside(ROOT, ''));

console.log('\n[C] isTrustedSender');
const roots = [ROOT, REPORTS];
check('应用页面放行', G.isTrustedSender(ev(fileUrl(path.join(ROOT, 'renderer', 'index.html'))), roots));
check('报告页面放行', G.isTrustedSender(ev(fileUrl(path.join(REPORTS, 'library.html'))), roots));
check('白名单外文件拒绝', !G.isTrustedSender(ev('file:///C:/Users/public/evil.html'), roots));
check('远程页面拒绝', !G.isTrustedSender(ev('https://evil.example/x.html'), roots));
check('senderFrame 为 null 拒绝', !G.isTrustedSender({ senderFrame: null }, roots));
check('空事件拒绝', !G.isTrustedSender(null, roots));
check('空白名单拒绝', !G.isTrustedSender(ev(fileUrl(path.join(ROOT, 'a.html'))), []));
check('白名单含 undefined 不误放行', !G.isTrustedSender(ev('file:///C:/x/a.html'), [undefined, null]));

// S-01：报告目录只放行确切 HTML，history/*.js（用户可写）不得凭目录白名单拿到 IPC
const exact = [path.join(REPORTS, 'perf.html'), path.join(REPORTS, 'library.html')];
check('确切 HTML 放行', G.isTrustedSender(ev(fileUrl(path.join(REPORTS, 'library.html'))), exact));
check('同目录其他 HTML 拒绝', !G.isTrustedSender(ev(fileUrl(path.join(REPORTS, 'evil.html'))), exact));
check('history/index.js 拒绝（用户可写）',
  !G.isTrustedSender(ev(fileUrl(path.join(REPORTS, 'history', 'index.js'))), exact));
check('query/hash 不影响精确匹配',
  G.isTrustedSender(ev(fileUrl(path.join(REPORTS, 'perf.html')) + '?r=abc#top'), exact));

console.log('\n[D] installIpcGuard');
function makeIpcMain() {
  const handlers = new Map();
  const listeners = new Map();
  return {
    handle(ch, fn) { handlers.set(ch, fn); },
    on(ch, fn) { listeners.set(ch, fn); },
    _handlers: handlers,
    _listeners: listeners,
  };
}
const ipc = makeIpcMain();
check('首次安装成功', G.installIpcGuard(ipc, [ROOT, REPORTS]) === true);
check('重复安装返回 false', G.installIpcGuard(ipc, [ROOT]) === false);

let called = 0;
ipc.handle('collect-start', (_e, arg) => { called++; return { ok: true, echo: arg }; });
const good = ipc._handlers.get('collect-start')(ev(fileUrl(path.join(ROOT, 'renderer', 'index.html'))), 'X');
check('可信来源调用到原 handler', called === 1 && good && good.ok === true && good.echo === 'X', good);

const bad = ipc._handlers.get('collect-start')(ev('https://evil.example/x.html'), 'X');
check('不可信来源被拒绝且不执行原 handler',
  called === 1 && bad && bad.ok === false && bad.error === 'untrusted sender', bad);

ipc.handle('get-version', () => { called++; return { ok: true }; });
const noFrame = ipc._handlers.get('get-version')({ senderFrame: null });
check('帧已销毁时 handler 不执行', called === 1 && noFrame && noFrame.ok === false, noFrame);

let onCalls = 0;
ipc.on('log-line', () => { onCalls++; });
ipc._listeners.get('log-line')(ev('file:///C:/Users/public/evil.html'));
check('ipcMain.on 同样过滤不可信来源', onCalls === 0, onCalls);
ipc._listeners.get('log-line')(ev(fileUrl(path.join(ROOT, 'renderer', 'index.html'))));
check('ipcMain.on 放行可信来源', onCalls === 1, onCalls);

// 白名单用函数延迟求值时，每次调用都重新取（app.isPackaged 之后才准）
const ipc2 = makeIpcMain();
let rootsNow = [];
G.installIpcGuard(ipc2, () => rootsNow);
let hit2 = 0;
ipc2.handle('x', () => { hit2++; return { ok: true }; });
check('函数白名单为空时拒绝', ipc2._handlers.get('x')(ev(fileUrl(path.join(ROOT, 'a.html')))).ok === false && hit2 === 0);
rootsNow = [ROOT];
check('函数白名单更新后放行', ipc2._handlers.get('x')(ev(fileUrl(path.join(ROOT, 'a.html')))).ok === true && hit2 === 1);

console.log(`\n===== 结果: ${pass} PASS / ${fail} FAIL =====`);
process.exit(fail ? 1 : 0);
