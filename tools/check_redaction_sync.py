#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""脱敏口径双端一致性守卫（S-02 / M-01）。

对外产物（分享报告、对比报告、公开链接、内联 Excel）必须共用同一套脱敏口径：

  - 客户端：`_client_src/app/src/redaction.js`（Electron 主进程侧）
  - 后端：  `perfara/backend/redaction.py`（/api/public/test 公开链接侧）

两端是两种语言、无法共享同一份代码，所以口径靠**字段分组 + 占位符**对齐。
本守卫把两边的分组逐条比出来：任一端改了字段分组而另一端没跟上，立即报错。
这正是 S-02 的根因——四处脱敏各写各的，越走越远。

用法：python tools/check_redaction_sync.py
"""
import os
import re
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
JS = os.path.join(ROOT, '_client_src', 'app', 'src', 'redaction.js')
PY = os.path.join(ROOT, 'perfara', 'backend', 'redaction.py')

# 必须两端一致的字段分组
GROUPS = [
    'DEVICE_ID_FIELDS',
    'DEVICE_MODEL_FIELDS',
    'APP_ID_FIELDS',
    'APP_NAME_FIELDS',
]

# 必须两端一致的占位符常量
CONSTS = [
    'REDACTED_ID',
    'REDACTED_PACKAGE',
    'REDACTED_APP_NAME',
]

# 平台标签映射必须两端一致
PLATFORMS = ['android', 'ios', 'pc']

PASS = 0
FAIL = 0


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


def js_const(txt, name):
    """从 JS 里取 const NAME = 'value' 或 = ['a','b']。"""
    m = re.search(r'const\s+' + re.escape(name) + r'\s*=\s*(\[[^\]]*\]|[\'"][^\'"]*[\'"])\s*;', txt)
    if not m:
        return None
    raw = m.group(1)
    if raw.startswith('['):
        return [x.strip().strip('\'"') for x in raw[1:-1].split(',') if x.strip()]
    return raw.strip('\'"')


def py_const(txt, name):
    """从 Python 里取 NAME = "value" 或 = ("a", "b")。"""
    m = re.search(re.escape(name) + r'\s*=\s*(\([^)]*\)|\[\s*\]|[\'"][^\'"]*[\'"])\s*\n', txt)
    if not m:
        return None
    raw = m.group(1).strip()
    if raw.startswith('(') or raw.startswith('['):
        return [x.strip().strip('\'"') for x in raw[1:-1].split(',') if x.strip()]
    return raw.strip('\'"')


def main():
    print('=== 脱敏口径双端一致性守卫 ===')
    if not os.path.isfile(JS) or not os.path.isfile(PY):
        print('  FAIL 缺少源文件: %s / %s' % (JS, PY))
        return 1
    jt = read(JS)
    pt = read(PY)

    for name in CONSTS:
        jv = js_const(jt, name)
        pv = py_const(pt, name)
        check('占位符 %s 两端一致' % name, jv is not None and jv == pv,
              'js=%r py=%r' % (jv, pv))

    for name in GROUPS:
        jv = js_const(jt, name)
        pv = py_const(pt, name)
        check('字段分组 %s 两端一致' % name, jv is not None and jv == pv,
              'js=%r py=%r' % (jv, pv))

    # 平台标签：JS 的 PLATFORM_LABELS 与 Python 的 _PLATFORM_LABELS
    jm = re.search(r'PLATFORM_LABELS\s*=\s*\{([^}]*)\}', jt)
    pm = re.search(r'_PLATFORM_LABELS\s*=\s*\{([^}]*)\}', pt)
    kv = r'[\'"]?(\w+)[\'"]?\s*:\s*[\'"]([^\'"]+)[\'"]'
    jmap = dict(re.findall(kv, jm.group(1))) if jm else {}
    pmap = dict(re.findall(kv, pm.group(1))) if pm else {}
    for plat in PLATFORMS:
        check('平台标签 %s 两端一致' % plat,
              jmap.get(plat) is not None and jmap.get(plat) == pmap.get(plat),
              'js=%r py=%r' % (jmap.get(plat), pmap.get(plat)))

    # 平台名兜底值必须一致（未知平台时用同一个占位词）
    jdef = re.search(r'PLATFORM_LABELS\[[^\]]*\]\s*\|\|\s*[\'"]([^\'"]+)[\'"]', jt)
    pdef = re.search(r'_PLATFORM_LABELS\.get\([^)]*?,\s*[\'"]([^\'"]+)[\'"]\s*\)', pt)
    check('未知平台兜底标签两端一致',
          bool(jdef) and bool(pdef) and jdef.group(1) == pdef.group(1),
          'js=%r py=%r' % (jdef.group(1) if jdef else None, pdef.group(1) if pdef else None))

    # 关键调用点必须真的接上（避免「模块写了但没被用」）
    main_js = read(os.path.join(ROOT, '_client_src', 'app', 'main.js'))
    tests_py = read(os.path.join(ROOT, 'perfara', 'backend', 'routers', 'tests.py'))
    check('main.js 引入 redaction 模块', "require('./src/redaction')" in main_js)
    check('main.js 用 redactSharedPayload 脱敏分享包', 'redactSharedPayload(payload)' in main_js)
    check('main.js 对比包走脱敏元信息', 'buildRedactedCompareMeta(reps' in main_js)
    check('run-xlsx 支持脱敏 Excel', 'buildRedactedXlsxAsync' in read(
        os.path.join(ROOT, '_client_src', 'app', 'src', 'run-xlsx.js')))
    check('tests.py 公开链接走 redact_public_detail',
          'redact_public_detail(out)' in tests_py)

    print('RESULT: %d passed, %d failed' % (PASS, FAIL))
    return 1 if FAIL else 0


if __name__ == '__main__':
    sys.exit(main())
