#!/usr/bin/env python3
"""PyInstaller spec 的 backend 隐藏模块一致性守卫（M-03）。

perfara.spec（合并版 Perfara.exe）与 perfara_server.spec（服务端）都应显式
声明 backend.routers.*，否则 backend/app.py 的相对导入可能漏收。这里比对
两份 spec 的 backend.* 隐藏模块集合，防止日后单边增删再次漂移。

用法：python tools/check_spec_sync.py
"""
import os
import re
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
SPECS = [
    os.path.join(ROOT, 'perfara', 'perfara.spec'),
    os.path.join(ROOT, 'perfara', 'perfara_server.spec'),
]


def backend_modules(path):
    with open(path, encoding='utf-8') as f:
        txt = f.read()
    return set(re.findall(r'["\'](backend(?:\.[\w]+)*)["\']', txt))


def main():
    print('=== spec backend 隐藏模块一致性守卫 ===')
    sets = []
    for p in SPECS:
        if not os.path.isfile(p):
            print('  FAIL 缺少 spec: %s' % p)
            return 1
        s = backend_modules(p)
        sets.append(s)
        print('  %s: %d 个 backend 模块' % (os.path.basename(p), len(s)))
    a, b = sets
    routers_a = {m for m in a if m.startswith('backend.routers')}
    routers_b = {m for m in b if m.startswith('backend.routers')}
    ok = True
    if not routers_a or not routers_b:
        print('  FAIL 至少一份 spec 未声明 backend.routers.*')
        ok = False
    only_a = sorted(a - b)
    only_b = sorted(b - a)
    if only_a:
        print('  仅 perfara.spec 有: %s' % only_a)
        ok = False
    if only_b:
        print('  仅 perfara_server.spec 有: %s' % only_b)
        ok = False
    if ok:
        print('RESULT: 两份 spec 的 backend 隐藏模块一致（%d 个，routers %d 个）'
              % (len(a), len(routers_a)))
        return 0
    print('RESULT: FAIL — spec 漂移')
    return 1


if __name__ == '__main__':
    sys.exit(main())
