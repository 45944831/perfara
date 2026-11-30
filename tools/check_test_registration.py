#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""测试登记守卫：防止「写了却从来没人跑」「登记了但恒绿」的用例。

背景：三个批处理脚本靠手工登记测试文件，历史上漏登记过多次
（run_offline_batch.sh 自己的注释就记了一次）。本脚本扫描 tests/ 下的
测试文件，逐一核对它们在 run_*.sh 中被引用；未登记即非零退出。

不是测试脚本、不需要登记的文件放在 SKIP 中，并写明理由。

M-02：旧版的「失败信号」判定是 `token in txt` —— 只要文件任意位置出现
`FAIL`（含注释、docstring、字符串）或 `check(` 就算「有失败信号」。
一个「打印 FAIL 但永远 exit 0」的恒绿脚本照样能过。
现在改为**结构化判定**：
  1. 先把注释与字符串字面量剥掉（Python 去注释/文档串，JS 去 // 与 /* */ 与三种引号）；
  2. 再找**非零退出路径**：
       - 直接失败信号：raise AssertionError / assert 语句 / self.assert* /
         sys.exit(非零) / os._exit / throw new Error / assert(...) 调用 /
         process.exit(非零) / process.exitCode = 非零
       - 退出码传播：存在 sys.exit(...) / process.exit(...) 且模块里有
         「非常量」的 return（return 1、return 0 if ... else 1 等）
         —— 这正是本仓库多数 Python 用例的写法（return X 后 sys.exit(main())）

