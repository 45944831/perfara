'use strict';

/**
 * 低谷截图的内容有效性判定。
 *
 * 背景：FPS 跌落命中只说明「那一刻卡了」，不代表截到的画面有可归因内容。
 * 真机偶发截到整帧纯黑（锁屏 / 应用切后台 / 合成缓冲尚未就绪），这类图对
 * 「卡在什么画面」没有任何证据价值，还会污染缩略图条和报告画廊。
 * 2026-12-15 真机批次里 900×2000 的纯黑帧只有 11KB，测试的体积断言据此报错。
 *
 * 口径：对解码后的 RGBA 位图按网格抽样，把每个像素量化到 5bit/通道后数
 * 不同颜色数。纯色/近黑帧只有 1 个桶；真机内容帧（同一批次的正常截图）
 * 即使每 32 像素抽一个仍有 660 个桶。抽样 + 早停让判定成本与图片大小无关，
 * 不拖慢采集主循环。
 *
 * 通道顺序按 RGBA 读取；若平台返回 BGRA，量化后的「不同颜色集合」不受通道
 * 顺序影响，判定结果一致。alpha 不参与，避免半透明图层误判成有内容。
 */

const DEFAULTS = {
  sampleStep: 4,   // 每 4 像素取一个；900×2000 ≈ 11 万点，早停后通常远小于此
  minColors: 2,    // 少于 2 种颜色 = 纯色帧，丢弃
  shift: 3,        // 每通道 32 级，吞掉 JPEG 压缩 / 编码噪声
};

/**
 * 分析一帧位图的颜色丰富度。
 * @param {Buffer} bitmap RGBA 原始位图，长度须 ≥ width*height*4
 * @param {number} width 像素宽
 * @param {number} height 像素高
 * @param {object} [opts] 覆盖 sampleStep / minColors / shift
 * @returns {{valid:boolean, colors:number, sampled:number, minColors:number, reason?:string}}
 */
function analyzeFrame(bitmap, width, height, opts) {
  const o = Object.assign({}, DEFAULTS, opts || {});
  const invalid = (reason) => ({ valid: false, colors: 0, sampled: 0, minColors: o.minColors, reason });
  if (!bitmap || typeof bitmap.length !== 'number' || !(width > 0) || !(height > 0)) {
    return invalid('invalid-input');
  }
  if (bitmap.length < width * height * 4) return invalid('short-bitmap');

  const step = Math.max(1, Math.floor(o.sampleStep));
  const shift = Math.max(0, Math.min(7, Math.floor(o.shift)));
  // 「至少 2 种颜色」是产品语义下限，不允许调用方降到 1 而放过纯色帧。
  const minColors = Math.max(2, Math.floor(o.minColors));
  const seen = new Set();
  let sampled = 0;
  for (let y = 0; y < height; y += step) {
    const row = y * width * 4;
    for (let x = 0; x < width; x += step) {
      const i = row + x * 4;
      seen.add((bitmap[i] >> shift) + ',' + (bitmap[i + 1] >> shift) + ',' + (bitmap[i + 2] >> shift));
      sampled++;
      if (seen.size >= minColors) {
        return { valid: true, colors: seen.size, sampled, minColors };
      }
    }
  }
  return { valid: false, colors: seen.size, sampled, minColors, reason: 'uniform-frame' };
}

/** @returns {boolean} true = 纯色/黑屏帧，应丢弃 */
function isBlankFrame(bitmap, width, height, opts) {
  return !analyzeFrame(bitmap, width, height, opts).valid;
}

module.exports = { analyzeFrame, isBlankFrame, DEFAULTS };
