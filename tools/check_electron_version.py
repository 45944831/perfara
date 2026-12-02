#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Electron 运行时版本与 EOL 守卫（P1-2）。

防止再次出现「运行时 EOL 了没人知道、版本还查不到」：

1. ``electron-version.json`` 声明的版本，必须与 ``version`` 文件、exe 内嵌的
   ``Electron/x.y.z`` / ``Chrome/x.y...`` 三者一致；
2. 声明版本不能已 EOL（EOL 日期查官方 releases.electronjs.org；离线时用内置表兜底）；
3. exe 文件名必须与声明一致（项目用 Perfara.exe，不能退回 electron.exe）；
4. 运行时文件齐全（缺 dll/pak 会导致启动失败，静态可检）。

用法：python tools/check_electron_version.py
"""
import datetime
import json
import os
import re
import sys
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
COLLECTOR = os.path.join(ROOT, 'perfara', 'collector')
MANIFEST = os.path.join(COLLECTOR, 'electron-version.json')

# 内置兜底表（截至 2026-12-02；联网失败时用，避免守卫在离线 CI 直接失效）
# 来源：https://releases.electronjs.org/schedule.json
KNOWN_EOL = {
    '43': '2027-01-05',
    '44': '2027-03-02',
    '45': '2027-04-27',
    '46': '2027-06-15',
}
SCHEDULE_URL = 'https://releases.electronjs.org/schedule.json'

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


def eol_of(major, schedule=None):
    """返回 (eol_date, 来源)。联网失败时退回内置表。"""
    if schedule:
        for item in schedule:
            v = str(item.get('version', ''))
            if v.split('.')[0] == major and item.get('eolDate'):
                return item['eolDate'][:10], 'official schedule'
    return KNOWN_EOL.get(major), 'builtin table'


def main():
    # 干净 checkout / CI 不含 Electron 运行时（collector/ 是构建产物，不入库；
    # CI 只创建 resources/reports 用于放 echarts.min.js），此时 SKIP 而不是 FAIL。
    # 发布闸门在有完整产物的工作机上严格校验。
    if not os.path.isfile(os.path.join(COLLECTOR, 'Perfara.exe')):
        print('  SKIP Electron 运行时未构建（无 Perfara.exe；CI 干净 checkout 属正常）')
        return 0
    if not os.path.isfile(MANIFEST):
        check('electron-version.json 存在', False, '缺失：无法追溯运行时版本')
        print('\n%d PASS / %d FAIL' % (PASS, FAIL))
        return 1
    with open(MANIFEST, encoding='utf-8') as f:
        mf = json.load(f)
    version = str(mf.get('electron', '')).strip()
    check('声明版本号非空', bool(version), mf)
    if not version:
        print('\n%d PASS / %d FAIL' % (PASS, FAIL))
        return 1

    major = version.split('.')[0]

    # 1. version 文件
    vfile = os.path.join(COLLECTOR, 'version')
    actual_vfile = ''
    if os.path.isfile(vfile):
        with open(vfile, encoding='ascii', errors='replace') as f:
            actual_vfile = f.read().strip()
    check('version 文件与声明一致', actual_vfile == version,
          '文件=%r 声明=%r' % (actual_vfile, version))

    # 2. exe 内嵌 Electron / Chromium 版本（UTF-8/ASCII 字节串，直接正则）
    exe = os.path.join(COLLECTOR, str(mf.get('exe') or 'Perfara.exe'))
    check('exe 存在', os.path.isfile(exe), exe)
    embedded_electron = ''
    embedded_chrome = ''
    if os.path.isfile(exe):
        with open(exe, 'rb') as f:
            blob = f.read()
        m = re.search(rb'Electron/([0-9][0-9.]+)', blob)
        if m:
            embedded_electron = m.group(1).decode('ascii', 'replace')
        c = re.search(rb'Chrome/([0-9][0-9.]+)', blob)
        if c:
            embedded_chrome = c.group(1).decode('ascii', 'replace')
        check('exe 内嵌 Electron 版本与声明一致',
              embedded_electron == version,
              'exe=%r 声明=%r' % (embedded_electron, version))
        check('exe 内嵌 Chromium 版本非空', bool(embedded_chrome), embedded_chrome)

    # 3. EOL
    schedule = None
    try:
        req = urllib.request.Request(SCHEDULE_URL, headers={'User-Agent': 'perfara-eol-guard'})
        with urllib.request.urlopen(req, timeout=15) as resp:
            schedule = json.loads(resp.read().decode('utf-8'))
    except Exception:
        pass  # 离线时静默降级到内置表
    eol, src = eol_of(major, schedule)
    check('已知 EOL 日期', bool(eol), 'major=%s' % major)
    if eol:
        today = datetime.date.today().isoformat()
        check('运行时未 EOL（%s，来源：%s）' % (eol, src), today < eol,
              '今天=%s EOL=%s' % (today, eol))

    # 4. 运行时文件齐全（文件清单按 Electron 官方 win32-x64 包）
    required = (
        'Perfara.exe', 'chrome_100_percent.pak', 'chrome_200_percent.pak',
        'd3dcompiler_47.dll', 'dxcompiler.dll', 'electron_wer.dll', 'ffmpeg.dll',
        'icudtl.dat', 'libEGL.dll', 'libGLESv2.dll', 'resources.pak',
        'snapshot_blob.bin', 'v8_context_snapshot.bin', 'version',
        'vk_swiftshader.dll', 'vk_swiftshader_icd.json', 'vulkan-1.dll',
    )
    missing = [n for n in required if not os.path.isfile(os.path.join(COLLECTOR, n))]
    # Electron 45+ 不再带 libEGL/libGLESv2，改为 dxcompiler；按版本动态判定
    if int(major or 0) >= 40:
        missing = [n for n in missing if n not in ('libEGL.dll', 'libGLESv2.dll')]
    else:
        missing = [n for n in missing if n not in ('dxcompiler.dll', 'electron_wer.dll')]
    check('运行时文件齐全', not missing, '缺失: %s' % missing)

    # 5. 业务数据仍在（防止升级脚本误删 resources）
    check('app.asar 存在',
          os.path.isfile(os.path.join(COLLECTOR, 'resources', 'app.asar')))
    check('weaknet 引擎存在',
          os.path.isfile(os.path.join(COLLECTOR, 'resources', 'weaknet', 'WeakNet.exe')))

    print('\n%d PASS / %d FAIL' % (PASS, FAIL))
    return 1 if FAIL else 0


if __name__ == '__main__':
    sys.exit(main())
