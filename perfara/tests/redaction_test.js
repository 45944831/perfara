'use strict';
/**
 * 对外产物脱敏守卫（S-02）。
 *
 * 分享报告 / 对比报告 / 公开链接 / 内联 Excel 都是**要转发给第三方**的产物。
 * 此前四处脱敏各写各的：分享包只脱 deviceId+udid、对比包标题印真机型号与包名末段、
 * 内联 Excel 完全未脱敏、公开链接只清了 owner_uid —— 口径一路漂。
 *
 * 这里锁住：
 *   ① 客户端 redaction.js 的字段分组与占位符；
 *   ② 后端 redaction.py 的同款口径（由 tools/check_redaction_sync.py 交叉比对，
 *      本用例负责行为：真机型号/包名不得出现在脱敏结果里）；
 *   ③ 分享链路真的接上了脱敏（main.js / run-xlsx.js）。
 */
const path = require('path');
const fs = require('fs');
const APP = path.resolve(__dirname, '..', '..', '_client_src', 'app');
const R = require(path.join(APP, 'src', 'redaction.js'));

let pass = 0, fail = 0;
function check(name, cond, detail) {
  if (cond) { pass++; console.log('  PASS ' + name); }
  else { fail++; console.log('  FAIL ' + name + ' -> ' + JSON.stringify(detail)); }
}

const REAL_MODEL = 'TestModel-Android';
const REAL_PKG = 'com.vendor.secret.game';
const REAL_APP = '内部测试App';
const REAL_ID = 'TEST-UDID-0001';

console.log('\n[A] 设备对象脱敏');
const dev = R.redactDevice({
  brand: 'TestBrand', model: REAL_MODEL, name: REAL_MODEL,
  deviceId: REAL_ID, udid: REAL_ID,
  bundleId: REAL_PKG, appName: REAL_APP,
  category: 'android', osVersion: '13',
});
check('deviceId 被脱敏', dev.deviceId === R.REDACTED_ID, dev.deviceId);
check('udid 被脱敏', dev.udid === R.REDACTED_ID, dev.udid);
check('brand 被脱敏', dev.brand === 'Android 设备', dev.brand);
check('model 被脱敏', dev.model === 'Android 设备', dev.model);
check('name 被脱敏', dev.name === 'Android 设备', dev.name);
check('bundleId 被脱敏', dev.bundleId === R.REDACTED_PACKAGE, dev.bundleId);
check('appName 被脱敏', dev.appName === R.REDACTED_APP_NAME, dev.appName);
check('category 保留（平台不是身份信息）', dev.category === 'android', dev.category);
check('osVersion 保留', dev.osVersion === '13', dev.osVersion);
const dumped = JSON.stringify(dev);
check('脱敏结果里不再出现真机型号', dumped.indexOf(REAL_MODEL) < 0, dumped);
check('脱敏结果里不再出现真实包名', dumped.indexOf(REAL_PKG) < 0, dumped);
check('脱敏结果里不再出现应用名', dumped.indexOf(REAL_APP) < 0, dumped);
check('脱敏结果里不再出现设备 ID', dumped.indexOf(REAL_ID) < 0, dumped);

console.log('\n[B] 平台标签');
check('android → Android 设备', R.platformLabel('android') === 'Android 设备');
check('ios → iOS 设备', R.platformLabel('iOS') === 'iOS 设备');
check('pc → PC 设备', R.platformLabel('PC') === 'PC 设备');
check('未知平台 → 兜底标签', R.platformLabel('weird') === '未知设备');

console.log('\n[C] 分享 payload 脱敏');
const payload = {
  device: { name: REAL_MODEL, model: REAL_MODEL, bundleId: REAL_PKG, appName: REAL_APP, category: 'android' },
  perf: [{ timestamp: 1, fps: 30 }],
  tag: [[0, 1]],
};
const red = R.redactSharedPayload(payload);
check('原对象不被改', payload.device.name === REAL_MODEL, payload.device.name);
check('副本的 device 已脱敏', red.device.name === 'Android 设备', red.device.name);
check('perf 数组仍是同一个引用（浅拷贝）', red.perf === payload.perf);
check('副本 JSON 里没有真机型号', JSON.stringify(red).indexOf(REAL_MODEL) < 0);

