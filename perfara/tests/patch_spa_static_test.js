'use strict';
/**
 * SPA patch 脚本静态守卫（Q-3）。
 *
 * 背景：dist 不入库、CI 无法重建 SPA，patch 脚本本身却入库了。
 * 如果有人改了 patch 但忘了更新 build-info.json 的 sha256，构建时会静默用旧产物，
 * 「patch 已改、包里没生效」很难发现。本用例不执行 patch（没有 dist），只做两件事：
 *   ① 逐文件比对 sha256 / bytes 与 build-info.json 记录值；
 *   ② 校验 metric-config patch 的关键结构（组映射、chart/card id 映射非空、幂等 MARK）。
 *
 * 零第三方依赖、确定性、可在干净 checkout 跑。
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const FRONTEND = path.resolve(__dirname, '..', 'frontend');
const INFO = JSON.parse(fs.readFileSync(path.join(FRONTEND, 'build-info.json'), 'utf8'));

let pass = 0, fail = 0;
function check(name, cond, detail) {
  if (cond) { pass++; console.log('  PASS ' + name); }
  else { fail++; console.log('  FAIL ' + name + (detail ? ' -> ' + detail : '')); }
}

console.log('=== SPA patch 静态守卫 ===');
check('build-info schema=1', INFO.schema === 1);
check('记录 patch 应用顺序', Array.isArray(INFO.patch_application_order)
  && INFO.patch_application_order.length === 4);

for (const rec of INFO.patches || []) {
  const p = path.join(FRONTEND, rec.file);
  if (!fs.existsSync(p)) {
    check('patch 存在: ' + rec.file, false);
    continue;
  }
  const buf = fs.readFileSync(p);
  const sha = crypto.createHash('sha256').update(buf).digest('hex');
  check('sha256 匹配: ' + rec.file, sha === rec.sha256, sha + ' != ' + rec.sha256);
  check('bytes 匹配: ' + rec.file, buf.length === rec.bytes,
    buf.length + ' != ' + rec.bytes);
}

const mcPath = path.join(FRONTEND, 'patch-spa-metric-config.js');
if (fs.existsSync(mcPath)) {
  const src = fs.readFileSync(mcPath, 'utf8');
  check('metric-config patch 有幂等 MARK', /perfara-metric-config-patch-v1/.test(src));
  check('metric-config patch 含 10 组映射',
    /BG=\{[^}]*cpu:[^}]*mem:[^}]*fps:[^}]*net:[^}]*gpu:[^}]*temp:[^}]*battery:[^}]*disk:[^}]*events:[^}]*proc:/s.test(src));
  check('metric-config patch 隐藏 chart-wrap', /chart-cpu/.test(src) && /parentElement\.style\.display="none"/.test(src));
  check('metric-config patch 隐藏指标卡', /card-fps/.test(src) && /kk\.style\.display="none"/.test(src));
  check('metric-config patch 处理 Compare/Trend bundle',
    /Compare-/.test(src) && /Trend-/.test(src));
}

console.log('\n结果: ' + pass + ' PASS / ' + fail + ' FAIL');
process.exit(fail ? 1 : 0);
