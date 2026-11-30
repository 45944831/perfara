#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""依赖区间 / lock 一致性守卫（D-01）。

`perfara/requirements.txt` 给的是兼容区间（`fastapi>=0.115,<1`），
`perfara/requirements.lock` 给的是已验证的精确版本（`fastapi==0.150.0`）。

D-01：CI 此前只装区间依赖，`requirements.lock` 谁也没用 —— 「CI 全绿」并不代表
在与本地/发布包相同的版本下验证过。现在：
  - CI 主 job 改用 requirements.lock（可复现）；
  - 另有一条每周 job 用区间解析 + 跑守卫，作为依赖升级通道；
  - 本守卫锁住两份清单的包集合一致、且 lock 的版本确实落在区间内，
    避免「区间加了包但忘了更新 lock」或「lock 里的版本已超出区间」。

用法：python tools/check_requirements_sync.py
"""
import os
import re
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
REQ = os.path.join(ROOT, 'perfara', 'requirements.txt')
LOCK = os.path.join(ROOT, 'perfara', 'requirements.lock')
CI = os.path.join(ROOT, '.github', 'workflows', 'ci.yml')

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


def base_name(spec):
    """取包名（去掉 extras 与版本约束）。"""
    s = spec.strip()
    s = s.split(';')[0].strip()
    s = s.split('[')[0].strip()
    m = re.match(r'^([A-Za-z0-9_.\-]+)', s)
    return m.group(1).lower().replace('_', '-') if m else ''


def parse_range(path):
    """requirements.txt → {包名: [(op, 版本), ...]}"""
    out = {}
    for line in read(path).splitlines():
        line = line.strip()
        if not line or line.startswith('#'):
            continue
        name = base_name(line)
        if not name:
            continue
        rest = line.split('[')[0].split(';')[0]
        # 去掉包名，剩下的就是版本约束
        rest = rest[len(name.replace('-', '_')):] if False else line[line.index(name[0]):]
        # 直接在原串里找约束部分
        m = re.search(r'([<>=!~]=?[^,;\s]+(?:\s*,\s*[<>=!~]=?[^,;\s]+)*)\s*$', line)
        cons = []
        if m:
            for part in m.group(1).split(','):
                part = part.strip()
                mm = re.match(r'^(===|==|!=|<=|>=|<|>|~=)\s*(.+)$', part)
                if mm:
                    cons.append((mm.group(1), mm.group(2).strip()))
        out[name] = cons
    return out


def parse_lock(path):
    """requirements.lock → {包名: 版本}"""
    out = {}
    for line in read(path).splitlines():
        line = line.strip()
        if not line or line.startswith('#'):
            continue
        name = base_name(line)
        m = re.search(r'==\s*([A-Za-z0-9_.\-+]+)', line)
        if not name:
            continue
        out[name] = m.group(1) if m else None
    return out


def vtuple(v):
    parts = re.split(r'[.\-+]', v.strip())
    out = []
    for p in parts:
        m = re.match(r'^(\d+)', p)
        out.append(int(m.group(1)) if m else 0)
    return tuple(out)


def vcmp(a, b):
    ta, tb = vtuple(a), vtuple(b)
    n = max(len(ta), len(tb))
    ta = ta + (0,) * (n - len(ta))
    tb = tb + (0,) * (n - len(tb))
    return (ta > tb) - (ta < tb)


def satisfies(version, cons):
    if version is None:
        return False
    for op, want in cons:
        c = vcmp(version, want)
        if op in ('==', '===') and c != 0:
            return False
        if op == '!=' and c == 0:
            return False
        if op == '>=' and c < 0:
            return False
        if op == '>' and c <= 0:
            return False
        if op == '<=' and c > 0:
            return False
        if op == '<' and c >= 0:
            return False
        if op == '~=' and c < 0:
            return False
    return True


def main():
    print('=== 依赖区间 / lock 一致性守卫 ===')
    if not os.path.isfile(REQ) or not os.path.isfile(LOCK):
        print('  FAIL 缺少依赖清单')
        return 1
    ranges = parse_range(REQ)
    locked = parse_lock(LOCK)

    check('两份清单的包集合一致',
          set(ranges) == set(locked),
          '仅在区间: %s / 仅在 lock: %s'
          % (sorted(set(ranges) - set(locked)), sorted(set(locked) - set(ranges))))

    for name in sorted(set(ranges) & set(locked)):
        v = locked[name]
        check('lock 里 %s 已固定版本' % name, v is not None, str(v))
        if v:
            check('lock 的 %s==%s 落在区间内' % (name, v),
                  satisfies(v, ranges[name]),
                  '区间: %s' % ', '.join('%s%s' % (o, w) for o, w in ranges[name]))

    # 多余依赖检查：itsdangerous 之类「装了但没人 import」的包不该再回来。
    # 少数包不是被 import 的（ASGI 服务器由启动脚本拉起、multipart 由 starlette 调用），
    # 单独列出并写明理由。
    INDIRECT = {
        'uvicorn': 'ASGI 服务器，由启动脚本拉起（不是 import）',
        'python-multipart': 'starlette 解析 multipart/form-data 所需（间接）',
    }
    backend = ''
    for dp, dn, fn in os.walk(os.path.join(ROOT, 'perfara', 'backend')):
        if '__pycache__' in dp:
            continue
        for f in fn:
            if f.endswith('.py'):
                backend += read(os.path.join(dp, f))
    for name in sorted(locked):
        if name in INDIRECT:
            check('依赖 %s 为已知间接依赖' % name, True, INDIRECT[name])
            continue
        variants = {name, name.replace('-', '_')}
        used = any(re.search(r'^\s*(?:import|from)\s+%s\b' % re.escape(v), backend, re.M)
                   for v in variants)
        check('依赖 %s 在后端确有引用（未被引用则应删除）' % name, used,
              'perfara/backend 里没有 import %s' % name)

    # CI 必须用 lock；另需保留一条用区间的定期 job 作为升级通道
    if os.path.isfile(CI):
        ci = read(CI)
        check('CI 安装依赖用的是 requirements.lock',
              'pip install -r perfara/requirements.lock' in ci)
        check('CI 保留一条用区间依赖的定期 job（升级通道）',
              'requirements.txt' in ci and 'schedule:' in ci)

    print('RESULT: %d passed, %d failed' % (PASS, FAIL))
    return 1 if FAIL else 0


if __name__ == '__main__':
    sys.exit(main())