用法：python tools/check_test_registration.py
"""
import os
import re
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
TESTS = os.path.join(ROOT, 'perfara', 'tests')

# 这些是取证/截图/探针工具，不是断言型测试；其中部分由其他脚本间接调用。
SKIP = {
    'browser.js': '浏览器路径解析助手',
    'env.sh': '环境解析（非 JS/Python 测试）',
    'capture_real_fixtures.js': '真机取证夹具生成器',
    'diag_fps_overlap.js': '人工诊断脚本',
    'probe_adb.js': 'ADB 探针（被其他用例调用）',
    'chart_perf_bench.js': '性能基准测量（非断言）',
    'render_real_report.js': '报告渲染器（被其他用例调用）',
    'shot_real_report.js': '截图工具',
    'shot_metric_info.js': '截图工具',
}

# ── 剥离注释与字符串字面量 ──────────────────────────────────────────────────
_PY_TRIPLE = re.compile(r'"""[\s\S]*?"""|\'\'\'[\s\S]*?\'\'\'')
_PY_DQ = re.compile(r'(?<![\w\\])[rbuf]?"(?:\\.|[^"\\\n])*"')
_PY_SQ = re.compile(r"(?<![\w\\])[rbuf]?'(?:\\.|[^'\\\n])*'")
_PY_COMMENT = re.compile(r'#[^\n]*')

_JS_LITERAL = re.compile(r'''
    (?P<block>/\*.*?\*/)
  | (?P<line>//[^\n]*)
  | (?P<sq>'(?:\\.|[^'\\\n])*')
  | (?P<dq>"(?:\\.|[^"\\\n])*")
  | (?P<bt>`(?:\\.|[^`\\])*`)
''', re.X | re.S)


def strip_py(src):
    s = _PY_TRIPLE.sub(' ', src)
    s = _PY_DQ.sub(' ', s)
    s = _PY_SQ.sub(' ', s)
    s = _PY_COMMENT.sub(' ', s)
    return s


def strip_js(src):
    return _JS_LITERAL.sub(' ', src)


# ── 强失败信号（剥离注释/字符串之后才匹配）─────────────────────────────────
PY_DIRECT = [
    (re.compile(r'sys\.exit\s*\(\s*[1-9]'), 'sys.exit(非零)'),
    (re.compile(r'raise\s+AssertionError'), 'raise AssertionError'),
    (re.compile(r'(?m)^\s*assert\s'), 'assert 语句'),
    (re.compile(r'\bself\.assert\w*\s*\('), 'unittest self.assert*'),
    (re.compile(r'\bos\._exit\s*\('), 'os._exit'),
]
JS_DIRECT = [
    (re.compile(r'process\.exit\s*\(\s*(?!0\s*\))'), 'process.exit(非零)'),
    (re.compile(r'process\.exitCode\s*=\s*(?!0\b)'), 'process.exitCode=非零'),
    (re.compile(r'throw\s+new\s+Error'), 'throw new Error'),
    (re.compile(r'\bassert(?:\.\w+)?\s*\('), 'assert 调用'),
]

# 退出码传播：调用了 exit，且存在「非常量」的返回值
EXIT_CALL = [
    (re.compile(r'sys\.exit\s*\('), 'sys.exit(...)'),
    (re.compile(r'process\.exit(?:Code\s*=\s*[^;]*)?\s*;?'), 'process.exit(...)'),
]
# return 后面跟的不是常量 0 / None / False
NONZERO_RETURN = re.compile(r'(?m)return\s+(?!0\s*$)(?!None\s*$)(?!False\s*$)[^\n#]+')


def signal_of(path, src):
    """返回 (是否有非零退出路径, 说明)。"""
    if path.endswith('.js'):
        code = strip_js(src)
        for rx, name in JS_DIRECT:
            if rx.search(code):
                return True, name
    else:
        code = strip_py(src)
        for rx, name in PY_DIRECT:
            if rx.search(code):
                return True, name
    for rx, name in EXIT_CALL:
        if rx.search(code) and NONZERO_RETURN.search(code):
            return True, '退出码传播(%s + 非常量 return)' % name
    return False, ''


def collect_files():
    out = []
    fixture_dirs = ('__pycache__', '_run_out', '_shots', 'fixtures',
                    'fixtures_history', 'fixtures_fps_harness',
                    # 共享助手目录（如 extract-fn.js）：被测试引用，本身不是用例
                    '_lib')
    for dirpath, dirnames, filenames in os.walk(TESTS):
        dirnames[:] = [d for d in dirnames if d not in fixture_dirs]
        for fn in filenames:
            if not fn.endswith(('.js', '.py')):
                continue
            if fn in SKIP:
                continue
            out.append(os.path.relpath(os.path.join(dirpath, fn), ROOT).replace('\\', '/'))
    return sorted(out)


def registrations():
    text = []
    for fn in sorted(os.listdir(TESTS)):
        if fn.startswith('run_') and fn.endswith('.sh'):
            with open(os.path.join(TESTS, fn), encoding='utf-8') as f:
                text.append(f.read())
    return '\n'.join(text)


def main():
    reg = registrations()
    files = collect_files()
    missing = [p for p in files if os.path.basename(p) not in reg]
    print('=== 测试登记守卫 ===')
    print('扫描目录: perfara/tests')
    print('测试文件: %d 个（跳过 %d 个助手/取证脚本）' % (len(files), len(SKIP)))
    if missing:
        print('未登记进任何 run_*.sh 的测试文件: %d' % len(missing))
        for p in missing:
            print('  MISS ' + p)
        return 1
    # M-02：结构化判定「有非零退出路径」（剥掉注释与字符串后再找）
    no_signal = []
    weak_only = []
    for p in files:
        with open(os.path.join(ROOT, p), encoding='utf-8', errors='replace') as f:
            src = f.read()
        ok, why = signal_of(p, src)
        if ok:
            if '退出码传播' in why:
                weak_only.append((p, why))
        else:
            no_signal.append(p)
    if no_signal:
        print('已登记但无非零退出路径（恒绿风险）: %d' % len(no_signal))
        for p in no_signal:
            print('  NO_SIGNAL ' + p)
        return 1
    if weak_only:
        print('退出码靠「非常量 return」传播（已复核）: %d' % len(weak_only))
        for p, why in weak_only:
            print('  PROPAGATED ' + p + '  ' + why)
    print('RESULT: 所有测试文件均已登记，且均有非零退出路径')
    return 0


if __name__ == '__main__':
    sys.exit(main())
