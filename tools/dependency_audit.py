#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""离线依赖安全 / SBOM 审计（不联网、不安装任何包）。

输入：
  perfara/requirements.txt             兼容区间
  perfara/requirements.lock            已验证精确版本
  _client_src/app/package-lock.json    前端依赖锁文件

输出：
  perfara/tests/_run_out/security/sbom.json   最小 CycloneDX 风格 SBOM

断言：
  1. lock 的包集合与兼容区间清单一致，且每个 lock 版本确实落在区间内
     —— 版本比较在本文件内自行实现，不把 check_requirements_sync.py 当唯一判据；
  2. package-lock 里每个真实包都有 resolved 与合规 integrity（根包除外）；
  3. 许可证白名单：MIT / Apache-2.0 / BSD* / 0BSD / ISC / Python-2.0 / PSF 等宽松许可证；
     GPL / AGPL / LGPL / SSPL / MPL 等非宽松许可证一律 FAIL。

退出码：0 = 无 FAIL；1 = 有 FAIL。
"""
import json
import os
import re
import sys
from datetime import datetime, timezone

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
REQ = os.path.join(ROOT, 'perfara', 'requirements.txt')
LOCK = os.path.join(ROOT, 'perfara', 'requirements.lock')
NPM_LOCK = os.path.join(ROOT, '_client_src', 'app', 'package-lock.json')
FULL_LOCK = os.path.join(ROOT, 'perfara', 'requirements.full.lock')
OUT_DIR = os.path.join(ROOT, 'perfara', 'tests', '_run_out', 'security')
OUT = os.path.join(OUT_DIR, 'sbom.json')

# 常见宽松许可证（SPDX id 为主，含少量自然写法别名）
PERMISSIVE = {
    'mit', 'mit-0', 'apache-2.0', 'apache-2', 'apache',
    'bsd', 'bsd-2-clause', 'bsd-3-clause', 'bsd-4-clause', '0bsd',
    'isc', 'isc-license', 'python-2.0', 'psf', 'psf-2.0',
    'python-software-foundation', 'zlib', 'libpng', 'openssl', 'curl',
    'unlicense', 'cc0-1.0', 'cc0', 'wtfpl', 'boost-1.0',
    'artistic-2.0', 'cc-by-4.0', 'cc-by-3.0', 'cc-by-2.0',
    'x11', 'vim', 'ms-pl', 'blueoak-1.0.0',
}
# 非宽松：强/弱 copyleft 与专有限制，命中即 FAIL
NON_PERMISSIVE = (
    'gpl', 'agpl', 'lgpl', 'sspl', 'busl', 'cc-by-nc',
    'commons-clause', 'mpl', 'cddl', 'epl', 'eupl', 'osl',
    'proprietary', 'sleepycat', 'cc-by-sa',
)
ALIASES = {
    'apache 2.0': 'apache-2.0', 'apache-2': 'apache-2.0',
    'apache license 2.0': 'apache-2.0', 'apache license, version 2.0': 'apache-2.0',
    'the mit license': 'mit', 'mit license': 'mit',
    'bsd': 'bsd-3-clause', 'bsd license': 'bsd-3-clause',
    'new bsd license': 'bsd-3-clause', 'simplified bsd license': 'bsd-2-clause',
    'python software foundation license': 'psf-2.0', 'psf license': 'psf-2.0',
    'isc license': 'isc', 'cc0': 'cc0-1.0',
    'the unlicense': 'unlicense',
}
# Python 依赖在 lock / txt 里没有 license 字段，用离线核对过的声明补录。
PY_LICENSES = {
    'fastapi': 'MIT',
    'uvicorn': 'BSD-3-Clause',
    'sqlalchemy': 'MIT',
    'pydantic': 'MIT',
    'pydantic-settings': 'MIT',
    'python-multipart': 'Apache-2.0',
}

results = []  # (name, level, detail)，level ∈ PASS/FAIL/WARN


def record(name, ok, detail='', warn=False):
    level = ('WARN' if warn else 'PASS') if ok else 'FAIL'
    results.append((name, level, detail))
    print('  %-4s %s%s' % (level, name, ('  | ' + str(detail)) if detail else ''))


def read(path):
    with open(path, encoding='utf-8') as f:
        return f.read()


# ---------------- 版本比较（自行实现，不调用 check_requirements_sync.py） ----------------
def base_name(spec):
    """去掉 extras、环境标记与版本约束，取规范化的包名。"""
    head = spec.strip().split('#', 1)[0].split(';', 1)[0]
    name = re.split(r'[<>=!~\[\s]', head, maxsplit=1)[0].strip()
    return name.lower().replace('_', '-')


def parse_ranges(path):
    """requirements.txt → {包名: [(op, 版本), ...]}"""
    out = {}
    for line in read(path).splitlines():
        line = line.split('#', 1)[0].strip()
        if not line:
            continue
        name = base_name(line)
        if not name:
            continue
        cons = [(m.group(1), m.group(2))
                for m in re.finditer(r'(===|==|!=|<=|>=|~=|>|<)\s*([^\s,;]+)', line)]
        out[name] = cons
    return out


def parse_lock(path):
    """requirements.lock → {包名: 精确版本}"""
    out = {}
    for line in read(path).splitlines():
        line = line.split('#', 1)[0].strip()
        if not line:
            continue
        m = re.match(r'^([A-Za-z0-9_.\-]+)(?:\[[^\]]*\])?\s*==\s*([^\s;]+)', line)
        if m:
            out[m.group(1).lower().replace('_', '-')] = m.group(2).strip()
    return out


def vtuple(v):
    parts = re.split(r'[.\-+_]', str(v).strip())
    nums = []
    for p in parts:
        m = re.match(r'(\d+)', p)
        nums.append(int(m.group(1)) if m else 0)
    return tuple(nums)


def vcmp(a, b):
    ta, tb = vtuple(a), vtuple(b)
    n = max(len(ta), len(tb))
    ta += (0,) * (n - len(ta))
    tb += (0,) * (n - len(tb))
    return (ta > tb) - (ta < tb)


def satisfies(version, cons):
    if not version or not cons:
        return bool(version)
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


# ---------------- 许可证 / integrity ----------------
def classify_license(raw):
    """返回 (status, 归一化说明)，status ∈ permissive / non-permissive / unknown。"""
    if not raw or not str(raw).strip() or str(raw).strip().lower() in ('none', 'unknown', 'n/a'):
        return 'unknown', '未声明'
    text = str(raw).strip()
    tokens = re.split(r'\(|\)|\|\||\||\s+OR\s+|\s+AND\s+|\s+WITH\s+', text, flags=re.I)
    normalized = []
    for t in tokens:
        t = t.strip().strip('(),').strip().lower()
        if not t:
            continue
        normalized.append(ALIASES.get(t, t))
    if not normalized:
        return 'unknown', text
    for t in normalized:
        if any(k in t for k in NON_PERMISSIVE):
            return 'non-permissive', text
    if all(t in PERMISSIVE for t in normalized):
        return 'permissive', text
    return 'unknown', text


INTEGRITY_RE = re.compile(r'^(sha512|sha256|sha384|sha1)-[A-Za-z0-9+/=]+$')


def npm_name(key):
    """node_modules/a/node_modules/@scope/b → @scope/b"""
    seg = key.split('node_modules/')[-1]
    return seg.strip('/')


def main():
    print('=== 依赖安全 / SBOM 离线审计 ===')
    for label, path in (('requirements.txt', REQ), ('requirements.lock', LOCK),
                        ('package-lock.json', NPM_LOCK)):
        record('输入文件存在：%s' % label, os.path.isfile(path), path)
    if any(not os.path.isfile(p) for p in (REQ, LOCK, NPM_LOCK)):
        print('RESULT: 缺少输入文件，审计中止')
        return 1

    ranges = parse_ranges(REQ)
    locked = parse_lock(LOCK)

    # S-3：全量 lock（直接 + 传递依赖）也纳入审计。
    # CI 不强制安装它（Python 3.11 vs 3.13 的二进制 wheel 版本可能不同），
    # 但它记录的版本必须与直接依赖 lock 一致、且仍落在兼容区间，防止快照腐烂。
    if os.path.isfile(FULL_LOCK):
        full = parse_lock(FULL_LOCK)
        record('full.lock 覆盖 requirements.lock 全部直接依赖',
               all(name in full for name in locked),
               '缺失=%s' % sorted(set(locked) - set(full)))
        for name in sorted(set(locked) & set(full)):
            record('full.lock 的 %s 与 lock 一致' % name,
                   full[name] == locked[name],
                   'full=%s lock=%s' % (full[name], locked[name]))
            if name in ranges:
                record('full.lock 的 %s 落在兼容区间内' % name,
                       satisfies(full[name], ranges[name]))
    else:
        record('全量依赖快照 requirements.full.lock 存在', False, FULL_LOCK)

    with open(NPM_LOCK, encoding='utf-8') as f:
        npm = json.load(f)

    components = []

    # ---- Python 依赖 ----
    record('两份 Python 清单包集合一致', set(ranges) == set(locked),
           '仅区间=%s / 仅lock=%s'
           % (sorted(set(ranges) - set(locked)), sorted(set(locked) - set(ranges))))
    for name in sorted(set(locked)):
        version = locked[name]
        record('lock 中 %s 已固定版本' % name, version is not None, version)
        if name in ranges:
            cons = ranges[name]
            record('lock 的 %s==%s 落在兼容区间内' % (name, version),
                   satisfies(version, cons),
                   '区间=%s' % ','.join('%s%s' % (o, w) for o, w in cons))
        raw_license = PY_LICENSES.get(name, 'UNKNOWN')
        status, _ = classify_license(raw_license)
        components.append({
            'type': 'library',
            'name': name,
            'version': version,
            'bom-ref': 'pypi:%s@%s' % (name, version),
            'purl': 'pkg:pypi/%s@%s' % (name, version),
            'ecosystem': 'pypi',
            'license': raw_license,
            'license_status': status,
            'source': 'perfara/requirements.lock',
            'declared_range': ['%s%s' % (o, w) for o, w in ranges.get(name, [])],
        })
        record('%s 许可证为宽松许可证' % name, status != 'non-permissive',
               raw_license, warn=(status == 'unknown'))

    # ---- 前端依赖 ----
    pkgs = npm.get('packages') or {}
    root_license = pkgs.get('', {}).get('license')
    root_status, _ = classify_license(root_license)
    record('npm 根包许可证为宽松许可证', root_status != 'non-permissive',
           root_license, warn=(root_status == 'unknown'))
    npm_count = 0
    for key, meta in sorted(pkgs.items()):
        if not key:
            continue
        name = npm_name(key)
        version = meta.get('version')
        resolved = meta.get('resolved')
        integrity = meta.get('integrity')
        raw_license = meta.get('license') or meta.get('licenses') or 'UNKNOWN'
        if isinstance(raw_license, list):
            raw_license = ' OR '.join(
                str(x.get('type', x)) if isinstance(x, dict) else str(x) for x in raw_license)
        status, _ = classify_license(raw_license)
        npm_count += 1
        comp = {
            'type': 'library',
            'name': name,
            'version': version,
            'bom-ref': 'npm:%s@%s' % (name, version),
            'purl': 'pkg:npm/%s@%s' % (name, version) if version else 'pkg:npm/%s' % name,
            'ecosystem': 'npm',
            'license': raw_license,
            'license_status': status,
            'source': '_client_src/app/package-lock.json',
            'dev': bool(meta.get('dev')),
        }
        components.append(comp)
        record('npm 包 %s 有 resolved' % name, bool(resolved), resolved)
        record('npm 包 %s 有合规 integrity' % name,
               bool(INTEGRITY_RE.match(str(integrity).strip())) if integrity else False,
               integrity)
        record('npm 包 %s 许可证为宽松许可证' % name, status != 'non-permissive',
               raw_license, warn=(status == 'unknown'))
    record('package-lock 至少包含一个实际依赖', npm_count > 0, '%d 个' % npm_count)

    # ---- 写 SBOM ----
    os.makedirs(OUT_DIR, exist_ok=True)
    sbom = {
        'bomFormat': 'SBOM',
        'specVersion': '1.0',
        'version': 1,
        'metadata': {
            'generated_at': datetime.now(timezone.utc).isoformat(),
            'generator': 'tools/dependency_audit.py',
            'target': 'perfara',
            'inputs': ['perfara/requirements.txt', 'perfara/requirements.lock',
                       '_client_src/app/package-lock.json'],
            'license_policy': {
                'permissive_whitelist': sorted(PERMISSIVE),
                'non_permissive_keywords': list(NON_PERMISSIVE),
            },
        },
        'components': components,
        'summary': {
            'total_components': len(components),
            'python': len(locked),
            'npm': npm_count,
            'licenses': {},
        },
    }
    for c in components:
        key = '%s (%s)' % (c['license'], c['license_status'])
        sbom['summary']['licenses'][key] = sbom['summary']['licenses'].get(key, 0) + 1
    try:
        with open(OUT, 'w', encoding='utf-8') as f:
            json.dump(sbom, f, ensure_ascii=False, indent=2)
            f.write('\n')
        with open(OUT, encoding='utf-8') as f:
            back = json.load(f)
        ok = back.get('summary', {}).get('total_components') == len(components)
        record('SBOM 已写入并可重新解析', ok, OUT)
    except Exception as e:  # noqa: BLE001
        record('SBOM 已写入并可重新解析', False, '%s: %s' % (type(e).__name__, e))

    # ---- 人类可读摘要 ----
    print('\n--- SBOM 摘要 ---')
    print('组件总数: %d（Python %d / npm %d）' % (len(components), len(locked), npm_count))
    for k in sorted(sbom['summary']['licenses']):
        print('  许可证 %-28s %d' % (k, sbom['summary']['licenses'][k]))
    print('  输出: %s' % OUT)

    p = sum(1 for _, lv, _ in results if lv == 'PASS')
    f = sum(1 for _, lv, _ in results if lv == 'FAIL')
    w = sum(1 for _, lv, _ in results if lv == 'WARN')
    print('\nRESULT: %d PASS / %d FAIL / %d WARN' % (p, f, w))
    for name, lv, detail in results:
        if lv == 'FAIL':
            print('  FAIL: %s  %s' % (name, detail))
    return 1 if f else 0


if __name__ == '__main__':
    sys.exit(main())
