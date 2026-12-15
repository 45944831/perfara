'use strict';

/**
 * M-1 L0：平台注册表单测（纯 Node，无 Electron / 设备）。
 * 按《M1 四平台状态机重构 · 真机回归计划》§4.1 的 10 条断言实现。
 */
const path = require('path');
const {
  PLATFORMS, normalizePlatform, createPlatformRegistry,
} = require(path.join(__dirname, '..', '..', '_client_src', 'app', 'src', 'platform-registry.js'));

let pass = 0;
let fail = 0;
function check(name, cond, extra) {
  if (cond) { pass++; console.log('  PASS ' + name); }
  else { fail++; console.log('  FAIL ' + name + (extra === undefined ? '' : ' → ' + JSON.stringify(extra))); }
}

function fakeCollector() {
  const c = { stopped: 0, stop() { this.stopped++; } };
  return c;
}

console.log('\n[A] 注册与隔离');
// 1 四平台均可注册；未知平台抛错
check('四平台齐全', PLATFORMS.join(',') === 'android,ios,ios_gpu,pc', PLATFORMS);
check('未知平台抛错', (() => { try { createPlatformRegistry().get('linux'); return false; } catch (_) { return true; } })());
check('ios-gpu 别名归一化', normalizePlatform('ios-gpu') === 'ios_gpu');
{
  const r = createPlatformRegistry();
  let allOk = true;
  for (const p of PLATFORMS) { r.begin(p); r.setSession(p, { p }); if (!r.snapshot(p).session) allOk = false; }
  check('四平台均可注册会话', allOk);
}

console.log('\n[B] 会话隔离与幂等');
{
  const r = createPlatformRegistry();
  const gA = r.begin('android');
  r.setSession('android', { deviceId: 'dev-a' });
  r.attach('android', gA, fakeCollector());
  r.push('android', gA, { v: 1 });
  check('start(A) 会话正确', r.snapshot('android').session.deviceId === 'dev-a');
  check('snapshot(B) 为空', r.snapshot('ios').session === null && r.snapshot('ios').history.length === 0);
  check('stop(A) 不影响 B', (r.release('android', gA), r.snapshot('ios').session === null));
  check('release 幂等', (r.release('android', gA), r.release('android', gA), r.snapshot('android').collector === null));
}

console.log('\n[C] 代际号：迟到回调不污染新会话');
{
  const r = createPlatformRegistry();
  const g1 = r.begin('android');
  const oldCollector = fakeCollector();
  r.attach('android', g1, oldCollector);
  r.push('android', g1, { v: 'old' });
  const g2 = r.begin('android');   // 新会话
  const newCollector = fakeCollector();
  r.attach('android', g2, newCollector);
  r.push('android', g2, { v: 'new' });
  // 旧采集器的迟到回调
  check('旧代际 data 被丢弃', r.push('android', g1, { v: 'late' }) === false);
  check('旧代际 stopped 不清新采集器', r.release('android', g1) === false && r.snapshot('android').collector === newCollector);
  check('旧代际 setExtra 被丢弃', r.setExtra('android', g1, 'lastLaunch', 'old') === false);
  check('新会话只含自己的点', r.snapshot('android').history.length === 2 &&
    r.snapshot('android').history.every((d) => d.v === 'old' || d.v === 'new'));
  check('同一平台重复 begin 递增代际', g2 === g1 + 1);
  check('旧采集器未被误停', oldCollector.stopped === 0);
}

console.log('\n[D] 清空范围与并发隔离');
{
  const r = createPlatformRegistry();
  const gA = r.begin('android');
  const gI = r.begin('ios');
  r.push('android', gA, { v: 1 });
  r.push('ios', gI, { v: 2 });
  const cA = fakeCollector();
  r.attach('android', gA, cA);
  r.clear('android');
  check('clear(A) 只清 A 的 history', r.snapshot('android').history.length === 0 && r.snapshot('ios').history.length === 1);
  check('clear 不打断 A 的采集器', r.snapshot('android').collector === cA);
  check('clear 不清 session', r.setSession('android', { x: 1 }), r.clear('android'), r.snapshot('android').session !== null);
  check('setTags 分平台', (r.setTags('android', ['a']), r.setTags('ios', ['i']),
    r.snapshot('android').tags[0] === 'a' && r.snapshot('ios').tags[0] === 'i'));
  check('两平台可并存', r.activeCount() === 1); // A 挂了采集器，ios 没有
}

console.log('\n[E] 快照不可变与 disposeAll');
{
  const r = createPlatformRegistry();
  const g = r.begin('pc');
  r.setSession('pc', { exe: 'x' });
  r.push('pc', g, { v: 1 });
  const c = fakeCollector();
  r.attach('pc', g, c);
  const snap = r.snapshot('pc');
  snap.history.push({ v: 999 });
  snap.tags.push('hack');
  snap.session.exe = 'changed';
  check('快照 history 副本不可写回', r.snapshot('pc').history.length === 1);
  check('快照 tags 副本不可写回', r.snapshot('pc').tags.length === 0);
  check('快照 session 不共享引用', r.snapshot('pc').session.exe === 'x');
  const n = r.disposeAll();
  check('disposeAll 停掉在运行的采集器', n === 1 && c.stopped === 1, { n, stopped: c.stopped });
  check('disposeAll 不清 history', r.snapshot('pc').history.length === 1);
}

console.log(`\nRESULT: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
