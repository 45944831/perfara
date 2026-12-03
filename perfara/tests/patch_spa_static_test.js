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
 *
 * 换行符：仓库 .gitattributes 规定 `eol=lf`，但 Windows 工作区可能是 CRLF，
 * 同一文件的 sha256/bytes 会不同（2026-12 CI 就踩过：attribution.js 本地
 * 3331B/CRLF、CI 3254B/LF）。build-info 记录的是 git blob（LF）的哈希，
 * 因此这里先把文件字节归一化为 LF 再算，保证本地与 CI 判定一致。
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

/** 把 CRLF / 孤立 CR 统一成 LF，与 .gitattributes 的 eol=lf 对齐。 */
function toLF(buf) {
  return Buffer.from(buf.toString('binary').replace(/\r\n?/g, '\n'), 'binary');
}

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
  && INFO.patch_application_order.length === 5);

for (const rec of INFO.patches || []) {
  const p = path.join(FRONTEND, rec.file);
  if (!fs.existsSync(p)) {
    check('patch 存在: ' + rec.file, false);
    continue;
  }
  const buf = toLF(fs.readFileSync(p));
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

// echarts Lines tooltip XSS 补丁：必须能把「未转义的 return s」换成 markup，
// 且不能顺手改坏另一分支（fromName/toName 拼 ' > ' 的那条）。
const xssPath = path.join(FRONTEND, 'patch-spa-echarts-lines-xss.js');
if (fs.existsSync(xssPath)) {
  const src = fs.readFileSync(xssPath, 'utf8');
  check('echarts-xss patch 有幂等 MARK', /perfara-echarts-lines-xss-patch-v1/.test(src));
  check('echarts-xss patch 锚定未转义分支', /if\(s\)return s;/.test(src));
  check('echarts-xss patch 改用转义 markup',
    /if\(s\)return cr\("nameValue",\{name:s\}\);/.test(src));
  check('echarts-xss patch 支持 --check', /--check/.test(src));
  check('echarts-xss patch 锚点唯一性校验', /hits !== 1/.test(src));
}

// dist/ 不入库：干净 checkout / CI 里没有产物，跳过；本地有产物时必须确认「已修复的产物」，
// 否则会出现「patch 脚本改了、dist 还是旧的」这种最隐蔽的漏修。
const ASSETS = path.join(FRONTEND, 'dist', 'assets');
if (fs.existsSync(ASSETS)) {
  const bundles = fs.readdirSync(ASSETS).filter((f) => /^index-.*\.js$/.test(f));
  check('dist 存在主 bundle', bundles.length > 0, 'assets/index-*.js 缺失');
  let vuln = 0;
  let fixed = 0;
  for (const f of bundles) {
    const body = fs.readFileSync(path.join(ASSETS, f), 'utf8');
    vuln += (body.match(/if\(s\)return s;/g) || []).length;
    if (body.includes('perfara-echarts-lines-xss-patch-v1')) fixed++;
  }
  check('dist bundle 无 Lines 未转义分支', vuln === 0, '仍发现 ' + vuln + ' 处 if(s)return s;');
  check('dist bundle 已应用 echarts-xss patch', fixed === bundles.length,
    fixed + '/' + bundles.length + ' 个 bundle 带 patch 标记');
}

console.log('\n结果: ' + pass + ' PASS / ' + fail + ' FAIL');
process.exit(fail ? 1 : 0);
