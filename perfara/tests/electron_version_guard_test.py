#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Electron 版本守卫的负向测试（P1-2）。

不能只测「当前版本通过」——那证明不了守卫有效。这里用临时目录构造
模拟运行时，验证守卫确实能抓到：
  · EOL 版本（Electron 28）
  · 声明版本与 exe 内嵌版本不一致
  · version 文件缺失/不一致
  · 业务数据（app.asar）被误删
  · 运行时文件缺失

用法：python perfara/tests/electron_version_guard_test.py
"""
import importlib.util
import json
import os
import shutil
import sys
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(os.path.dirname(HERE))  # perfara/tests -> 项目根
sys.path.insert(0, HERE)

spec = importlib.util.spec_from_file_location(
    'check_electron_version', os.path.join(ROOT, 'tools', 'check_electron_version.py')
)
guard = importlib.util.module_from_spec(spec)
spec.loader.exec_module(guard)

# 守卫会联网取 Electron EOL 日程。同一份测试在联网机上走「官方日程」分支、
# 离线机上走「内置表」分支，EOL 版本的拒绝字样不同，导致批量跑偶发 FAIL
# （2026-12-15 弱网同步的全量回归首次暴露）。这里把网络打桩为不可用，
# 固定走内置表；官方日程的解析另用纯函数覆盖（见下方 eol_of 用例）。
def _offline_urlopen(*_a, **_k):
    raise OSError('测试强制离线：固定走内置 EOL 表')

guard.urllib.request.urlopen = _offline_urlopen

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


# ── EOL 日期判定 ────────────────────────────────────────────────────────────
check('Electron 28 不在已知支持表（应视作 EOL）',
      guard.eol_of('28')[0] is None, guard.eol_of('28'))
check('Electron 45 有 EOL 日期', bool(guard.eol_of('45')[0]))
# 联网日程分支用纯函数覆盖：把官方日程直接传进去，不依赖外网。
check('官方日程能被 eol_of 解析',
      guard.eol_of('45', [{'version': '45.0.0', 'eolDate': '2027-04-27T00:00:00Z'}]) ==
      ('2027-04-27', 'official schedule'))


# ── 构造最小运行时做端到端守卫测试 ──────────────────────────────────────────
def make_runtime(root, version, exe_version, with_version_file=True, with_asar=True):
    os.makedirs(os.path.join(root, 'resources', 'weaknet'), exist_ok=True)
    with open(os.path.join(root, 'electron-version.json'), 'w', encoding='utf-8') as f:
        json.dump({'electron': version, 'exe': 'Perfara.exe'}, f)
    if with_version_file:
        with open(os.path.join(root, 'version'), 'w', encoding='ascii') as f:
            f.write(version)
    # exe 只需含版本串即可（守卫按字节正则匹配）
    with open(os.path.join(root, 'Perfara.exe'), 'wb') as f:
        f.write(('Electron/%s Chrome/156.0.0.0' % exe_version).encode())
    if with_asar:
        with open(os.path.join(root, 'resources', 'app.asar'), 'wb') as f:
            f.write(b'x')
        with open(os.path.join(root, 'resources', 'weaknet', 'WeakNet.exe'), 'wb') as f:
            f.write(b'x')
    # 补齐运行时文件（内容无关，只查存在）
    for n in ('chrome_100_percent.pak', 'chrome_200_percent.pak', 'd3dcompiler_47.dll',
              'dxcompiler.dll', 'electron_wer.dll', 'ffmpeg.dll', 'icudtl.dat',
              'libEGL.dll', 'libGLESv2.dll', 'resources.pak',
              'snapshot_blob.bin', 'v8_context_snapshot.bin',
              'vk_swiftshader.dll', 'vk_swiftshader_icd.json', 'vulkan-1.dll'):
        with open(os.path.join(root, n), 'wb') as f:
            f.write(b'x')


def run_guard(root):
    """替换守卫的 COLLECTOR 指向临时目录，跑一次，返回 (rc, 输出)。"""
    guard.COLLECTOR = root
    guard.MANIFEST = os.path.join(root, 'electron-version.json')
    import io
    from contextlib import redirect_stdout
    buf = io.StringIO()
    old_pass, old_fail = guard.PASS, guard.FAIL
    guard.PASS = 0
    guard.FAIL = 0
    with redirect_stdout(buf):
        rc = guard.main()
    out = buf.getvalue()
    guard.PASS, guard.FAIL = old_pass, old_fail
    return rc, out


tmp = tempfile.mkdtemp(prefix='perfara_electron_guard_')
try:
    # 1. 正常版本
    r1 = os.path.join(tmp, 'ok')
    os.makedirs(r1)
    make_runtime(r1, '45.5.0', '45.5.0')
    rc, out = run_guard(r1)
    check('正常版本通过守卫', rc == 0, out)

    # 2. EOL 版本（28.x）
    r2 = os.path.join(tmp, 'eol')
    os.makedirs(r2)
    make_runtime(r2, '28.3.3', '28.3.3')
    rc, out = run_guard(r2)
    # 固定离线后 28 不在内置表，守卫以「已知 EOL 日期 FAIL」拒绝（联网时才是
    # 「运行时未 EOL」）；断言按内置表口径，不再随网络可用性漂移。
    check('EOL 版本被拒绝', rc != 0 and '已知 EOL 日期' in out, out)

    # 3. 版本漂移：声明 45，exe 内嵌 28
    r3 = os.path.join(tmp, 'mismatch')
    os.makedirs(r3)
    make_runtime(r3, '45.5.0', '28.3.3')
    rc, out = run_guard(r3)
    check('exe 版本漂移被检出',
          rc != 0 and 'exe 内嵌 Electron 版本与声明一致' in out, out)

    # 4. version 文件不一致
    r4 = os.path.join(tmp, 'vfile')
    os.makedirs(r4)
    make_runtime(r4, '45.5.0', '45.5.0')
    with open(os.path.join(r4, 'version'), 'w', encoding='ascii') as f:
        f.write('1.0.0')
    rc, out = run_guard(r4)
    check('version 文件漂移被检出',
          rc != 0 and 'version 文件与声明一致' in out, out)

    # 5. app.asar 缺失
    r5 = os.path.join(tmp, 'noasar')
    os.makedirs(r5)
    make_runtime(r5, '45.5.0', '45.5.0', with_asar=False)
    rc, out = run_guard(r5)
    check('app.asar 缺失被检出', rc != 0 and 'app.asar 存在' in out, out)

    # 6. 运行时 dll 缺失
    r6 = os.path.join(tmp, 'nodll')
    os.makedirs(r6)
    make_runtime(r6, '45.5.0', '45.5.0')
    os.remove(os.path.join(r6, 'icudtl.dat'))
    rc, out = run_guard(r6)
    check('运行时文件缺失被检出', rc != 0 and '运行时文件齐全' in out, out)

    # 7. 无声明文件（但有 exe，确保不落入「运行时未构建」的 SKIP 分支）
    r7 = os.path.join(tmp, 'nomanifest')
    os.makedirs(r7)
    with open(os.path.join(r7, 'Perfara.exe'), 'wb') as f:
        f.write(b'Electron/45.5.0 Chrome/156.0.0.0')
    rc, out = run_guard(r7)
    check('无版本声明被拒绝', rc != 0 and 'electron-version.json 存在' in out, out)

    # 8. 无运行时（CI 干净 checkout）应 SKIP 而非 FAIL
    r8 = os.path.join(tmp, 'ci_clean')
    os.makedirs(r8)
    rc, out = run_guard(r8)
    check('CI 干净 checkout 时 SKIP', rc == 0 and 'SKIP' in out, out)

finally:
    shutil.rmtree(tmp, ignore_errors=True)

print('\n%d PASS / %d FAIL' % (PASS, FAIL))
sys.exit(1 if FAIL else 0)
