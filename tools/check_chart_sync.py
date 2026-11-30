#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""ChartManager 双实现一致性守卫（M-01 升级版）。

`_client_src/app/renderer/charts.js`（采集页）与
`perfara/collector/resources/reports/perf.html`（静态报告页）各有一份
ChartManager。两者各自演化过：destroy 语义一度分化，init 的异步引导句柄
一边可取消一边不可，抽稀阈值注释还写错。

**旧版守卫的问题**（本轮 M-01）：全部断言都是「某 token 在不在文件里」或
400 字符窗口的片段匹配 —— 既不比方法集合，也不比行为。
`perf.html` 的 destroy() 就算漏了 dispose 某类实例、或两边的 init() 引导顺序
变了，守卫依然全绿。本轮把守卫升级为：

  1. **方法名清单双向比对**：两份实现的方法集合都要与「已知分歧清单」对齐；
     出现预期外的新分歧（某侧多出一个方法、少了另一个方法）立即报错。
  2. **关键行为片段按方法体校验**：不只看 token 在不在文件里，而是抽方法体
     再看行为（例如 destroy 必须幂等、必须取消引导、必须 dispose 实例）。
  3. **生命周期契约**：报告页必须能被 bfcache 恢复（resume），客户端必须有
     destroy 的调用方（P-03：此前 destroy() 是死代码）。

