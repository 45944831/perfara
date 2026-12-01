#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""parsers.py 纯函数表驱动用例（Q-4）。

parse_uploaded_json 需要 DB session，适合 API 层覆盖；这里只测它入口的两个纯函数：
  · validate_schema_and_get_category：category 来源优先级与冲突检测；
  · sanitize_non_finite：Infinity / NaN 递归归一，防止写出非法 JSON。

表驱动的好处是边界组合一目了然，新增一种 category 只需加一行。
"""
import math
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
sys.path.insert(0, ROOT)

from backend.parsers import validate_schema_and_get_category  # noqa: E402
from backend.utils import sanitize_non_finite  # noqa: E402
from fastapi import HTTPException  # noqa: E402

PASS = 0
FAIL = 0


def check(name, cond, detail=''):
    global PASS, FAIL
    if cond:
        PASS += 1
        print('  PASS ' + name)
    else:
        FAIL += 1
        print('  FAIL ' + name + (' -> ' + str(detail) if detail else ''))


def payload(cat_dev=None, cat_root=None, perf=True, device=True):
    p = {}
    if device:
        p['device'] = {}
        if cat_dev:
            p['device']['category'] = cat_dev
    if cat_root:
        p['category'] = cat_root
    if perf:
        p['perf'] = [{'timestamp': 1}]
    return p


def main():
    print('=== parsers 纯函数表驱动 ===')

    cases = [
        ('device 优先', payload('android', None), 'android'),
        ('root 兜底', payload(None, 'ios'), 'ios'),
        ('两者一致', payload('pc', 'pc'), 'pc'),
        ('ios_gpu', payload('ios_gpu', None), 'ios_gpu'),
    ]
    for name, data, want in cases:
        got = validate_schema_and_get_category(data)
        check('category: ' + name, got == want, '%r != %r' % (got, want))

    bad = [
        ('category 冲突', payload('android', 'ios')),
        ('不支持的 category', payload('linux', None)),
        ('缺 device', payload(None, 'android', device=False)),
        ('perf 为空', payload('android', None, perf=False)),
        ('根不是对象', []),
    ]
    for name, data in bad:
        try:
            validate_schema_and_get_category(data)
            check('拒绝: ' + name, False, '未抛异常')
        except HTTPException as e:
            check('拒绝: ' + name, e.status_code == 400, str(e.status_code))
        except Exception as e:  # noqa: BLE001
            check('拒绝: ' + name, False, type(e).__name__)

    weird = {'a': float('nan'), 'b': float('inf'), 'c': float('-inf'),
             'd': [1.0, float('nan'), {'e': float('inf')}], 'f': 'ok'}
    out = sanitize_non_finite(weird)
    check('NaN -> None', out['a'] is None)
    check('+Inf -> None', out['b'] is None)
    check('-Inf -> None', out['c'] is None)
    check('递归列表清洗', out['d'][1] is None and out['d'][2]['e'] is None)
    check('有限值不改动', out['d'][0] == 1.0 and out['f'] == 'ok')
    check('原始对象未被就地修改', math.isnan(weird['a']))

    print('RESULT: %d PASS / %d FAIL' % (PASS, FAIL))
    return 1 if FAIL else 0


if __name__ == '__main__':
    sys.exit(main())
