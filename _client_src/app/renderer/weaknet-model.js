'use strict';

/**
 * 弱网页面纯数据模型（从 weaknet-page.js 拆出的职责模块）。
 * 无 DOM / Electron / 全局状态依赖，可在离线单测里直接加载。
 * 常量与实现逐字取自 weaknet-page.js，与引擎 spec 一致。
 */

/** 与引擎 spec 的 combo / name_max 一致：段数、单段分/秒、自定义名字数 */
const MAX_COMBO_STEPS = 5;
const MAX_STEP_MIN = 600;
const MAX_STEP_SEC = 59;
const NAME_MAX = 10;
/** 场景区里自定义场景那一组的标题（与引擎 / WeakNet 图形界面同一个叫法） */
const CUSTOM_CAT = '自定义场景';
const FOLLOW_KEY = 'perfara.weaknet.follow';

/** 名字按 Unicode 码点算字数：中文 1 个字、emoji 也算 1 个字，不会截出半个代理对 */
function capName(s) {
  const str = String(s == null ? '' : s);
  const chars = Array.from(str);
  return chars.length > NAME_MAX ? chars.slice(0, NAME_MAX).join('') : str;
}

function stepSeconds(step) {
  return Math.max(0, (Number(step && step.minutes) || 0) * 60
    + (Number(step && step.seconds) || 0));
}

function fmtClock(sec) {
  const s = Math.max(0, Math.round(Number(sec) || 0));
  return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0');
}

/** 段时长归一：分/秒各自钳到引擎上限 */
function normalizeStep(step) {
  return {
    minutes: Math.max(0, Math.min(MAX_STEP_MIN, Number(step && step.minutes) || 0)),
    seconds: Math.max(0, Math.min(MAX_STEP_SEC, Number(step && step.seconds) || 0)),
  };
}

const WeaknetModel = {
  MAX_COMBO_STEPS, MAX_STEP_MIN, MAX_STEP_SEC, NAME_MAX, CUSTOM_CAT, FOLLOW_KEY,
  capName, stepSeconds, fmtClock, normalizeStep,
};

// UMD：浏览器 <script> 直接加载（nodeIntegration=false），Node 单测用 require。
if (typeof module !== 'undefined' && module.exports) module.exports = WeaknetModel;
if (typeof window !== 'undefined') window.WeaknetModel = WeaknetModel;
