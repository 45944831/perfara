#!/usr/bin/env node
/**
 * 一次性补丁：修 SPA bundle 内联 echarts 的 Lines 系列 tooltip XSS。
 *
 * 漏洞：CVE-2026-45249 / GHSA-fgmj-fm8m-jvvx（Apache ECharts < 6.1.0）
 *   LinesSeriesModel.formatTooltip 在数据项带 `name` 时**直接 return 原始字符串**，
 *   该返回值被 tooltip 当 HTML 插入 → 数据项 name 可控即可注入脚本。
 *   6.1.0 的修法是「无论 name 是否存在，都返回 createTooltipMarkup 的转义 markup」。
 *
 * 背景：SPA 源码不在本仓库（见 BUILD.md），dist/assets/index-*.js 内联了 echarts
 *   完整包，无法用升级 node_modules 的方式换掉；而该 dist 由后端在 `/` 直接托管，
 *   属真实暴露面。所以按既有 4 个 patch-spa-*.js 的做法，对产物做等价最小改动：
 *
 *     if(s)return s;   →   if(s)return cr("nameValue",{name:s});
 *
 *   `cr` 就是同函数另一分支已在用的 createTooltipMarkup，返回的是转义后的 markup，
 *   与 6.1.0 行为一致；tooltip 渲染器本来就同时接受字符串与 markup。
 *
 * 用法：
 *   node perfara/frontend/patch-spa-echarts-lines-xss.js          # 就地修复（幂等）
 *   node perfara/frontend/patch-spa-echarts-lines-xss.js --check  # 只检查，未修复时退出码 1
 *
 * 退出码：
 *   0 已修复 / 本来已修复 / --check 通过
 *   1 --check 发现仍是漏洞实现
 *   2 找不到 dist/assets 或找不到锚点（bundle 换版本了，需人工确认上游是否已修）
 */
'use strict';
const fs = require('fs');
const path = require('path');

const ASSETS = path.join(__dirname, 'dist', 'assets');
const MARK = 'perfara-echarts-lines-xss-patch-v1';

// 5.5.0 的 LinesSeriesModel.formatTooltip 首段（压缩后），全 bundle 唯一。
const ANCHOR =
  'var i=this.getData(),o=i.getItemModel(r),s=o.get("name");if(s)return s;';
const FIXED =
  'var i=this.getData(),o=i.getItemModel(r),s=o.get("name");' +
  'if(s)return cr("nameValue",{name:s});/*' + MARK + '*/';

function count(hay, needle) {
  let n = 0, i = 0;
  while ((i = hay.indexOf(needle, i)) !== -1) { n++; i += needle.length; }
  return n;
}

function candidates() {
  if (!fs.existsSync(ASSETS)) return [];
  return fs
    .readdirSync(ASSETS)
    .filter((f) => /^index-.*\.js$/.test(f))
    .map((f) => path.join(ASSETS, f));
}

const checkOnly = process.argv.includes('--check');
const files = candidates();
if (files.length === 0) {
  console.error('[patch-spa-echarts-lines-xss] 缺少 dist/assets/index-*.js，请先构建前端');
  process.exit(2);
}

let patched = 0;
let already = 0;
let missing = 0;

for (const file of files) {
  const rel = path.relative(path.join(__dirname, 'dist'), file).replace(/\\/g, '/');
  const src = fs.readFileSync(file, 'utf8');

  if (src.includes(MARK)) {
    already++;
    if (!checkOnly) console.log('[skip] ' + rel + ' 已修复');
    continue;
  }

  const hits = count(src, ANCHOR);
  if (hits === 0) {
    missing++;
    continue;
  }
  if (hits !== 1) {
    console.error('[patch-spa-echarts-lines-xss] ' + rel + ' 锚点出现 ' + hits + ' 次（应为 1），拒绝改动');
    process.exit(2);
  }

  if (checkOnly) {
    console.error('[MISS] ' + rel + ' 仍是 LinesSeries 未转义的 tooltip 实现');
    patched++;
    continue;
  }

  fs.writeFileSync(file, src.replace(ANCHOR, FIXED), 'utf8');
  console.log('[ok] ' + rel + ' 已修复 LinesSeries tooltip 转义');
  patched++;
}

if (checkOnly) {
  if (patched > 0) process.exit(1);
  if (already > 0) {
    console.log('[OK] SPA bundle 的 LinesSeries tooltip 已转义');
    process.exit(0);
  }
  console.error('[patch-spa-echarts-lines-xss] 未找到 LinesSeries formatTooltip 锚点，' +
    '可能 bundle 已换 echarts 版本；请确认上游 ≥6.1.0 后再决定是否移除此 patch');
  process.exit(2);
}

if (patched === 0 && already === 0) {
  console.error('[patch-spa-echarts-lines-xss] 未找到 LinesSeries formatTooltip 锚点，' +
    '可能 bundle 已换 echarts 版本；请确认上游 ≥6.1.0 后再决定是否移除此 patch');
  process.exit(2);
}
