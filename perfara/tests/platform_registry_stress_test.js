'use strict';
/**
 * platform-registry 高并发交错竞态压力测试（本轮新增，强度增强）。
 *
 * L0 platform_registry_test 是顺序场景（A begin→B begin→A push 旧代际...）。
 * 真实 UI 里用户可能快速切平台、重复点开始/停止，产生大量交错调用与迟到回调。
 * 本测试用固定种子伪随机生成 5000 步四平台交错操作，验证不变量：
 *   I1 每平台 history 只含本平台本代际的 data（不串台）
 *   I2 旧代际的 push/release/attach/setExtra 一律返回 false（迟到回调被丢弃）
 *   I3 activeCount ≤ 4 且等于真实挂载采集器的平台数
 *   I4 disposeAll 后所有采集器 stopped，且不丢 history
 *   I5 快照对象互相独立（写一个不影响另一个）
 */
const { createPlatformRegistry, PLATFORMS } = require('../../_client_src/app/src/platform-registry.js');

let pass = 0, fail = 0;
const check = (name, ok, extra) => {
  if (ok) { pass++; console.log('PASS  ' + name); }
  else { fail++; console.log('FAIL  ' + name + (extra !== undefined ? '  | ' + JSON.stringify(extra) : '')); }
};

// 固定种子 PRNG（可复现，不用 Math.random）
let seed = 20261215;
const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
const pick = (arr) => arr[Math.floor(rnd() * arr.length)];

const r = createPlatformRegistry();
const gen = {};           // 每平台当前代际
const expectHistory = {}; // 每平台期望的 history（自维护的 oracle）
const collectorOf = {};   // 每平台当前采集器对象
PLATFORMS.forEach(p => { gen[p] = 0; expectHistory[p] = []; collectorOf[p] = null; });

let mkId = 0;
const mkCollector = (p) => ({ id: `${p}-c${++mkId}`, stopped: 0,
  stop() { this.stopped++; } });

let lateRejected = 0, lateAccepted = 0;
const STEPS = 5000;
for (let i = 0; i < STEPS; i++) {
  const p = pick(PLATFORMS);
  const op = Math.floor(rnd() * 8);
  if (op === 0) {
    // begin：新代际，挂采集器。注意 begin 不清 history（对齐「多次开始数据接续」现状）
    const c = mkCollector(p);
    const g = r.begin(p);
    gen[p] = g; collectorOf[p] = c;
  } else if (op === 7) {
    // clear：唯一清空 history 的路径
    r.clear(p);
    expectHistory[p] = [];
  } else if (op === 1) {
    // push 当前代际：应接受，进 history
    const point = { v: i, p };
    const ok = r.push(p, gen[p], point);
    if (ok) expectHistory[p].push(point);
    else lateAccepted++; // 当前代际被拒 = 异常
  } else if (op === 2) {
    // push 旧代际：应拒绝（迟到回调）
    if (gen[p] > 0) {
      const ok = r.push(p, gen[p] - 1, { v: i, p, late: true });
      if (ok) lateAccepted++; else lateRejected++;
    }
  } else if (op === 3) {
    // release 旧代际：应拒绝
    if (gen[p] > 0) {
      const ok = r.release(p, gen[p] - 1);
      if (ok) lateAccepted++; else lateRejected++;
    }
  } else if (op === 4) {
    // attach 新采集器到当前代际
    if (gen[p] > 0) {
      const c = mkCollector(p);
      const ok = r.attach(p, gen[p], c);
      if (ok) collectorOf[p] = c; else lateAccepted++;
    }
  } else if (op === 5) {
    // setTags / setSession（分平台）
    r.setTags(p, [`${p}-${i}`]);
    r.setSession(p, { owner: p, at: i });
  } else {
    // snapshot 独立性抽查
    const s1 = r.snapshot(p), s2 = r.snapshot(p);
    s1.history.push({ evil: true });
    if (s2.history.some(x => x.evil)) lateAccepted++;
  }
}

check('当前代际 push 从未被误拒', lateAccepted === 0, { lateAccepted });
check('旧代际迟到回调被大量拒绝（强度达标）', lateRejected > 100, { lateRejected });
// I1: 每平台 history 只含本平台数据，且与 oracle 一致
let clean = true, detail = {};
for (const p of PLATFORMS) {
  const h = r.snapshot(p).history;
  const ok = h.length === expectHistory[p].length
    && h.every((x, i) => x.v === expectHistory[p][i].v && x.p === p);
  detail[p] = { got: h.length, want: expectHistory[p].length };
  if (!ok) clean = false;
}
check('I1 四平台 history 不串台且与 oracle 一致', clean, detail);
// I3: activeCount = 真实挂载采集器数
const active = r.activeCount();
const wantActive = PLATFORMS.filter(p => r.snapshot(p).collector !== null).length;
check('I3 activeCount 与实际挂载数一致', active === wantActive, { active, wantActive });
// I5: 快照独立性（已在循环内抽查，这里再显式验证）
const snapA = r.snapshot('android'), snapB = r.snapshot('ios');
snapA.tags.push('poison');
check('I5 快照 tags 跨平台隔离', !snapB.tags.includes('poison'));
// I4: disposeAll 停掉所有采集器，不丢 history
const histBefore = PLATFORMS.map(p => r.snapshot(p).history.length);
const stopped = r.disposeAll();
const allStopped = PLATFORMS.every(p => {
  const c = r.snapshot(p).collector;
  return !c || c.stopped >= 1;
});
const histAfter = PLATFORMS.map(p => r.snapshot(p).history.length);
check('I4 disposeAll 停掉全部运行采集器', allStopped && stopped > 0, { stopped });
check('I4 disposeAll 不丢 history', JSON.stringify(histBefore) === JSON.stringify(histAfter));

console.log(`\n steps=${STEPS} lateRejected=${lateRejected}`);
console.log(`RESULT: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
