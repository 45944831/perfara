'use strict';
/**
 * 核心纯模块的行为测试（2026-11-26 补齐覆盖缺口）。
 * machine-uid / trial-session 此前在测试目录零引用，只能靠端到端间接覆盖。
 */
const path = require('path');
const APP = path.resolve(__dirname, '..', '..', '_client_src', 'app');
const MU = require(path.join(APP, 'src', 'machine-uid.js'));
const TS = require(path.join(APP, 'src', 'trial-session.js'));

let pass = 0, fail = 0;
function check(name, cond, detail) {
  if (cond) { pass++; console.log('  PASS ' + name); }
  else { fail++; console.log('  FAIL ' + name + ' -> ' + JSON.stringify(detail)); }
}

console.log('\n[A] machine-uid');
const uid = MU.getMachineUid();
check('UID 是 64 位十六进制', /^[0-9a-f]{64}$/.test(uid), uid);
check('同一进程内稳定', MU.getMachineUid() === uid, uid);

console.log('\n[B] trial-session');
let activated = false;
let trialSec = 20;
let intervalCb = null;
let cleared = 0;
const store = {
  isServerTrialDisabled: () => false,
  getActivationState: () => ({ activated }),
};
const readCfg = () => ({ unactivatedTrialSec: trialSec });
const originalInterval = global.setInterval;
const originalClear = global.clearInterval;
global.setInterval = (fn, ms) => { intervalCb = fn; return { fake: true, ms }; };
global.clearInterval = () => { cleared++; };

try {
  TS.resetSession();
  check('首次可用：返回剩余秒数', TS.canStartCollect({}, () => 'uid', store, readCfg).remainingSec === 20,
    TS.canStartCollect({}, () => 'uid', store, readCfg));

  const events = [];
  TS.onCollectStarted({}, () => 'uid', store, readCfg, (name, p) => events.push([name, p]));
  check('启动后注册了 10 秒定时器', typeof intervalCb === 'function' && intervalCb !== null);
  intervalCb();
  intervalCb();
  check('两次扣减后剩余 0', events.length === 3 && events[1][1].remainingSec === 0, events);
  check('耗尽后发送 exhausted 并清定时器',
    events[2][0] === 'trial-budget-exhausted' && cleared >= 1, events);
  check('耗尽后禁止开始采集', TS.canStartCollect({}, () => 'uid', store, readCfg).ok === false);

  TS.resetSession();
  TS.onCollectStarted({}, () => 'uid', store, readCfg, () => {});
  const clearedBefore = cleared;
  TS.onCollectStopped();
  check('未耗尽时停止采集会清定时器', cleared > clearedBefore, cleared);

  trialSec = 30;
  TS.resetSession();
  check('resetSession 后按新配置重新初始化',
    TS.canStartCollect({}, () => 'uid', store, readCfg).remainingSec === 30,
    TS.canStartCollect({}, () => 'uid', store, readCfg));

  activated = true;
  TS.resetSession();
  const st = TS.getBudgetState({}, () => 'uid', store, readCfg);
  check('已激活时 remainingSec 为 null', st.activated === true && st.remainingSec === null, st);
  check('已激活时开始采集放行', TS.canStartCollect({}, () => 'uid', store, readCfg).ok === true);
} finally {
  global.setInterval = originalInterval;
  global.clearInterval = originalClear;
  TS.onCollectStopped();
  TS.resetSession();
}

console.log(`\n===== 结果: ${pass} PASS / ${fail} FAIL =====`);
process.exit(fail ? 1 : 0);
