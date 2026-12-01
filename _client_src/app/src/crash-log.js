'use strict';
/**
 * 主进程崩溃 / 未捕获异常留痕（T-1）。
 *
 * 背景：Electron 主进程一旦 uncaughtException，默认行为是静默退出，用户只能截屏，
 * 开发者拿不到任何堆栈。这里把异常写到 userData/logs/crash.log（滚动 1MB × 3），
 * 并附带版本、平台、进程启动时间。写入失败一律静默——日志不能反过来搞崩应用。
 *
 * 设计约束：
 *   · 纯 Node fs，不依赖 electron 运行时（app.getPath 由调用方传入），便于单测；
 *   · 落盘内容走脱敏：只允许有限的字段（message/stack/version/platform），
 *     异常文本本身可能带用户路径，用 scrub() 收敛成文件名；
 *   · 不阻断退出：写完再让调用方决定 process.exit。
 */
const fs = require('fs');
const path = require('path');

const MAX_BYTES = 1024 * 1024;   // 1MB
const BACKUPS = 3;

/** 脱敏：把 Windows/Unix 用户目录压成 ~，去掉可能的序列号串。 */
function scrub(text) {
  return String(text == null ? '' : text)
    .replace(/[A-Za-z]:\\Users\\[^\\\s]+/gi, 'C:\\Users\\~')
    .replace(/\/home\/[^/\s]+/g, '/home/~')
    .replace(/\b(?=[A-Z0-9]{14,}\b)(?=[A-Z0-9]*[A-Z])[A-Z0-9]{14,}\b/g, '<serial>');
}

function rotate(file) {
  // 单点 try：滚动链上任何一步失败都由这里兜底，不阻断写入。
  // 拆成多个空 catch 只会让「空 catch 预算」无谓膨胀，语义并无差别。
  try {
    if (!fs.existsSync(file) || fs.statSync(file).size < MAX_BYTES) return;
    for (let i = BACKUPS; i >= 1; i--) {
      const src = i === 1 ? file : file + '.' + (i - 1);
      const dst = file + '.' + i;
      if (fs.existsSync(src)) {
        if (fs.existsSync(dst)) fs.unlinkSync(dst);
        fs.renameSync(src, dst);
      }
    }
  } catch (_) { /* 滚动失败不阻断写入 */ }
}

/** 追加一条崩溃记录；返回是否写入成功。 */
function append(logDir, kind, err, meta) {
  try {
    fs.mkdirSync(logDir, { recursive: true });
    const file = path.join(logDir, 'crash.log');
    rotate(file);
    const e = err || {};
    const m = meta || {};
    const rec = [
      '',
      '===== ' + new Date().toISOString() + ' | ' + scrub(kind) + ' =====',
      'version=' + scrub(m.version || '?') + ' platform=' + scrub(m.platform || process.platform)
        + ' uptime_s=' + Math.round(process.uptime()),
      'name=' + scrub(e.name || 'Error'),
      'message=' + scrub(e.message || e),
      'stack=' + scrub(e.stack || ''),
    ].join('\n') + '\n';
    fs.appendFileSync(file, rec, 'utf8');
    return true;
  } catch (_) {
    return false;
  }
}

/**
 * 安装 uncaughtException / unhandledRejection 监听。
 * @param logDir  日志目录（由调用方用 app.getPath('userData') 拼出）
 * @param meta    附加信息 { version, platform }
 * @param onFatal 可选：写完后调用的回调（用于优雅退出）
 * @returns 卸载函数
 */
function install(logDir, meta, onFatal) {
  const onUncaught = (err) => {
    append(logDir, 'uncaughtException', err, meta);
    if (typeof onFatal === 'function') onFatal('uncaughtException', err);
  };
  const onRejection = (reason) => {
    append(logDir, 'unhandledRejection', reason && reason.reason ? reason.reason : reason, meta);
    if (typeof onFatal === 'function') onFatal('unhandledRejection', reason);
  };
  process.on('uncaughtException', onUncaught);
  process.on('unhandledRejection', onRejection);
  return function uninstall() {
    process.removeListener('uncaughtException', onUncaught);
    process.removeListener('unhandledRejection', onRejection);
  };
}

module.exports = { install, append, scrub, MAX_BYTES, BACKUPS };
