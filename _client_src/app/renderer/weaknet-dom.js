'use strict';

/**
 * 弱网页面 DOM 构造助手（从 weaknet-page.js 拆出的职责模块）。
 * 只做「造元素」和「提示文案」这两件事；事件接线与状态迁移仍由 weaknet-page.js 负责。
 *
 * UMD：浏览器 <script> 直接加载（nodeIntegration=false），Node 单测用 require。
 */

/** 造一个带 class / 文本的元素（页面内 106 处调用统一走这里） */
function el(tag, cls, text) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = text;
  return n;
}

/** 组合时长提示文案（编辑器标题下方） */
function comboStepsHint(MAX_COMBO_STEPS) {
  return '按顺序播放（最多 ' + MAX_COMBO_STEPS + ' 段，每段都要有时长）';
}

/** 名字字数提示文案 */
function nameHint(NAME_MAX) {
  return '最多 ' + NAME_MAX + ' 字';
}

const WeaknetDom = { el, comboStepsHint, nameHint };

if (typeof module !== 'undefined' && module.exports) module.exports = WeaknetDom;
if (typeof window !== 'undefined') window.WeaknetDom = WeaknetDom;
