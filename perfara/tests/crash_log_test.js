'use strict';
/**
 * 崩溃留痕单测（T-1）。
 *
 * 不需要 Electron：crash-log.js 只依赖 fs/path，日志目录由调用方传入。
 * 覆盖：① 异常写入 crash.log 且含类型/版本/堆栈；② 用户路径脱敏；
 *       ③ 序列号脱敏；④ 写目录不可用时静默返回 false（绝不反向搞崩应用）。
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const C = require('../../_client_src/app/src/crash-log.js');

let pass = 0, fail = 0;
function check(name, cond, detail) {
  if (cond) { pass++; console.log('  PASS ' + name); }
  else { fail++; console.log('  FAIL ' + name + ' -> ' + JSON.stringify(detail)); }
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-crash-'));
const unofficial = 'C:\\Users\\realname\\Desktop\\project';

check('scrub 去 Windows 用户目录', !C.scrub(unofficial).includes('realname'));
check('scrub 去 Unix 用户目录', !C.scrub('/home/alice/x').includes('alice'));
// 用合成串，不写真实设备序列号（脱敏测试本身也不能成为泄漏源）
const fakeSerial = 'AB12CD34EF56GH78';
check('scrub 去设备序列号', !C.scrub('device ' + fakeSerial + ' failed').includes(fakeSerial));

const err = new Error('boom at ' + unofficial);
err.name = 'TypeError';
const ok = C.append(dir, 'uncaughtException', err, { version: '2.1', platform: 'win32' });
check('append 返回成功', ok === true, ok);
const file = path.join(dir, 'crash.log');
check('crash.log 已创建', fs.existsSync(file));
const txt = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
check('含异常类型', txt.includes('uncaughtException'), txt.slice(0, 200));
check('含版本 2.1', txt.includes('version=2.1'));
check('含异常名', txt.includes('name=TypeError'));
check('含脱敏后堆栈', txt.includes('stack=') && !txt.includes('realname'));

const bad = C.append(path.join(dir, '..', '\u0000invalid'), 'x', new Error('x'), {});
check('不可写目录静默失败', bad === false, bad);

fs.rmSync(dir, { recursive: true, force: true });
console.log('\n结果: ' + pass + ' PASS / ' + fail + ' FAIL');
process.exit(fail ? 1 : 0);