用法：python tools/check_chart_sync.py
"""
import os
import re
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
CLIENT = os.path.join(ROOT, '_client_src', 'app', 'renderer', 'charts.js')
REPORT = os.path.join(ROOT, 'perfara', 'collector', 'resources', 'reports', 'perf.html')

PASS = 0
FAIL = 0

# JS 关键字 / 伪方法（正则会误抓），不算方法名
_KEYWORDS = {
    'constructor', 'if', 'for', 'while', 'switch', 'catch', 'function', 'return',
    'setTimeout', 'setInterval', 'requestAnimationFrame', 'do', 'else', 'try',
    'new', 'typeof', 'await', 'async', 'var', 'let', 'const',
}

# 两份实现都必须有的方法（生命周期与渲染骨架）
REQUIRED_BOTH = {
    'init', '_doInit', 'destroy', 'update', '_buildOption', '_buildLineOption',
}

# 已知分歧：客户端独有（采集页有实时滚动/可见性门控/低谷截图，报告页没有）
ALLOWED_CLIENT_ONLY = {
    'constructor', '_appendPoint', '_applyTagMarkAreas', '_applyTroughMarksNow',
    '_bindScrollIdle', '_buildFpsOption', '_buildTagMarkAreaData',
    '_buildTroughMarkPoints', '_decimateIfNeeded', '_flushOne', '_flushVisible',
    '_halveTags', '_renderTroughMarks', '_scheduleFlush', '_setupVisibility',
    'clearTroughShots', 'getLastXIndex', 'onTroughShotClick', 'pushTroughShot',
    'reset', 'setTags', 'setTroughShots',
}

# 已知分歧：报告页独有（静态报告需要一次性渲染与 bfcache 恢复）
ALLOWED_REPORT_ONLY = {
    'constructor', '_buildMixedOption', '_drainRest', '_renderOne', '_updateOne',
    'onReady', 'rerenderAll', 'resume', 'updateMany',
}

# 关键行为片段：方法名 → 必须出现在该方法体内的片段列表
# 两侧通用
BEHAVIOR_BOTH = {
    'init': ['_disposed', 'requestAnimationFrame'],
    '_doInit': ['_disposed'],
    'destroy': [
        'if (this._disposed) return;',
        'cancelAnimationFrame',
        'clearTimeout',
        'dispose',
    ],
    'update': [],
    '_buildOption': [],
    '_buildLineOption': [],
}

# 客户端特有行为
BEHAVIOR_CLIENT_ONLY = {
    'destroy': ['disconnect()', 'removeEventListener'],
    '_setupVisibility': ['IntersectionObserver'],
}

# 报告页特有行为
BEHAVIOR_REPORT_ONLY = {
    'destroy': ['cancelAnimationFrame', 'clearTimeout', 'dispose'],
    'resume': ['_disposed', 'rerenderAll'],
    'rerenderAll': ['_renderOne'],
    'updateMany': ['rerenderAll'],
    'onReady': [],
}


def check(name, cond, detail=''):
    global PASS, FAIL
    if cond:
        PASS += 1
        print('  PASS ' + name)
    else:
        FAIL += 1
        print('  FAIL %s  %s' % (name, detail))


def read(p):
    with open(p, encoding='utf-8') as f:
        return f.read()


def class_body(txt, marker='class ChartManager'):
    """取 class ChartManager 的源码块（到下一个顶层 class/</script> 为止）。"""
    i = txt.find(marker)
    if i < 0:
        return ''
    rest = txt[i:]
    # 结束条件：下一个顶层声明（缩进为 0 的非空行）或 script 结束
    m = re.search(r'\n(?=\S)', rest)
    return rest[:m.start()] if m else rest


def method_names(body):
    """提取类里的方法名（过滤关键字与控制流）。"""
    out = set()
    for m in re.finditer(r'^\s{2,4}(?:async\s+)?([A-Za-z_$][\w$]*)\s*\([^)]*\)\s*\{', body, re.M):
        name = m.group(1)
        if name in _KEYWORDS:
            continue
        out.add(name)
    return out


def method_body(body, name):
    """抽取某个方法的源码块（按大括号配对）。"""
    m = re.search(r'^\s{2,4}(?:async\s+)?' + re.escape(name) + r'\s*\([^)]*\)\s*\{', body, re.M)
    if not m:
        return ''
    start = m.end() - 1
    depth = 0
    for i in range(start, len(body)):
        ch = body[i]
        if ch == '{':
            depth += 1
        elif ch == '}':
            depth -= 1
            if depth == 0:
                return body[start:i + 1]
    return body[start:]


def main():
    print('=== ChartManager 双实现一致性守卫 ===')
    if not os.path.isfile(CLIENT) or not os.path.isfile(REPORT):
        print('  FAIL 缺少源文件: %s / %s' % (CLIENT, REPORT))
        return 1
    client = read(CLIENT)
    report = read(REPORT)
    cbody = class_body(client)
    rbody = class_body(report)
    check('client 能定位 ChartManager 类体', bool(cbody))
    check('report 能定位 ChartManager 类体', bool(rbody))
    if not cbody or not rbody:
        print('RESULT: %d passed, %d failed' % (PASS, FAIL))
        return 1

    cmethods = method_names(cbody)
    rmethods = method_names(rbody)

    # 1) 共享契约方法：两侧都必须有
    for name in sorted(REQUIRED_BOTH):
        check('两侧都有 %s()' % name, name in cmethods and name in rmethods,
              'client=%s report=%s' % (name in cmethods, name in rmethods))

    # 2) 分歧清单：出现预期外的新分歧立即报错
    unexpected_client = sorted(cmethods - rmethods - ALLOWED_CLIENT_ONLY)
    unexpected_report = sorted(rmethods - cmethods - ALLOWED_REPORT_ONLY)
    check('客户端无预期外的方法分歧', not unexpected_client, ','.join(unexpected_client))
    check('报告页无预期外的方法分歧', not unexpected_report, ','.join(unexpected_report))

    # 3) 关键行为片段：按方法体校验，不看整篇文件
    for name, frags in BEHAVIOR_BOTH.items():
        for tag, body, methods in (('charts.js', cbody, cmethods), ('perf.html', rbody, rmethods)):
            if name not in methods:
                continue
            src = method_body(body, name)
            for frag in frags:
                check('%s %s() 含 %s' % (tag, name, frag), frag in src)
    for name, frags in BEHAVIOR_CLIENT_ONLY.items():
        src = method_body(cbody, name)
        for frag in frags:
            check('charts.js %s() 含 %s' % (name, frag), frag in src)
    for name, frags in BEHAVIOR_REPORT_ONLY.items():
        src = method_body(rbody, name)
        for frag in frags:
            check('perf.html %s() 含 %s' % (name, frag), frag in src)

    # 4) 生命周期契约：报告页能被 bfcache 恢复（C-02）
    #    两端都要判 persisted：变异测试 T4 证实只查 perf.html 会放过
    #    charts.js 卸载钩子被改成无条件 destroy 的回归。
    check('perf.html 有 pageshow → resume 接线', 'chartMgr.resume()' in report)
    check('perf.html pagehide 判 persisted 不销毁', 'e.persisted' in report)
    hook = re.search(r'function\s+hookUnloadRelease\s*\([^)]*\)\s*\{([\s\S]*?)\n\}', client)
    hook_body = hook.group(1) if hook else ''
    check('charts.js hookUnloadRelease 可抽取', bool(hook_body))
    check('charts.js pagehide 判 persisted 不销毁',
          bool(hook_body) and 'e.persisted' in hook_body, hook_body[:160])
    check('charts.js beforeunload 仍释放 destroy',
          bool(hook_body) and 'mgr.destroy()' in hook_body)

    # 5) 生命周期契约：客户端 destroy() 必须有调用方（P-03）
    check('charts.js destroy 有调用方（卸载接线）',
          'hookUnloadRelease' in client and 'mgr.destroy()' in client)

    # 6) 注释阈值必须与实际一致
    cm = re.search(r'const MAX_RENDER_POINTS\s*=\s*(\d+)', client)
    client_max = cm.group(1) if cm else None
    check('charts.js 定义 MAX_RENDER_POINTS', bool(client_max), client_max)
    if client_max:
        check('perf.html 注释引用正确的客户端阈值',
              'MAX_RENDER_POINTS=%s' % client_max in report,
              'expected MAX_RENDER_POINTS=%s' % client_max)
    rm = re.search(r'const MAX_RENDER_POINTS\s*=\s*(\d+)', report)
    check('perf.html 定义 MAX_RENDER_POINTS', bool(rm.group(1) if rm else None))

    print('RESULT: %d passed, %d failed' % (PASS, FAIL))
    return 1 if FAIL else 0


if __name__ == '__main__':
    sys.exit(main())
