'use strict';
/**
 * 打包态 asar 真实接线验证（本轮新增，深度/强度增强）。
 *
 * 现有 check_asar_sync 只比对「源码 ↔ asar 内容一致」，但一致性不代表接线生效——
 * 若有人把 main.js 的 registry 调用删了却同步重打 asar，一致性守卫仍绿。
 * 本测试直接解析**本地验证包解出的 app.asar**，提取包内 main.js / platform-registry.js，
 * 断言打包态产物真实 require + 调用 registry、四平台 handler 齐全、旧状态变量清零。
 *
 * 有本地包时严格断言；无包时 SKIP（clean checkout / CI 未产出包属预期），
 * 与项目其他「缺资源 SKIP」用例同惯例，不谎报 PASS。
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..', '..', '..');
// 优先从本轮本地包解出目录读，其次回退到工作区部署的 asar。
const CANDIDATES = [
  process.env.PERFARA_ASAR,
  'C:/Users/user/AppData/Local/Temp/perfara_local_20261215/collector/resources/app.asar',
  path.join(ROOT, 'perfara', 'collector', 'resources', 'app.asar'),
].filter(Boolean);
const ASAR = CANDIDATES.find(p => { try { return fs.existsSync(p); } catch (_) { return false; } });

let pass = 0, fail = 0;
const check = (name, ok, extra) => {
  if (ok) { pass++; console.log('PASS  ' + name); }
  else { fail++; console.log('FAIL  ' + name + (extra !== undefined ? '  | ' + JSON.stringify(extra) : '')); }
};

/** 解析 Electron asar：返回 { relPath: Buffer } */
function readAsar(file) {
  const buf = fs.readFileSync(file);
  // header: 4B size-of-pickle-size | 4B pickle-size | 4B header-string-size | 4B ... | JSON
  const headerSize = buf.readUInt32LE(12);
  const header = JSON.parse(buf.slice(16, 16 + headerSize).toString('utf8'));
  // 数据基址 = 8 + pickle-size(field @4)
  const base = 8 + buf.readUInt32LE(4);
  const out = {};
  function walk(node, prefix) {
    for (const [name, info] of Object.entries(node.files || {})) {
      const rel = (prefix + '/' + name).replace(/^\//, '');
      if (info.files) walk(info, rel);
      else out[rel] = buf.slice(base + Number(info.offset), base + Number(info.offset) + Number(info.size));
    }
  }
  walk(header, '');
  return out;
}

if (!ASAR) {
  console.log('SKIP 打包态接线验证：未找到 app.asar（本地包未解出 / CI 未构建）');
  console.log('\nRESULT: 0 passed, 0 failed (SKIP)');
  process.exit(0);
}

console.log('asar: ' + ASAR);
const files = readAsar(ASAR);
const mainBuf = files['main.js'];
const regBuf = files['src/platform-registry.js'];
check('包内含 main.js', !!mainBuf);
check('包内含 src/platform-registry.js', !!regBuf);
if (!mainBuf || !regBuf) {
  console.log(`\nRESULT: ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}
const main = mainBuf.toString('utf8');
const reg = regBuf.toString('utf8');

// 真实接线（不是死模块）
check('打包态 main.js 真实 require platform-registry',
  /require\(['"]\.\/src\/platform-registry['"]\)/.test(main));
check('打包态 main.js 真实调用 createPlatformRegistry', /createPlatformRegistry\(/.test(main));
check('打包态 main.js 真实调用 registry 方法',
  /platformRegistry\.(begin|attach|push|release|clear|setTags|setSession|setExtra|disposeAll|snapshot)\(/.test(main));
check('打包态 registry 实现含代际保护（generation）', /generation/.test(reg));

// 四平台 IPC handler 齐全（打包态）
// Android 是历史命名（无前缀），iOS/iOS-GPU/PC 带平台前缀——与 preload.js 通道一致。
const channels = ['start-collect', 'stop-collect', 'ios-start-collect',
  'ios-stop-collect', 'ios-gpu-start-collect', 'ios-gpu-stop-collect',
  'pc-start-collect', 'pc-stop-collect'];
for (const ch of channels) {
  check(`打包态 handler 存在: ${ch}`, main.includes(`'${ch}'`));
}

// 旧模块级状态变量清零（打包态）
const legacy = ['androidSession', 'iosSession', 'iosGpuSession', 'pcSession',
  'androidTags', 'iosTags', 'iosGpuTags', 'pcTags'];
const leftover = legacy.filter(v => new RegExp('\\b' + v + '\\b').test(main));
check('打包态 main.js 无旧 session/tags 变量', leftover.length === 0, leftover);

console.log(`\nRESULT: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