console.log('\n[D] 文本级兜底（原始采样页可能混进设备身份）');
const secrets = R.collectDeviceSecrets({
  name: REAL_MODEL, model: REAL_MODEL, bundleId: REAL_PKG, appName: REAL_APP,
  category: 'android', deviceId: REAL_ID,
});
check('收集到多组替换规则', secrets.length >= 4, secrets.length);
const raw = '本拍由 ' + REAL_MODEL + ' 采集，应用 ' + REAL_PKG + '，uid ' + REAL_ID;
let scrubbed = raw;
for (const s of secrets) scrubbed = scrubbed.split(s.from).join(s.to);
check('替换后不含真机型号', scrubbed.indexOf(REAL_MODEL) < 0, scrubbed);
check('替换后不含真实包名', scrubbed.indexOf(REAL_PKG) < 0, scrubbed);
check('替换后不含设备 ID', scrubbed.indexOf(REAL_ID) < 0, scrubbed);
check('替换后仍保留其它文案', scrubbed.indexOf('本拍由') >= 0, scrubbed);

console.log('\n[E] 对比包元信息脱敏');
const reps = [
  { id: 'a', platform: 'android', deviceName: REAL_MODEL, app: REAL_PKG, createdAtLocal: '2026-11-27 10:00', samples: 100 },
  { id: 'b', platform: 'ios', deviceName: 'iPhone 15 Pro', app: REAL_PKG, createdAtLocal: '2026-11-27 11:00', samples: 200 },
];
const meta = R.buildRedactedCompareMeta(reps, (s) => String(s == null ? '' : s));
const metaTxt = JSON.stringify(meta);
check('标题不含真机型号', metaTxt.indexOf(REAL_MODEL) < 0, meta.title);
check('标题不含 iPhone 型号', metaTxt.indexOf('iPhone 15 Pro') < 0, meta.title);
check('副标题不含真实包名', metaTxt.indexOf(REAL_PKG) < 0, meta.sub);
check('副标题含占位包名', metaTxt.indexOf(R.REDACTED_PACKAGE) >= 0, meta.sub);
check('标题仍可读（含「对比报告」）', meta.title.indexOf('对比报告') >= 0, meta.title);

console.log('\n[F] 对比包文件名脱敏');
const part = R.compareNameDevicePart(reps);
check('文件名机型段不含真机型号', part.indexOf(REAL_MODEL) < 0, part);
check('文件名机型段不含 iPhone 型号', part.indexOf('iPhone 15 Pro') < 0, part);
check('文件名机型段是平台级标签', part.indexOf('Android') >= 0, part);

console.log('\n[G] 分享链路接线');
const mainJs = fs.readFileSync(path.join(APP, 'main.js'), 'utf8');
check('main.js 用脱敏后的 payload 内联', mainJs.includes('redactSharedPayload(payload)'));
check('main.js 内联 Excel 走脱敏重建', mainJs.includes('buildRedactedXlsxAsync'));
check('main.js 不再内联本地归档 Excel',
  !/fs\.readFileSync\(xlsxPath\)/.test(mainJs));
check('分享文件名不含机型', !/d\.name \|\| d\.model/.test(mainJs));
const runXlsx = fs.readFileSync(path.join(APP, 'src', 'run-xlsx.js'), 'utf8');
check('run-xlsx 提供脱敏 Excel 构建', runXlsx.includes('buildRedactedXlsx'));
check('run-xlsx 提供文本级兜底', runXlsx.includes('redactSheetValues'));

console.log('\n[H] 公开链接脱敏（后端）');
const backendRedaction = fs.readFileSync(
  path.resolve(__dirname, '..', 'backend', 'redaction.py'), 'utf8');
check('后端有 redact_public_detail', backendRedaction.includes('def redact_public_detail'));
const testsPy = fs.readFileSync(
  path.resolve(__dirname, '..', 'backend', 'routers', 'tests.py'), 'utf8');
check('公开链接走 redact_public_detail', testsPy.includes('redact_public_detail(out)'));
check('公开链接不再只清 owner_uid/para',
  !/out\.test\.owner_uid = None/.test(testsPy));

console.log('\nRESULT: ' + pass + ' passed, ' + fail + ' failed');
process.exit(fail ? 1 : 0);
