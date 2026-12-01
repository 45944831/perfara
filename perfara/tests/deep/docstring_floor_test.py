#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""backend 文档覆盖率棘轮（E-3）。

E-3 盘点时 backend 的 def/class docstring 覆盖率仅 46.8%。本轮把对外契约
（routers / parsers / utils / auth_deps）补到 54%，剩余多为 validator 与私有辅助。
与其一次性灌几十句无信息量的空话，不如锁住下限：只许升不许降，新增公开函数
必须带 docstring 才能通过。

用法：python perfara/tests/deep/docstring_floor_test.py
"""
import ast
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(os.path.dirname(HERE))  # 仓库根
BACKEND = os.path.join(ROOT, 'perfara', 'backend')
# 上面 ROOT 是仓库根；若实际指向 perfara/（测试脚本移动过），去掉多出的层级。
if not os.path.isdir(BACKEND):
    BACKEND = os.path.join(ROOT, 'backend')

MIN_RATIO = 0.54
MIN_COUNT = 75

total = 0
documented = 0
missing_public = []

for dp, _dn, fn in os.walk(BACKEND):
    if '__pycache__' in dp:
        continue
    for name in fn:
        if not name.endswith('.py'):
            continue
        path = os.path.join(dp, name)
        try:
            tree = ast.parse(open(path, encoding='utf-8').read())
        except SyntaxError as e:
            print('  FAIL 无法解析 %s: %s' % (path, e))
            sys.exit(1)
        for node in ast.walk(tree):
            if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
                total += 1
                has = bool(ast.get_docstring(node))
                documented += has
                # 公开 API（不以下划线开头）必须有文档；私有辅助暂不强制。
                # Config 是 Pydantic v1 的内部声明类，名字由框架规定，不强求文档
                if (not has and not node.name.startswith('_')
                        and node.name != 'Config' and len(node.name) > 1):
                    rel = os.path.relpath(path, ROOT).replace('\\', '/')
                    missing_public.append('%s:%d %s' % (rel, node.lineno, node.name))

ratio = documented / max(total, 1)
print('=== backend 文档覆盖率棘轮 ===')
print('  当前: %d/%d = %.1f%%（下限 %.0f%%）' % (documented, total, ratio * 100, MIN_RATIO * 100))
print(('  PASS ' if ratio >= MIN_RATIO else '  FAIL ') + '总体覆盖率不低于下限')
print(('  PASS ' if documented >= MIN_COUNT else '  FAIL ')
      + '有文档的定义数 %d >= %d' % (documented, MIN_COUNT))
print(('  PASS ' if not missing_public else '  FAIL ')
      + '公开函数/类均有 docstring')
for item in missing_public[:10]:
    print('       ' + item)

ok = ratio >= MIN_RATIO and documented >= MIN_COUNT and not missing_public
print('RESULT: ' + ('PASS' if ok else 'FAIL'))
sys.exit(0 if ok else 1)
