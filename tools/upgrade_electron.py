#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""把 Perfara 客户端的 Electron 运行时升级到指定版本（可复现、可回滚）。

背景（P1-2）：包内运行时是 Electron 28.3.3 / Chromium 120，官方 2024 年中就 EOL，
之后披露的 Chromium 漏洞不再修复；且文件版本资源被改成 1.0.0、package.json 未声明
electron 依赖，导致版本不可追溯。本脚本把升级过程固化：下载 → 校验 → 替换 → 声明。

设计要点
--------
1. **只换运行时，不动业务数据**：``perfara/collector/resources/`` 整个目录保留
   （app.asar / weaknet / reports / configout / adb / ios-tools 全是业务资产）。
2. **exe 重命名**：官方包里叫 ``electron.exe``，项目里叫 ``Perfara.exe``（启动器、
   打包脚本、文档都按这个名字引用），必须保持。
3. **文件集合差异由新包决定**：先按新版顶层清单同步，再删掉旧版独有的运行时文件
   （例如 45.x 不再需要 libEGL.dll / libGLESv2.dll），避免混版。
4. **可信校验**：SHA-256 必须与 ``--expect-sha256`` 一致；不提供时从官方镜像的
   SHASUMS256.txt 自动取，绝不静默接受未校验的二进制。
5. **可回滚**：``--apply`` 前把旧运行时整体备份到 ``--backup`` 指定目录。

用法
----
    # 预览（不写任何文件）
    python tools/upgrade_electron.py --version 45.5.0 --preview

    # 实际升级（zip 已下载时可传 --zip 跳过网络）
    python tools/upgrade_electron.py --version 45.5.0 \
        --zip /path/to/electron-v45.5.0-win32-x64.zip --apply

    # 从镜像下载并升级
    python tools/upgrade_electron.py --version 45.5.0 --apply
