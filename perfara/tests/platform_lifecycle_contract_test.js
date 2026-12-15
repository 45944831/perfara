'use strict';

/**
 * M-1 L0 静态契约：四平台生命周期通道齐全 + registry 真实接入 + E 阶段旧变量清理。
 *
 * 分阶段说明：M-1 分 A→E 五阶段落地。E 阶段（接线 + 旧变量清理）已完成，
 * 故 E 阶段断言默认开启；设置 PERFARA_M1_WIRED=0 可临时关闭（仅供回滚期调试）。
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..', '..');
const APP = path.join(ROOT, '_client_src', 'app');
const mainSrc = fs.readFileSync(path.join(APP, 'main.js'), 'utf8');
const preloadSrc = fs.readFileSync(path.join(APP, 'preload.js'), 'utf8');
const registrySrc = fs.readFileSync(path.join(APP, 'src', 'platform-registry.js'), 'utf8');

// E 阶段已完成，默认强制；仅回滚期用 PERFARA_M1_WIRED=0 临时关闭。
const REGISTRY_WIRED = process.env.PERFARA_M1_WIRED !== '0';

let pass = 0;
let fail = 0;
function check(name, cond, extra) {
  if (cond) { pass++; console.log('  PASS ' + name); }
  else { fail++; console.log('  FAIL ' + name + (extra === undefined ? '' : ' → ' + JSON.stringify(extra))); }
}

console.log('\n[A] 四平台生命周期通道（按 preload.js 实际名字）');
const CHANNELS = {
  android: ['start-collect', 'stop-collect', 'export-data', 'android-clear-history'],
  ios: ['ios-start-collect', 'ios-stop-collect', 'ios-export-data', 'ios-clear-history'],
  ios_gpu: ['ios-gpu-start-collect', 'ios-gpu-stop-collect', 'ios-gpu-export-data', 'ios-gpu-clear-history'],
  pc: ['pc-start-collect', 'pc-stop-collect', 'export-pc-data', 'pc-clear-history'],
};
for (const [platform, channels] of Object.entries(CHANNELS)) {
  for (const ch of channels) {
    check(`${platform}: preload 暴露 ${ch}`,
      preloadSrc.includes(ch) && mainSrc.includes("ipcMain.handle('" + ch + "'"));
  }
}

console.log('\n[B] handler 数与 registry 模块');
const handlerCount = (mainSrc.match(/ipcMain\.handle\(/g) || []).length;
check('ipc-main handler 数 ≥58', handlerCount >= 58, handlerCount);
check('platform-registry.js 存在', fs.existsSync(path.join(APP, 'src', 'platform-registry.js')));
check('registry 导出 createPlatformRegistry', /createPlatformRegistry/.test(registrySrc));

console.log('\n[C] 行为保持约束');
check('weaknet 归属仍由 main.js 控制', /startWeaknetTracking\(/.test(mainSrc) && /stopWeaknetTracking\(/.test(mainSrc));
check('四平台 category 映射存在', ['android', 'ios', 'ios_gpu', 'pc']
  .every((c) => mainSrc.includes("'" + c + "'")));

console.log('\n[D] E 阶段：旧状态变量清理（PERFARA_M1_WIRED=1 时强制）');
if (REGISTRY_WIRED) {
  const legacy = ['androidSession', 'iosSession', 'iosGpuSession', 'pcSession',
    'androidTags', 'iosTags', 'iosGpuTags', 'pcTags',
    'iosGpuHistory', 'pcPerfHistory', 'iosPerfHistory', 'androidLastLaunch'];
  const left = legacy.filter((name) => new RegExp('\\b' + name + '\\b').test(mainSrc));
  check('main.js 不再出现旧 session 变量', left.length === 0, left);
  check('main.js 真实 require platform-registry', /require\(['"]\.\/src\/platform-registry['"]\)/.test(mainSrc));
  check('main.js 真实调用 registry 方法', /\bcreatePlatformRegistry\(/.test(mainSrc) &&
    /\.(begin|attach|push|release|clear|setTags|snapshot)\(/.test(mainSrc));
} else {
  console.log('  SKIP 旧变量清理检查（PERFARA_M1_WIRED=0，仅回滚期）');
}

console.log(`\nRESULT: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
