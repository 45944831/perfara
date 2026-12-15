/**
 * 低谷截图内容有效性：纯色/黑屏帧必须丢弃。
 *
 * 背景（2026-12-15 真机批次）：一张 900×2000 的低谷截图只有 11KB，
 * 打开后是整帧纯黑（锁屏 / 切后台 / 合成缓冲未就绪），却被当作卡顿证据
 * 落盘并推到缩略图条和报告画廊。产品侧此前只拒绝「解码失败 / <500B」，
 * 没有内容校验。本用例用合成位图锁住新的判定口径，并用源码断言防止
 * 「模块写了但生产路径没调用」的形式接入。
 */
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const Module = require('module');

const PROJ = path.resolve(__dirname, '..', '..');
const APP = path.join(PROJ, '_client_src', 'app');
const { analyzeFrame, isBlankFrame, DEFAULTS } = require(path.join(APP, 'src', 'trough-frame-validity'));

let passed = 0, failed = 0;
const FAILED = [];
function check(name, cond, detail) {
  console.log((cond ? '  PASS ' : '  FAIL ') + name + (cond ? '' : '  -> ' + JSON.stringify(detail)));
  cond ? passed++ : (failed++, FAILED.push(name));
}

/** 造一张 RGBA 位图；fn(x,y) 返回 [r,g,b,a] */
function frame(w, h, fn) {
  const b = Buffer.alloc(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      const c = fn(x, y) || [0, 0, 0];
      b[i] = c[0]; b[i + 1] = c[1]; b[i + 2] = c[2];
      b[i + 3] = c.length > 3 ? c[3] : 255;
    }
  }
  return b;
}
const BLACK = () => [0, 0, 0];
const WHITE = () => [255, 255, 255];

// ── 行为 ────────────────────────────────────────────────────────────────────
console.log('[A] 合成位图判定');
const blank = frame(64, 64, BLACK);
const a = analyzeFrame(blank, 64, 64);
check('整帧纯黑判为空白', a.valid === false && a.reason === 'uniform-frame' && a.colors === 1, a);
check('isBlankFrame 对纯黑返回 true', isBlankFrame(blank, 64, 64) === true, null);

const white = analyzeFrame(frame(64, 64, WHITE), 64, 64);
check('整帧纯白同样判为空白', white.valid === false && white.colors === 1, white);

const twoTone = analyzeFrame(frame(64, 64, (x) => x < 32 ? BLACK() : WHITE()), 64, 64);
check('两色画面判为有效（不误杀极简 UI）', twoTone.valid === true && twoTone.colors >= 2, twoTone);

// 注意：有效帧在凑够 minColors 时就早停，colors 只作为「拒绝时」的诊断值，
// 不能拿它衡量画面丰富度；这里只断言判定结果与早停确实发生。
const grad = analyzeFrame(frame(64, 64, (x, y) => [(x * 4) % 256, (y * 4) % 256, 128]), 64, 64);
check('有渐变的真实画面判为有效且早停', grad.valid === true && grad.sampled === 2, grad);

// 量化到 5bit/通道后，0~3 的压缩噪声应折叠成同一个桶
const noisy = analyzeFrame(frame(64, 64, () => [Math.random() * 3 | 0, 0, 0]), 64, 64);
check('近黑噪声被量化折叠后仍判空白', noisy.valid === false, noisy);

// 内容只在中间一小块：抽样也要能命中，不能因为「大部分是黑」就丢掉
const patch = frame(128, 128, (x, y) => (x > 50 && x < 78 && y > 50 && y < 78) ? WHITE() : BLACK());
check('小面积内容不被抽样漏掉', isBlankFrame(patch, 128, 128) === false, null);

// alpha 不参与判定：只有 alpha 变化、RGB 恒定应视为空白
const alphaOnly = frame(32, 32, () => [10, 10, 10, Math.random() * 255 | 0]);
check('alpha 单变不误判成有内容', isBlankFrame(alphaOnly, 32, 32) === true, null);

// 通道顺序只改变颜色标签，不改变「不同颜色数」：同一双色图案按 RGBA / BGRA
// 各造一张，都应判为有效；单色图案两种顺序都应判为空白。
const dualRGBA = frame(32, 32, (x) => x < 16 ? [255, 0, 0] : [0, 0, 255]);
const dualBGRA = frame(32, 32, (x) => x < 16 ? [0, 0, 255] : [255, 0, 0]);
check('通道顺序不影响双色画面的判定',
  !isBlankFrame(dualRGBA, 32, 32) && !isBlankFrame(dualBGRA, 32, 32), null);
check('单色画面在任何通道顺序下都判空白',
  isBlankFrame(frame(32, 32, () => [0, 0, 200]), 32, 32) === true
  && isBlankFrame(frame(32, 32, () => [200, 0, 0]), 32, 32) === true, null);

check('长度不足的位图判空白（ defensive ）',
  isBlankFrame(Buffer.alloc(10), 32, 32) === true
  && analyzeFrame(Buffer.alloc(10), 32, 32).reason === 'short-bitmap', null);
