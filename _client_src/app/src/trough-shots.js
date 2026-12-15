'use strict';

const { nativeImage } = require('electron');
const fs   = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');
const { TroughDetector } = require('./trough-detector');
const { isBlankFrame } = require('./trough-frame-validity');

const MAX_WIDTH = 900;
const JPEG_QUALITY = 82;
// 曲线标记只需几十像素宽，单独存一张小图，避免 900 宽原图在报告/曲线里按原尺寸解码
const THUMB_WIDTH = 140;
const THUMB_QUALITY = 76;

/** category → 本轮状态（detector + 落盘目录 + 已存条目） */
const _runs = new Map();

function _pad(n) { return String(n).padStart(2, '0'); }

function _sanitize(s) {
  return String(s || '').replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 80);
}

function _stamp(d) {
  return `${d.getFullYear()}${_pad(d.getMonth() + 1)}${_pad(d.getDate())}`
    + `-${_pad(d.getHours())}${_pad(d.getMinutes())}${_pad(d.getSeconds())}`;
}

/**
 * 开始一轮采集：重置判定器，确定截图目录 `reports/shots/<app>/<起始时间>/`。
 * 同一 category 反复开始会覆盖上一轮状态（旧文件由 clear-report-shots / 下次启动清理）。
 */
function beginRun(reportsDir, category, appId, startTs) {
  const start = Number.isFinite(startTs) ? startTs : Date.now();
  const rel = ['shots', _sanitize(appId) || 'app', _stamp(new Date(start))].join('/');
  // P2b 分段配额：真实报告里 30 张截图全挤在前 11 分钟，后段场景拐点无图可归因。
  // 每 600 拍（约 10 分钟）最多 12 张、全局上限 60：前段不再耗尽额度，
  // 长采集的后段（如 16:41 的掉帧）也能留下截图证据。
  _runs.set(category, {
    detector: new TroughDetector({ maxShots: 60, segmentSamples: 600, perSegment: 12 }),
    rel,
    abs: path.join(reportsDir, ...rel.split('/')),
    startTs: start,
    seq: 0,
    busy: false,
    shots: [],
  });
}

function resetRun(category) {
  _runs.delete(category);
}

function resetAll() {
  _runs.clear();
}

/**
 * 喂一拍 FPS；命中低谷时调用 capture() 取图，压缩后落盘。
 * @param {string} category 'android' | 'ios'
 * @param {number} ts 采样时间戳（ms）
 * @param {number|null} fps
 * @param {() => Promise<Buffer>} capture 返回 PNG 字节
 * @param {object|null} [ctx] 本拍卡顿证据（jank/bigJank/jankRate），用于排除静置/加载限帧
 * @returns {Promise<{meta?:object, hit:boolean, dropped?:string, error?:Error}>}
 */
async function feed(category, ts, fps, capture, ctx) {
  const run = _runs.get(category);
  if (!run || run.busy) return { hit: false };
  const hit = run.detector.push(fps, ts, ctx);
  if (!hit) return { hit: false };

  run.busy = true;
  try {
    const png = await capture();
    const meta = savePng(run, png, hit);
    // 纯色/黑屏帧不是可归因证据：判定器已消耗本次命中，但不落盘、不推 UI，
    // 后续恢复武装再截下一张（避免同一次黑屏连刷）。
    if (!meta) return { hit: true, dropped: 'blank' };
    return { hit: true, meta };
  } catch (error) {
    return { hit: true, error };
  } finally {
    run.busy = false;
  }
}

/**
 * @returns {object|null} 截图元数据；纯色/黑屏帧返回 null（不落盘）
 */
function savePng(run, png, hit) {
  const img = nativeImage.createFromBuffer(png);
  if (img.isEmpty()) throw new Error('截图解码失败');
  const { width, height } = img.getSize();
  // 内容校验放在 resize / JPEG 编码前：黑屏帧直接丢弃，不写垃圾文件，
  // 也不会出现在缩略图条、曲线标记和报告画廊里。
  if (isBlankFrame(img.toBitmap(), width, height)) return null;
  const out = width > MAX_WIDTH ? img.resize({ width: MAX_WIDTH, quality: 'good' }) : img;
  const jpeg = out.toJPEG(JPEG_QUALITY);
  if (!jpeg || jpeg.length < 500) throw new Error('截图编码失败');

  fs.mkdirSync(run.abs, { recursive: true });
  const d = new Date(hit.ts);
  const stem = `trough_${_pad(d.getHours())}${_pad(d.getMinutes())}${_pad(d.getSeconds())}`
    + `_${_pad(++run.seq)}`;
  const name = `${stem}.jpg`;
  const abs = path.join(run.abs, name);
  fs.writeFileSync(abs, jpeg);

  let thumb = '';
  let thumbUrl = '';
  try {
    const thumbJpeg = out.resize({ width: THUMB_WIDTH, quality: 'good' }).toJPEG(THUMB_QUALITY);
    if (thumbJpeg && thumbJpeg.length > 200) {
      const thumbName = `thumb_${stem}.jpg`;
      const thumbAbs = path.join(run.abs, thumbName);
      fs.writeFileSync(thumbAbs, thumbJpeg);
      thumb = `${run.rel}/${thumbName}`;
      thumbUrl = pathToFileURL(thumbAbs).href;
    }
  } catch (_) {
    // 小图失败不影响主图；展示端会回退到原图
  }

  const rel = `${run.rel}/${name}`;
  const meta = {
    id: rel,
    t: Math.max(0, Math.round((hit.ts - run.startTs) / 1000)),
    time: d.toLocaleTimeString(),
    fps: Math.round(hit.fps * 10) / 10,
    target: Math.round(hit.target * 10) / 10,
    file: rel,
    url: pathToFileURL(abs).href,
    bytes: jpeg.length,
    thumb,
    thumbUrl,
    // 触发原因（fps-drop / overrun）：回溯「为什么截这张」时不用猜
    ...(hit.reason ? { reason: hit.reason } : {}),
  };
  run.shots.push(meta);
  return meta;
}

/** 报告用：本轮已落盘的截图（不含 url 之外的私有字段时会一并写入 data.js，保留 url 便于直接打开） */
function getShots(category) {
  const run = _runs.get(category);
  return run ? run.shots.slice() : [];
}

module.exports = { beginRun, resetRun, resetAll, feed, getShots, MAX_WIDTH, JPEG_QUALITY };
