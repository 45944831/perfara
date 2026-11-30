'use strict';
/**
 * extract-fn 工具自身的测试（P2-7）。
 *
 * 这个工具是「测试的测试」：它一旦悄悄少抽/多抽，都会让上层测试变成假绿或假红，
 * 所以用固定的小源码片段把依赖收集、环检测、去重三条行为锁死。
 */
const path = require('path');
const { extractFn, extractFns, definedNames } = require(path.join(__dirname, '_lib', 'extract-fn.js'));

let pass = 0, fail = 0;
function check(name, cond, detail) {
  if (cond) { pass++; console.log('  PASS ' + name); }
  else { fail++; console.log('  FAIL ' + name + ' -> ' + JSON.stringify(detail)); }
}
const count = (s, needle) => s.split(needle).length - 1;

const SRC = [
  'function leaf(x) {',
  '  return x * 2;',
  '}',
  '',
  'function mid(x) {',
  '  return leaf(x) + 1;',
  '}',
  '',
  'function top(x) {',
  '  const leafLike = 1;',      // 同名变量但不是调用，不应被当作依赖
  '  return mid(x) + leafLike;',
  '}',
  '',
  'function ringA(n) {',
  '  return n <= 0 ? 0 : ringB(n - 1);',
  '}',
  '',
  'function ringB(n) {',
  '  return n <= 0 ? 1 : ringA(n - 1);',
  '}',
  '',
  'const notAFunction = (x) => x;',
  '',
  'function withArrow(x) {',
  '  return notAFunction(x);',
  '}',
  ''
].join('\n');

console.log('\n[A] 依赖收集');
const leafOnly = extractFn(SRC, 'leaf');
check('无依赖时只返回自身', count(leafOnly, 'function ') === 1, leafOnly);
const midCode = extractFn(SRC, 'mid');
check('自动带上被调用的 leaf', /function leaf\(/.test(midCode), midCode);
check('抽出的代码可执行', new Function(midCode + '\nreturn mid(3);')() === 7, midCode);

console.log('\n[B] 传递依赖与环');
const topCode = extractFn(SRC, 'top');
check('传递依赖 mid→leaf 全部带上',
  /function mid\(/.test(topCode) && /function leaf\(/.test(topCode), topCode);
check('不误拉同名变量（leafLike 不会引入别的函数）', count(topCode, 'function ') === 3, count(topCode, 'function '));
check('三段依赖可执行', new Function(topCode + '\nreturn top(2);')() === 6, topCode);

const ringCode = extractFn(SRC, 'ringA');
check('环依赖不死循环且两个函数都带上',
  /function ringA\(/.test(ringCode) && /function ringB\(/.test(ringCode), ringCode);
check('环依赖只出现一次', count(ringCode, 'function ringA(') === 1 && count(ringCode, 'function ringB(') === 1);
check('环依赖可执行（ringA(1)→ringB(0)=1）', new Function(ringCode + '\nreturn ringA(1);')() === 1);

console.log('\n[C] 边界');
check('箭头函数不会被当依赖拉起（withArrow 里只引变量）',
  count(extractFn(SRC, 'withArrow'), 'function ') === 1);
check('不存在的函数抛错', (() => { try { extractFn(SRC, 'nope'); return false; } catch (e) { return /未找到函数/.test(e.message); } })());
check('definedNames 能列出全部声明', ['leaf', 'mid', 'top', 'ringA', 'ringB', 'withArrow'].every(n => definedNames(SRC).has(n)));

console.log('\n[D] 多入口去重');
const many = extractFns(SRC, ['top', 'mid', 'leaf']);
check('共享依赖只出现一次', count(many, 'function leaf(') === 1, count(many, 'function leaf('));
check('三个入口都带上', ['top', 'mid', 'leaf'].every(n => new RegExp('function ' + n + '\\(').test(many)));
check('多入口代码可执行', new Function(many + '\nreturn top(2) + mid(1);')() === 9);

console.log(`\n===== 结果: ${pass} PASS / ${fail} FAIL =====`);
process.exit(fail ? 1 : 0);
