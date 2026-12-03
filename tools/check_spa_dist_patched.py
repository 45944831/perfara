#!/usr/bin/env python3
"""SPA 产物安全守卫：确认打包出去的 dist/ 已修掉内联 echarts 的 Lines XSS。

背景（2026-12-03）：
    SPA 源码不在本仓库，`perfara/frontend/dist/assets/index-*.js` 内联了 echarts
    完整包。该产物由后端在 `/` 直接托管，属真实暴露面，但无法通过升级 node_modules
    换掉（源码不在仓库、也无法离线重建）。因此在 `patch-spa-echarts-lines-xss.js`
    里做等价最小修复，本守卫负责证明「发出去的产物确实是修复版」。

    这不是重复 `perfara/tests/patch_spa_static_test.js`：
      · 那个用例校验 patch **脚本**与 build-info 的一致性，dist 缺失时跳过；
      · 本守卫只校验 dist **产物**本身，是发布闸门的一道，dist 缺失时按 NOTE 放行
        （干净 checkout / CI 正常情况），一旦有产物就必须是修复版。

判定：
    · 出现 `if(s)return s;`（LinesSeries.formatTooltip 未转义分支）→ FAIL
    · 主 bundle 找不到 patch 标记 → FAIL（说明 patch 没跑，或 dist 是旧的）

用法：python tools/check_spa_dist_patched.py
"""
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
ASSETS = os.path.join(ROOT, 'perfara', 'frontend', 'dist', 'assets')

MARK = 'perfara-echarts-lines-xss-patch-v1'
VULN = 'if(s)return s;'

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


def main():
    print('=== SPA 产物安全守卫（内联 echarts Lines XSS）===')
    if not os.path.isdir(ASSETS):
        print('  NOTE dist/assets 不存在（干净 checkout / CI 正常），跳过产物校验')
        print('RESULT: %d passed, %d failed' % (PASS, FAIL))
        return 0

    bundles = sorted(f for f in os.listdir(ASSETS)
                     if f.startswith('index-') and f.endswith('.js'))
    check('找到主 bundle', bool(bundles), 'assets/index-*.js 缺失')
    if not bundles:
        print('RESULT: %d passed, %d failed' % (PASS, FAIL))
        return 1

    vuln_total = 0
    marked = 0
    for name in bundles:
        with open(os.path.join(ASSETS, name), encoding='utf-8', errors='replace') as f:
            body = f.read()
        hits = body.count(VULN)
        vuln_total += hits
        has_mark = MARK in body
        if has_mark:
            marked += 1
        check('无未转义 Lines tooltip 分支: ' + name, hits == 0, '发现 %d 处' % hits)
        check('已应用 echarts-xss patch: ' + name, has_mark, '缺少 %s 标记' % MARK)

    check('全部主 bundle 均已修复', vuln_total == 0 and marked == len(bundles),
          'vuln=%d marked=%d/%d' % (vuln_total, marked, len(bundles)))

    print('RESULT: %d passed, %d failed' % (PASS, FAIL))
    return 1 if FAIL else 0


if __name__ == '__main__':
    sys.exit(main())
