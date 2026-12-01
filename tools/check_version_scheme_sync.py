#!/usr/bin/env python3
"""版本号规则「双实现」一致性静态守卫。

单一真值源是 tools/version_scheme.py 的 RULE_SPEC；客户端镜像
_client_src/app/src/version-scheme.js 必须逐字对齐它。JS 文件位于并行改动目录，
本次不改其对外行为，因此把「显式引用/校验」落在守卫脚本里：逐项比对常量、
正则与进位规则，任何一侧漂移都会在这里 FAIL。

与 perfara/tests/version_scheme_test.js 互补：后者是运行时护栏（真跑 Python
比对生成的序列），本脚本是纯静态源码比对（不需要 node），两者都不能删。

用法：python tools/check_version_scheme_sync.py
"""
import os
import re
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import version_scheme as vs  # noqa: E402

ROOT = os.path.dirname(HERE)
PY_SRC = os.path.join(HERE, 'version_scheme.py')
JS_SRC = os.path.join(ROOT, '_client_src', 'app', 'src', 'version-scheme.js')
APP_VER_SRC = os.path.join(ROOT, '_client_src', 'app', 'src', 'app-version.js')
VER_TXT = os.path.join(ROOT, 'perfara', 'collector', 'resources', 'version.txt')
BACKEND_VER_SRC = os.path.join(ROOT, 'perfara', 'backend', 'version.py')

PASS = 0
FAIL = 0


def check(name, cond, detail=''):
    global PASS, FAIL
    if cond:
        PASS += 1
        print('  PASS ' + name)
    else:
        FAIL += 1
        print('  FAIL ' + name + ((' -> ' + detail) if detail else ''))


def js_const(src, name):
    m = re.search(r'const\s+' + re.escape(name) + r'\s*=\s*(\d+)\s*;', src)
    return m.group(1) if m else None


def js_regex(src, name):
    # 正则字面量里不含 '/'，取两个 '/' 之间的原文即可。
    m = re.search(r'const\s+' + re.escape(name) + r'\s*=\s*/([^/\n]+)/;', src)
    return m.group(1) if m else None


def main():
    if not os.path.isfile(JS_SRC):
        print('[错误] 找不到客户端镜像:', JS_SRC)
        return 2
    with open(JS_SRC, encoding='utf-8') as f:
        js = f.read()
    with open(PY_SRC, encoding='utf-8') as f:
        py = f.read()

    spec = vs.RULE_SPEC
    print('=== 版本号规则双实现一致性静态守卫 ===')
    print('真值源: tools/version_scheme.py (RULE_SPEC)')
    print('镜像:   _client_src/app/src/version-scheme.js')

    check('MINOR_MAX = %s' % spec['MINOR_MAX'],
          js_const(js, 'MINOR_MAX') == str(spec['MINOR_MAX']),
          'JS=%r' % js_const(js, 'MINOR_MAX'))
    check('MAX_SEQUENCE = %s' % spec['MAX_SEQUENCE'],
          js_const(js, 'MAX_SEQUENCE') == str(spec['MAX_SEQUENCE']),
          'JS=%r' % js_const(js, 'MAX_SEQUENCE'))
    check('VERSION_RE 与真值源一致',
          js_regex(js, 'VERSION_RE') == spec['VERSION_RE'],
          'py=%r js=%r' % (spec['VERSION_RE'], js_regex(js, 'VERSION_RE')))
    check('LEGACY_RE 与真值源一致',
          js_regex(js, 'LEGACY_RE') == spec['LEGACY_RE'],
          'py=%r js=%r' % (spec['LEGACY_RE'], js_regex(js, 'LEGACY_RE')))

    js_carry = 'p.minor < MINOR_MAX' in js and "(p.major + 1) + '.0'" in js
    py_carry = 'minor < MINOR_MAX' in py and "'%d.0' % (major + 1)" in py
    check('进位规则（minor < MINOR_MAX / 主版本进位）两侧一致', js_carry and py_carry)

    # 双向「明确标注」：两边都得指到对方，防止有人只改一侧还以为只有一个实现。
    check('JS 镜像显式标注 Python 真值源', 'version_scheme.py' in js)
    check('Python 真值源显式标注 JS 镜像', 'version-scheme.js' in py)

    # 2026-11-26 新增：两段式历史 tag（v2026.1 / v2026.10）同时命中两套正则，
    # 必须在解析入口先按 legacy 拒绝，否则会被当成新版本提示用户降级。
    check('JS 解析入口先拒绝 legacy', 'if (isLegacyVersion(text)) return null;' in js)
    check('Python 解析入口先拒绝 legacy', 'if is_legacy_version(text):' in py)
    check('两段式历史 tag 两侧都不解析为合法版本',
          vs.parse_version('v2026.1') is None and vs.parse_version('v2026.10') is None)

    # 三处版本口径必须一致（P0-2）：
    #   · APP_VERSION（客户端显示 / 更新检查）
    #   · backend/version.py（/api/health 返回、launcher 探活）
    #   · version.txt（打包时写入的包外标识，可能不在干净 checkout 里）
    # 任一漂移都必须 FAIL，否则运维侧从健康接口读到的版本号是假的。
    def _read_ver(path, pattern):
        if not os.path.isfile(path):
            return None, False
        with open(path, encoding='utf-8') as f:
            m = re.search(pattern, f.read())
        return (m.group(1) if m else None), True

    app_ver, app_ok = _read_ver(APP_VER_SRC, r"APP_VERSION\s*:\s*'([^']+)'")
    backend_ver, backend_ok = _read_ver(BACKEND_VER_SRC, r"^__version__\s*=\s*['\"]([^'\"]+)['\"]")
    ver_txt, txt_ok = _read_ver(VER_TXT, r'^\s*([^\s]+)\s*$')

    check('APP_VERSION 可解析', bool(app_ver), 'js=%r' % app_ver)
    check('backend/version.py 与 APP_VERSION 一致',
          bool(app_ver) and backend_ver == app_ver,
          'backend=%r app=%r' % (backend_ver, app_ver))
    if txt_ok:
        check('APP_VERSION 与包内 version.txt 一致',
              bool(app_ver) and app_ver == ver_txt, 'js=%r txt=%r' % (app_ver, ver_txt))
    else:
        print('  SKIP APP_VERSION / version.txt 一致性（version.txt 未入库，干净 checkout 正常）')

    print('RESULT: %d passed, %d failed' % (PASS, FAIL))
    return 1 if FAIL else 0


if __name__ == '__main__':
    sys.exit(main())