check('非法入参判空白', isBlankFrame(null, 32, 32) === true
  && analyzeFrame(blank, 0, 0).reason === 'invalid-input', null);
check('minColors 不能降到 1 放过纯色帧',
  isBlankFrame(blank, 64, 64, { minColors: 1 }) === true, null);
check('默认抽样步长为 4 / 阈值 2', DEFAULTS.sampleStep === 4 && DEFAULTS.minColors === 2, DEFAULTS);

// ── 生产路径接线（防止「模块写了但没人调用」）──────────────────────────────
console.log('\n[B] 生产路径接线');
const shotsSrc = fs.readFileSync(path.join(APP, 'src', 'trough-shots.js'), 'utf8');
check('trough-shots 引入内容有效性模块', /require\(['"]\.\/trough-frame-validity['"]\)/.test(shotsSrc), true);
check('savePng 在 resize 前调用 isBlankFrame',
  /isBlankFrame\(img\.toBitmap\(\),\s*width,\s*height\)[\s\S]{0,80}const out =/.test(shotsSrc), true);
check('纯色帧返回 null 且不写文件', /if \(isBlankFrame[\s\S]{0,120}return null;/.test(shotsSrc), true);
check('feed 把主动丢弃与真失败区分开', /dropped:\s*'blank'/.test(shotsSrc), true);

const mainSrc = fs.readFileSync(path.join(APP, 'main.js'), 'utf8');
check('main 对主动丢弃记录 info 而非 warn',
  /r\.dropped === 'blank'/.test(mainSrc) && /\[info\][^']*未保存截图/.test(mainSrc), true);
check('每轮采集重置丢弃提示状态', (mainSrc.match(/_shotBlankNoted\.delete\(/g) || []).length === 2, true);

// ── 端到端：用假 nativeImage 真实跑 feed()，确认丢弃不落盘 ──────────────────
console.log('\n[C] feed() 运行时接线（假 electron）');
{
  const jpegBytes = () => Buffer.from([0xff, 0xd8, 0xff, 0xd9, ...Buffer.alloc(600, 0x11)]);
  const makeImg = (width, height, bitmap) => ({
    isEmpty: () => false,
    getSize: () => ({ width, height }),
    toBitmap: () => bitmap,
    resize: (opts) => makeImg(opts.width, height, bitmap),
    toJPEG: jpegBytes,
  });
  const fakeNativeImage = {
    createFromBuffer: (src) => makeImg(src.width, src.height, src.bitmap),
  };
  const origLoad = Module._load;
  Module._load = function (request) {
    if (request === 'electron') return { nativeImage: fakeNativeImage };
    return origLoad.apply(this, arguments);
  };
  let shots;
  try {
    shots = require(path.join(APP, 'src', 'trough-shots.js'));
  } finally {
    Module._load = origLoad;
  }

  (async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-trough-validity-'));
    shots.beginRun(dir, 'android', 'com.test', 1_000_000);
    const captureBlank = async () => ({ width: 64, height: 64, bitmap: frame(64, 64, BLACK) });
    const captureReal = async () => ({
      width: 64, height: 64,
      bitmap: frame(64, 64, (x, y) => [(x * 4) % 256, (y * 4) % 256, 128]),
    });
    let t = 1_000_000;
    const tick = async (fps, cap) => { const r = await shots.feed('android', t, fps, cap, null); t += 1000; return r; };
    const drop = async (fps, cap) => {
      await tick(fps, cap);                 // 连续第 1 拍：武装但不触发
      return tick(fps, cap);                // 连续第 2 拍：命中
    };
    const jpgs = () => {
      const out = [];
      const walk = (d) => {
        for (const e of fs.readdirSync(d, { withFileTypes: true })) {
          const p = path.join(d, e.name);
          if (e.isDirectory()) walk(p);
          else if (/\.jpe?g$/i.test(e.name)) out.push(p);
        }
      };
      walk(dir);
      return out;
    };
    for (let i = 0; i < 12; i++) await tick(60, captureReal);   // 积累样本并武装
    const blankHit = await drop(20, captureBlank);
    check('黑屏命中返回 dropped=blank 而非 meta',
      blankHit.hit === true && blankHit.dropped === 'blank' && !blankHit.meta, blankHit);
    check('黑屏帧未落盘', jpgs().length === 0, jpgs());

    // 冷却 10s + 恢复正常帧率重新武装，再制造一次真实跌落
    for (let i = 0; i < 12; i++) await tick(60, captureReal);
    const realHit = await drop(20, captureReal);
    check('有内容帧正常落盘并返回 meta',
      realHit.hit === true && !!realHit.meta && !realHit.dropped, realHit);
    check('真实帧写出 jpg 与缩略图', jpgs().length === 2, jpgs());
    check('getShots 不含被丢弃的黑屏帧', shots.getShots('android').length === 1, shots.getShots('android'));

    shots.resetAll();
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) {}
    console.log(`\n===== 低谷截图内容校验结果: ${passed} PASS / ${failed} FAIL =====`);
    if (failed) {
      console.log('FAILED: ' + FAILED.join(', '));
      process.exit(1);
    }
  })().catch(e => { console.error('FATAL', e); process.exit(2); });
}
