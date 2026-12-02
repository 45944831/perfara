#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Host 头守卫单测（P1-1：DNS rebinding）。

背景：原先跨站守卫只比较 ``Origin.netloc == Host``。攻击者把自有域名解析到
127.0.0.1 后，浏览器视为同源 —— Origin 与 Host 都是 ``evil.com``，判定通过。
修复要求 Host 必须是本机/内网地址字面量，域名一律拒绝。

被测对象是 ``lan_guard.is_local_host_header``：纯函数、零第三方依赖，
所以离线批次用裸系统 Python 也能跑（不进 fastapi）。

用法：python perfara/tests/host_guard_test.py
"""
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
sys.path.insert(0, ROOT)

from backend.lan_guard import is_local_host_header  # noqa: E402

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


# ── 必须放行：本机与内网字面量 ─────────────────────────────────────────────
LOCAL_HOSTS = [
    '127.0.0.1', '127.0.0.1:8000', 'localhost', 'localhost:8000',
    '::1', '[::1]', '[::1]:8000',
    '192.168.1.10', '192.168.1.10:8000', '10.0.0.5:8000', '172.16.0.1',
    '169.254.10.1:8000',
]
for h in LOCAL_HOSTS:
    check('本机/内网字面量放行: %r' % h,
          is_local_host_header(h) is True, is_local_host_header(h))

# ── 必须拒绝：域名与公网地址 ────────────────────────────────────────────────
REMOTE_HOSTS = [
    'evil.com', 'evil.com:8000', 'example.com', '8.8.8.8', '8.8.8.8:8000', '',
]
for h in REMOTE_HOSTS:
    check('域名/公网拒绝: %r' % h,
          is_local_host_header(h) is False, is_local_host_header(h))

# 前缀伪装回归：此前 is_local_client 曾用 startswith('127.') 被绕过，同类坑
check('127.0.0.1.evil.com 不被当成本机',
      is_local_host_header('127.0.0.1.evil.com') is False)
check('127.0.0.1.evil.com:8000 不被当成本机',
      is_local_host_header('127.0.0.1.evil.com:8000') is False)
check('localhost.evil.com:8000 不被当成本机',
      is_local_host_header('localhost.evil.com:8000') is False)
check('ip6-localhost 域名不被当成本机',
      is_local_host_header('ip6-localhost') is False)
check('方括号 IPv6 残缺时拒绝', is_local_host_header('[::1') is False)


# ── 与跨站守卫的组合语义（复现修复前的绕过路径）────────────────────────────
def cross_site_blocked(origin, host):
    """复现 guard_cross_site 的同源判定（不含 CORS 白名单分支）。"""
    if not host or host.lower() != origin.split('//')[-1].split('/')[0].lower():
        return True
    return not is_local_host_header(host)


check('rebinding 场景 Origin==Host==evil.com 被拒',
      cross_site_blocked('http://evil.com:8000', 'evil.com:8000') is True)
check('正常同源本机请求放行',
      cross_site_blocked('http://127.0.0.1:8000', '127.0.0.1:8000') is False)
check('Origin/Host 不一致被拒',
      cross_site_blocked('http://127.0.0.1:9999', '127.0.0.1:8000') is True)


print('\n%d PASS / %d FAIL' % (PASS, FAIL))
sys.exit(1 if FAIL else 0)
