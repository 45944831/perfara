#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""SPA 产物安全守卫（check_spa_dist_patched.py）的负向测试。

只测「当前 dist 通过」证明不了守卫有效——产物被换回旧版、patch 漏跑时它必须 FAIL。
这里用临时目录构造四种产物形态：

  1. 没有 dist/assets          → 放行（干净 checkout / CI 正常）
  2. 有产物但仍是未转义实现     → FAIL（patch 漏跑 / dist 是旧的）
  3. 有产物、已修复且带标记     → PASS
  4. 带标记但漏洞分支仍在       → FAIL（patch 写坏了，标记不能当免死金牌）

用法：python perfara/tests/spa_dist_patched_guard_test.py
"""
import contextlib
import importlib.util
import io
import os
import shutil
import sys
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(os.path.dirname(HERE))  # perfara/tests -> 项目根

spec = importlib.util.spec_from_file_location(
    'check_spa_dist_patched', os.path.join(ROOT, 'tools', 'check_spa_dist_patched.py')
)
guard = importlib.util.module_from_spec(spec)
spec.loader.exec_module(guard)

PASS = 0
FAIL = 0

VULN_BODY = (
    'e.prototype.formatTooltip=function(r,n,a){var i=this.getData(),'
    'o=i.getItemModel(r),s=o.get("name");if(s)return s;var l=o.get("fromName");'
    'return cr("nameValue",{name:l})}'
)
FIXED_BODY = VULN_BODY.replace(
    'if(s)return s;',
    'if(s)return cr("nameValue",{name:s});/*' + guard.MARK + '*/',
)


def check(name, cond, detail=''):
    global PASS, FAIL
    if cond:
        PASS += 1
        print('  PASS ' + name)
    else:
        FAIL += 1
        print('  FAIL ' + name + (' -> ' + str(detail) if detail else ''))


def run_case(files):
    """在临时目录里铺产物并跑守卫，返回 (退出码, 守卫输出)。

    守卫的 PASS/FAIL 是模块级全局（一次性 CLI 用），多用例复用同一模块时必须先清零，
    否则前一个用例的失败会把后面的退出码一起带成 1。

    守卫自己的 stdout 要吞掉：负向用例里它本来就该打印 FAIL 行，直接透传会让批次日志
    看着像有失败（PASS 行里夹 FAIL）。这里只把退出码交给断言。
    """
    tmp = tempfile.mkdtemp(prefix='perfara_spa_guard_')
    old = guard.ASSETS
    try:
        guard.PASS = 0
        guard.FAIL = 0
        if files is not None:
            assets = os.path.join(tmp, 'assets')
            os.makedirs(assets)
            for name, body in files.items():
                with open(os.path.join(assets, name), 'w', encoding='utf-8') as f:
                    f.write(body)
            guard.ASSETS = assets
        else:
            guard.ASSETS = os.path.join(tmp, 'assets')
        buf = io.StringIO()
        with contextlib.redirect_stdout(buf):
            code = guard.main()
        return code, buf.getvalue()
    finally:
        guard.ASSETS = old
        shutil.rmtree(tmp, ignore_errors=True)


def main():
    print('=== SPA 产物安全守卫 · 负向测试 ===')

    check('无 dist/assets 时放行（干净 checkout）', run_case(None)[0] == 0)

    check('未转义实现 → FAIL', run_case({'index-AAAA.js': VULN_BODY})[0] == 1)

    code, out = run_case({'index-AAAA.js': FIXED_BODY})
    check('已修复且带标记 → PASS', code == 0)
    check('已修复时守卫无 FAIL 行', 'FAIL' not in out, out.strip().splitlines()[-1:])

    # 标记在、漏洞分支也在：说明 patch 只是插了标记没真改，必须仍判 FAIL。
    check('带标记但漏洞仍在 → FAIL',
          run_case({'index-AAAA.js': VULN_BODY + '/*' + guard.MARK + '*/'})[0] == 1)

    # 多 bundle 场景：只要有一个没修好就不能放过。
    check('多 bundle 中有一个未修复 → FAIL',
          run_case({
              'index-AAAA.js': FIXED_BODY,
              'index-BBBB.js': VULN_BODY,
          })[0] == 1)

    print('\n结果: %d PASS / %d FAIL' % (PASS, FAIL))
    return 1 if FAIL else 0


if __name__ == '__main__':
    sys.exit(main())
