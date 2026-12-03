#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""发布统一闸门：把散落在多处的发版校验串成一条可执行的链。

背景（P0-3）：脱敏扫描、资产校验、清单生成原本是各自独立的脚本，
make_release_zip.py 只硬校验了「报告资源白名单 + 弱网引擎 hash」。
漏跑任何一步都可能把真实设备信息或旧版本源码发到 GitHub，且事后无法追溯。

两段式：
  --pre  <源目录>           打包前：静态守卫 + 依赖审计 + 生成 BUILD_MANIFEST.json
  --post <zip路径>          打包后：脱敏扫描 + 校验清单确实进了包

退出码：0 = 全通过；1 = 有 FAIL；2 = 参数错误。
用法：
    python tools/release_gate.py --pre perfara
    python tools/release_gate.py --post release/out.zip
"""
import hashlib
import io
import json
import os
import subprocess
import sys
from datetime import datetime, timezone

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
MANIFEST_NAME = 'BUILD_MANIFEST.json'

# 打包前必须全绿的静态守卫（与 CI regression job 同源，避免「CI 绿但发版漏跑」）
PRE_CHECKS = (
    ('Electron 版本与 EOL', 'check_electron_version.py'),
    ('版本口径三处一致', 'check_version_scheme_sync.py'),
    ('测试登记完整', 'check_test_registration.py'),
    ('图表配置同步', 'check_chart_sync.py'),
    ('spec 清单同步', 'check_spec_sync.py'),
    ('SPA 产物安全（内联 echarts XSS）', 'check_spa_dist_patched.py'),
    ('脱敏规则同步', 'check_redaction_sync.py'),
    ('依赖版本一致', 'check_requirements_sync.py'),
    ('依赖安全 / SBOM', 'dependency_audit.py'),
)


def _run(script, *args):
    cmd = [sys.executable, os.path.join(HERE, script)] + list(args)
    try:
        p = subprocess.run(cmd, cwd=ROOT, capture_output=True, text=True,
                           encoding='utf-8', errors='replace', timeout=180)
    except Exception as e:
        return False, '执行失败: %r' % (e,)
    tail = (p.stdout or '') + (p.stderr or '')
    return p.returncode == 0, tail.strip().splitlines()[-6:] if tail.strip() else ['(无输出)']


def _sha256(path):
    h = hashlib.sha256()
    with open(path, 'rb') as f:
        for chunk in iter(lambda: f.read(1 << 20), b''):
            h.update(chunk)
    return h.hexdigest()


def build_manifest(src):
    """记录 backend 源码 + chart-configs 的 sha256，供事后追溯这个包由哪份源码构建。"""
    files = {}
    backend = os.path.join(src, 'backend')
    if os.path.isdir(backend):
        for root, dirs, names in os.walk(backend):
            dirs[:] = [d for d in dirs if d != '__pycache__']
            for name in names:
                if not name.endswith('.py'):
                    continue
                fp = os.path.join(root, name)
                rel = os.path.relpath(fp, src).replace('\\', '/')
                files[rel] = {'sha256': _sha256(fp), 'bytes': os.path.getsize(fp)}
    configs = os.path.join(backend, 'chart-configs')
    if os.path.isdir(configs):
        for name in sorted(os.listdir(configs)):
            if not name.endswith('.json'):
                continue
            fp = os.path.join(configs, name)
            rel = os.path.relpath(fp, src).replace('\\', '/')
            files[rel] = {'sha256': _sha256(fp), 'bytes': os.path.getsize(fp)}

    # 真值版本：包外 version.txt 优先，其次源码常量
    version = ''
    vt = os.path.join(src, 'collector', 'resources', 'version.txt')
    if os.path.isfile(vt):
        version = io.open(vt, encoding='utf-8').read().strip()
    if not version:
        av = os.path.join(ROOT, '_client_src', 'app', 'src', 'app-version.js')
        if os.path.isfile(av):
            import re
            m = re.search(r"APP_VERSION\s*:\s*'([^']+)'", io.open(av, encoding='utf-8').read())
            version = m.group(1) if m else ''

    return {
        'schema': 1,
        'generated_at': datetime.now(timezone.utc).isoformat(timespec='seconds'),
        'version': version,
        'note': '本包由下列源码构建；sha256 用于事后追溯，不代表这些文件原样进包（Python 会被编译成 pyc）。',
        'source_files': files,
    }


def preflight(src):
    if not os.path.isdir(src):
        print('错误：源目录不存在:', src)
        return 2
    failures = 0
    print('=== 发布闸门 · 打包前 ===')
    print('源目录:', src)
    for name, script in PRE_CHECKS:
        ok, tail = _run(script)
        print(('  PASS ' if ok else '  FAIL ') + name)
        if not ok:
            failures += 1
            for line in tail:
                print('       ' + line)

    manifest = build_manifest(src)
    out = os.path.join(src, MANIFEST_NAME)
    with io.open(out, 'w', encoding='utf-8', newline='\n') as f:
        json.dump(manifest, f, ensure_ascii=False, indent=2, sort_keys=True)
        f.write('\n')
    print('  清单已生成: %s（version=%s, %d 个源文件）'
          % (out, manifest['version'] or '(未知)', len(manifest['source_files'])))

    # S-2：把 dependency_audit.py 刚生成的 SBOM 复制进包，随发布包分发。
    # dependency_audit 是 PRE_CHECKS 的最后一项，此时产物一定已刷新。
    sbom_src = os.path.join(ROOT, 'perfara', 'tests', '_run_out', 'security', 'sbom.json')
    sbom_dst = os.path.join(src, 'SBOM.json')
    if os.path.isfile(sbom_src):
        import shutil
        shutil.copyfile(sbom_src, sbom_dst)
        print('  SBOM 已随包: %s' % sbom_dst)
    else:
        print('  NOTE SBOM 未生成（dependency_audit 产物缺失），本次包不含 SBOM')

    # D-2/D-3：数据保留只提示，不在发布流程里删用户数据。
    ok, tail = _run('prune_data.py')
    stale = [ln for ln in tail if '将删除' in ln]
    if stale:
        print('  NOTE 存在可清理的过期数据（发布流程不会自动删除）:')
        for ln in stale[:3]:
            print('       ' + ln.strip())

    print('打包前闸门: %d 项失败' % failures)
    return 1 if failures else 0


def postflight(zip_path):
    if not os.path.isfile(zip_path):
        print('错误：找不到发布包:', zip_path)
        return 2
    failures = 0
    print('=== 发布闸门 · 打包后 ===')
    print('发布包:', zip_path)

    ok, tail = _run('scan_package.py', zip_path)
    print(('  PASS ' if ok else '  FAIL ') + '脱敏扫描（含 app.asar 全量）')
    if not ok:
        failures += 1
        for line in tail:
            print('       ' + line)

    import zipfile
    try:
        with zipfile.ZipFile(zip_path) as zf:
            names = set(zf.namelist())
            hit = [n for n in names if n.endswith('/' + MANIFEST_NAME) or n == MANIFEST_NAME]
            ok = bool(hit)
            print(('  PASS ' if ok else '  FAIL ') + 'BUILD_MANIFEST 已入包')
            if not ok:
                failures += 1
                print('       发布包内找不到 ' + MANIFEST_NAME)
            else:
                m = json.loads(zf.read(hit[0]).decode('utf-8'))
                print('       版本=%s，源文件 %d 个'
                      % (m.get('version', '?'), len(m.get('source_files', {}))))
                # 当前工作区源码若与清单不一致，提示但不阻断（发版后源码可能继续演进）
                cur = build_manifest(os.path.join(ROOT, 'perfara'))
                old = m.get('source_files', {})
                new = cur['source_files']
                drift = sorted(k for k in set(old) & set(new)
                               if old[k]['sha256'] != new[k]['sha256'])
                if drift:
                    print('  NOTE 工作区源码已有 %d 处变更（发版后改动属正常）: %s'
                          % (len(drift), ', '.join(drift[:3])))
    except Exception as e:
        failures += 1
        print('  FAIL 读取发布包失败: %r' % (e,))

    print('打包后闸门: %d 项失败' % failures)
    return 1 if failures else 0


def main(argv):
    if len(argv) == 2 and argv[0] == '--pre':
        return preflight(os.path.abspath(argv[1]))
    if len(argv) == 2 and argv[0] == '--post':
        return postflight(os.path.abspath(argv[1]))
    print(__doc__)
    return 2


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