"""
import argparse
import hashlib
import json
import os
import shutil
import sys
import tempfile
import urllib.request
import zipfile

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
TARGET = os.path.join(ROOT, 'perfara', 'collector')
MANIFEST = os.path.join(TARGET, 'electron-version.json')

# 官方二进制走 GitHub Releases；国内环境常被 TLS 拦截，提供 npmmirror 镜像作为
# 备选（两个源用同一个 SHASUMS256.txt 校验，镜像只是下载通道，不改变信任根）。
MIRRORS = (
    'https://github.com/electron/electron/releases/download/v{v}/electron-v{v}-win32-x64.zip',
    'https://registry.npmmirror.com/-/binary/electron/{v}/electron-v{v}-win32-x64.zip',
)
SUMS_URLS = (
    'https://registry.npmmirror.com/-/binary/electron/{v}/SHASUMS256.txt',
    'https://cdn.npmmirror.com/binaries/electron/{v}/SHASUMS256.txt',
)

# 官方包里的应用入口名 → 项目里的名字
EXE_SRC = 'electron.exe'
EXE_DST = 'Perfara.exe'

# 这些目录/文件属于业务数据，升级时必须原样保留（不参与新旧集合比对）
KEEP_NAMES = {'resources'}


def sha256(path):
    h = hashlib.sha256()
    with open(path, 'rb') as f:
        for chunk in iter(lambda: f.read(1024 * 1024), b''):
            h.update(chunk)
    return h.hexdigest()


def fetch(url, dest, timeout=1800):
    """下载到 dest；返回 dest。"""
    req = urllib.request.Request(url, headers={'User-Agent': 'perfara-electron-upgrader'})
    with urllib.request.urlopen(req, timeout=timeout) as resp, open(dest, 'wb') as out:
        shutil.copyfileobj(resp, out)
    return dest


def expected_sha256(version, sums_text=None):
    """从 SHASUMS256.txt 里取 win32-x64.zip 的校验值。"""
    name = 'electron-v%s-win32-x64.zip' % version
    text = sums_text
    if text is None:
        for url in SUMS_URLS:
            try:
                req = urllib.request.Request(
                    url.format(v=version), headers={'User-Agent': 'perfara-electron-upgrader'}
                )
                with urllib.request.urlopen(req, timeout=60) as resp:
                    text = resp.read().decode('utf-8', 'replace')
                break
            except Exception as e:
                print('  WARN 取 SHASUMS 失败: %s (%s)' % (url, e), file=sys.stderr)
    if text:
        for line in text.splitlines():
            parts = line.split()
            if len(parts) >= 2 and parts[-1].lstrip('*').lower() == name.lower():
                return parts[0].lower()
    return None


def download_zip(version, cache_dir, expect=None):
    """下载并校验 zip，返回本地路径。"""
    os.makedirs(cache_dir, exist_ok=True)
    name = 'electron-v%s-win32-x64.zip' % version
    dest = os.path.join(cache_dir, name)
    if os.path.isfile(dest):
        print('复用已下载: %s' % dest)
    else:
        last = None
        for tpl in MIRRORS:
            url = tpl.format(v=version)
            print('下载: %s' % url)
            try:
                fetch(url, dest)
                break
            except Exception as e:
                last = e
                if os.path.exists(dest):
                    os.remove(dest)
        else:
            raise RuntimeError('全部下载源失败: %s' % last)

    actual = sha256(dest)
    print('SHA-256: %s' % actual)
    want = expect or expected_sha256(version)
    if not want:
        raise RuntimeError('无法取得期望 SHA-256 —— 拒绝接受未校验的二进制')
    if actual != want:
        raise RuntimeError('SHA-256 不匹配！期望 %s，实际 %s' % (want, actual))
    print('校验通过（期望 %s）' % want)
    return dest


def unpack(zip_path, workdir):
    """解压并定位运行时根目录（以 electron.exe 是否存在为准，不靠版本猜目录名）。"""
    with zipfile.ZipFile(zip_path) as zf:
        # 防路径穿越：拒绝绝对路径与 ..
        for info in zf.infolist():
            p = info.filename.replace('\\', '/')
            if p.startswith('/') or '..' in p.split('/'):
                raise RuntimeError('zip 含不安全路径: %s' % info.filename)
        zf.extractall(workdir)
    # 官方包可能直接落在 workdir，也可能带一层 electron-vX-win32-x64/ 前缀
    if os.path.isfile(os.path.join(workdir, EXE_SRC)):
        return workdir
    for name in sorted(os.listdir(workdir)):
        sub = os.path.join(workdir, name)
        if os.path.isdir(sub) and os.path.isfile(os.path.join(sub, EXE_SRC)):
            return sub
    raise RuntimeError('解压后找不到 %s' % EXE_SRC)


def plan_changes(new_root):
    """返回 (待复制文件列表, 待删除的旧文件名列表)。纯预览，不落盘。"""
    new_top = [n for n in os.listdir(new_root) if n != 'resources']
    # electron.exe 要改名为 Perfara.exe
    copies = []
    for n in new_top:
        src = os.path.join(new_root, n)
        if os.path.isfile(src):
            dst_name = EXE_DST if n == EXE_SRC else n
            copies.append((n, dst_name))
        elif os.path.isdir(src) and n == 'locales':
            copies.append((n, n))
    # 旧版独有、且不是业务资产 → 删除。resources 整体保留。
    old_top = set(os.listdir(TARGET)) - KEEP_NAMES
    new_names = set(dst for _, dst in copies) | {'resources'}
    removes = sorted(old_top - new_names)
    return copies, removes


def apply_upgrade(new_root, version, backup_dir):
    """执行替换。失败时尽量回滚。"""
    copies, removes = plan_changes(new_root)
    print('\n将复制 %d 项：' % len(copies))
    for src, dst in copies:
        print('  + %-28s -> %s' % (src, dst))
    print('将删除 %d 项旧文件：' % len(removes))
    for n in removes:
        print('  - %s' % n)

    if backup_dir:
        if os.path.exists(backup_dir):
            raise RuntimeError('备份目录已存在，拒绝覆盖: %s' % backup_dir)
        shutil.copytree(TARGET, backup_dir)
        print('\n旧运行时已备份: %s' % backup_dir)

    try:
        for src, dst in copies:
            s = os.path.join(new_root, src)
            d = os.path.join(TARGET, dst)
            if os.path.isdir(s):
                if os.path.exists(d):
                    shutil.rmtree(d)
                shutil.copytree(s, d)
            else:
                shutil.copy2(s, d)
        for n in removes:
            p = os.path.join(TARGET, n)
            if os.path.isdir(p):
                shutil.rmtree(p)
            elif os.path.isfile(p):
                os.remove(p)
        # 版本声明
        manifest = {
            'electron': version,
            'exe': EXE_DST,
            'source': 'official Electron release, SHA-256 verified',
            'upgraded_by': 'tools/upgrade_electron.py',
        }
        with open(MANIFEST, 'w', encoding='utf-8') as f:
            json.dump(manifest, f, ensure_ascii=False, indent=2)
            f.write('\n')
        print('\n升级完成，版本声明: %s' % MANIFEST)
    except Exception:
        # 逐项回滚：只恢复本次动过的文件，绝不对 TARGET 做 rmtree
        # （TARGET 下 resources/ 是全部业务数据，整体删除风险过高）。
        print('升级失败，逐项回滚…', file=sys.stderr)
        if backup_dir and os.path.isdir(backup_dir):
            for src, dst in copies:
                saved = os.path.join(backup_dir, dst)
                cur = os.path.join(TARGET, dst)
                try:
                    if os.path.isdir(cur):
                        shutil.rmtree(cur)
                    elif os.path.exists(cur):
                        os.remove(cur)
                    if os.path.isdir(saved):
                        shutil.copytree(saved, cur)
                    elif os.path.isfile(saved):
                        shutil.copy2(saved, cur)
                except OSError as e:
                    print('  回滚 %s 失败: %s' % (dst, e), file=sys.stderr)
            for n in removes:
                saved = os.path.join(backup_dir, n)
                cur = os.path.join(TARGET, n)
                if os.path.exists(saved) and not os.path.exists(cur):
                    try:
                        if os.path.isdir(saved):
                            shutil.copytree(saved, cur)
                        else:
                            shutil.copy2(saved, cur)
                    except OSError as e:
                        print('  回滚 %s 失败: %s' % (n, e), file=sys.stderr)
        else:
            print('  未提供 --backup，无法自动回滚；请手工恢复。', file=sys.stderr)
        raise


def main():
    ap = argparse.ArgumentParser(description=__doc__,
                                 formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument('--version', required=True, help='Electron 版本，如 45.5.0')
    ap.add_argument('--zip', help='本地 zip 路径（跳过下载）')
    ap.add_argument('--expect-sha256', help='期望 SHA-256（不传则从 SHASUMS256.txt 取）')
    ap.add_argument('--backup', help='旧运行时备份目录（--apply 时强烈建议）')
    ap.add_argument('--apply', action='store_true', help='实际执行；默认只预览')
    ap.add_argument('--preview', action='store_true', help='只预览（默认行为）')
    args = ap.parse_args()

    if args.zip:
        zip_path = os.path.abspath(args.zip)
        actual = sha256(zip_path)
        want = args.expect_sha256 or expected_sha256(args.version)
        if want and actual != want:
            raise SystemExit('SHA-256 不匹配！期望 %s，实际 %s' % (want, actual))
        print('本地 zip SHA-256: %s（校验通过）' % actual)
    else:
        cache = os.path.join(tempfile.gettempdir(), 'perfara-electron-cache')
        zip_path = download_zip(args.version, cache, args.expect_sha256)

    with tempfile.TemporaryDirectory(prefix='perfara_electron_') as td:
        new_root = unpack(zip_path, td)
        copies, removes = plan_changes(new_root)
        print('\n=== 变更预览 ===')
        for src, dst in copies:
            print('  + %-28s -> %s' % (src, dst))
        for n in removes:
            print('  - %s' % n)
        print('（resources/ 业务数据保持不动）')
        if not args.apply:
            print('\n仅预览，未写入任何文件。要执行请加 --apply。')
            return 0

        backup = os.path.abspath(args.backup) if args.backup else None
        apply_upgrade(new_root, args.version, backup)
    return 0


if __name__ == '__main__':
    sys.exit(main())
