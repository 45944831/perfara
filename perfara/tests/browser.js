'use strict';

/**
 * 浏览器可执行文件解析（2026-11-26）。
 *
 * 此前 34 个 UI 测试把本机 Edge 绝对路径写死，换机/换盘/CI 一律 launch 失败。
 * 解析顺序：PERFARA_EDGE → EDGE → 常见安装位置 → playwright 自带 chromium。
 * 都没有时回退历史路径，保持原来的失败语义（由各测试自行报错），不静默改判。
 */
const fs = require('fs');

const HISTORICAL = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const CANDIDATES = [
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
  '/usr/bin/microsoft-edge',
  '/usr/bin/google-chrome',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
];

function resolveBrowser() {
  for (const key of ['PERFARA_EDGE', 'EDGE']) {
    const p = String(process.env[key] || '').trim();
    if (p && fs.existsSync(p)) return p;
  }
  for (const p of CANDIDATES) {
    if (fs.existsSync(p)) return p;
  }
  try {
    const pw = require('playwright-core');
    const p = pw.chromium.executablePath();
    if (p && fs.existsSync(p)) return p;
  } catch (_e) {
    // playwright-core 可能没装；由调用方的 launch 失败给出明确错误。
  }
  return HISTORICAL;
}

module.exports = resolveBrowser;
