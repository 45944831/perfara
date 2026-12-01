#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""局域网守卫单测（S-5）。

纯函数级验证，不需要启动 uvicorn：
  · 本机来源（127.* / ::1 / loopback）必须放行；
  · 非本机来源必须拒绝，除非带正确 token；
  · token 比较用 hmac.compare_digest（常量时间），空 token 永远不通过。

用法：python perfara/tests/lan_guard_test.py
"""
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
sys.path.insert(0, ROOT)

from backend.lan_guard import is_local_client, token_ok  # noqa: E402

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


class FakeRequest:
    def __init__(self, query=None, headers=None):
        self.query_params = query or {}
        self.headers = headers or {}


def main():
    print('=== 局域网访问守卫单测 ===')

    for host in ('127.0.0.1', '127.0.0.2', '::1', '::ffff:127.0.0.1',
                 'localhost', 'IP6-LOCALHOST'):
        check('本机放行: %s' % host, is_local_client(host))
    for host in ('192.168.1.10', '10.0.0.1', '172.16.0.1', '2001:db8::1',
                 '', 'not-an-ip', '127.0.0.1.evil.com'):
        check('远程拒绝: %r' % host, not is_local_client(host), host)

    good = 'aB3_xY9-zQ'
    check('正确 query token 通过', token_ok(FakeRequest(query={'token': good}), good))
    check('正确 header token 通过',
          token_ok(FakeRequest(headers={'x-perfara-token': good}), good))
    check('错误 token 拒绝', not token_ok(FakeRequest(query={'token': 'wrong'}), good))
    check('无 token 拒绝', not token_ok(FakeRequest(), good))
    check('期望 token 为空时一律拒绝',
          not token_ok(FakeRequest(query={'token': ''}), ''))
    check('query 为空时回退 header',
          token_ok(FakeRequest(query={'token': ''},
                               headers={'x-perfara-token': good}), good))

    print('RESULT: %d PASS / %d FAIL' % (PASS, FAIL))
    return 1 if FAIL else 0


if __name__ == '__main__':
    sys.exit(main())
