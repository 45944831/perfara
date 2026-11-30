#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""便携包生命周期测试（离线、temp 目录模拟、不依赖真实 zip）。

覆盖：
  1. 构造旧版/新版目录（version.json + src/app-version.js + 假 data 文件）；
  2. 升级：替换程序文件、版本号更新、用户数据保留；
  3. 回滚：旧版程序文件 + 保留的用户数据，数据不丢；
  4. 损坏包 / 路径穿越：含 ../ 的 zip 与坏 zip 字节必须被拒绝，不得写出目录外文件；
  5. 写入失败近似：目标路径被目录占用（确定性）+ 只读目录（Windows 不稳定则 SKIP）。

退出码：0 = 无 FAIL（允许 SKIP）；1 = 有 FAIL。
"""
import json
import os
import posixpath
import re
import shutil
import sys
import tempfile
import time
import zipfile

results = []  # (name, level, detail)，level ∈ PASS/FAIL/SKIP
skips = []


def check(name, ok, detail=''):
    results.append((name, 'PASS' if ok else 'FAIL', str(detail)))
    print('  %s  %s%s' % ('PASS' if ok else 'FAIL', name,
                          ('  | ' + str(detail)[:150]) if detail else ''))


def skip(name, reason):
    results.append((name, 'SKIP', reason))
    skips.append((name, reason))
    print('  SKIP  %s  | %s' % (name, reason))


def write_text(path, text):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, 'w', encoding='utf-8') as f:
        f.write(text)


def write_bytes(path, data):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, 'wb') as f:
        f.write(data)


def read_text(path):
    with open(path, encoding='utf-8') as f:
        return f.read()


def make_src(root, version):
    """构造一个版本目录：程序文件 + 假 data 文件。"""
    write_text(os.path.join(root, 'version.json'),
               json.dumps({'version': version, 'channel': 'portable'},
                          ensure_ascii=False, indent=2) + '\n')
    write_text(os.path.join(root, 'src', 'app-version.js'),
               "// test fixture\nmodule.exports = {\n  APP_VERSION: '%s',\n};\n" % version)
    write_text(os.path.join(root, 'bin', 'program.txt'), 'PROGRAM-FILES-v%s\n' % version)
    write_text(os.path.join(root, 'README.txt'), 'fixture package %s\n' % version)
    write_bytes(os.path.join(root, 'data', 'webperf.db'),
                b'FAKE-SQLITE-USER-DATA--DO-NOT-DELETE\x00' * 8)
    write_bytes(os.path.join(root, 'data', 'prefs.json'),
                b'{"theme":"dark","uid":"demo-user-1"}')


def copy_program(src, dst):
    """只替换程序文件，data/ 由调用方单独保留。"""
    for name in os.listdir(src):
        s, d = os.path.join(src, name), os.path.join(dst, name)
        if name == 'data':
            continue
        if os.path.isdir(s):
            shutil.copytree(s, d, dirs_exist_ok=True)
        else:
            shutil.copyfile(s, d)


def data_snapshot(root):
    d = os.path.join(root, 'data')
    if not os.path.isdir(d):
        return {}
    return {f: open(os.path.join(d, f), 'rb').read()
            for f in os.listdir(d) if os.path.isfile(os.path.join(d, f))}


def restore_data(root, snap):
    d = os.path.join(root, 'data')
    os.makedirs(d, exist_ok=True)
    for name, blob in snap.items():
        write_bytes(os.path.join(d, name), blob)


def read_version(root):
    try:
        with open(os.path.join(root, 'version.json'), encoding='utf-8') as f:
            v = json.load(f)['version']
        js = read_text(os.path.join(root, 'src', 'app-version.js'))
        m = re.search(r"APP_VERSION\s*:\s*'([^']+)'", js)
        return v, (m.group(1) if m else None)
    except Exception:  # noqa: BLE001
        return None, None


def safe_extract(zip_path, dest):
    """先校验全部条目，再写文件；拒绝绝对路径、盘符、.. 与越界目标。"""
    dest_real = os.path.realpath(dest)
    with zipfile.ZipFile(zip_path) as z:
        infos = z.infolist()
        for zi in infos:
            name = zi.filename.replace('\\', '/')
            if not name or name.endswith('/'):
                continue
            if name.startswith('/') or re.match(r'^[A-Za-z]:', name):
                raise ValueError('绝对/盘符路径: %r' % zi.filename)
            parts = [p for p in name.split('/') if p]
            norm = posixpath.normpath(name)
            if '..' in parts or norm == '..' or norm.startswith('../'):
                raise ValueError('路径穿越: %r' % zi.filename)
            target = os.path.realpath(os.path.join(dest, name))
            try:
                inside = os.path.commonpath([dest_real, target]) == dest_real
            except ValueError:
                inside = False
            if not inside:
                raise ValueError('越界路径: %r' % zi.filename)
        written = []
        for zi in infos:
            name = zi.filename.replace('\\', '/')
            if not name or name.endswith('/'):
                continue
            target = os.path.join(dest, name)
            os.makedirs(os.path.dirname(target), exist_ok=True)
            with z.open(zi) as src, open(target, 'wb') as out:
                shutil.copyfileobj(src, out)
            written.append(zi.filename)
        return written


def rmtree_retry(path):
    for _ in range(6):
        shutil.rmtree(path, ignore_errors=True)
        if not os.path.exists(path):
            return
        time.sleep(0.2)


def main():
    print('=== 便携包生命周期测试 ===')
    tmp = tempfile.mkdtemp(prefix='perfara_pkg_lifecycle_')
    try:
        old_src = os.path.join(tmp, 'src_old')
        new_src = os.path.join(tmp, 'src_new')
        install = os.path.join(tmp, 'install')
        make_src(old_src, '2.0')
        make_src(new_src, '2.1')
        copy_program(old_src, install)
        shutil.copytree(os.path.join(old_src, 'data'), os.path.join(install, 'data'))

        v_json, v_js = read_version(install)
        check('构造旧版目录（version.json + app-version.js + data）',
              v_json == '2.0' and v_js == '2.0'
              and os.path.isfile(os.path.join(install, 'data', 'webperf.db')),
              'version.json=%s app-version.js=%s' % (v_json, v_js))

        # ---- 升级 ----
        print('-- 升级：替换程序、保留用户数据 --')
        snap = data_snapshot(install)
        shutil.rmtree(os.path.join(install, 'data'))
        copy_program(new_src, install)
        restore_data(install, snap)
        v_json, v_js = read_version(install)
        check('升级后版本号更新为 2.1', v_json == '2.1' and v_js == '2.1',
              'version.json=%s app-version.js=%s' % (v_json, v_js))
        check('升级后程序文件被替换',
              read_text(os.path.join(install, 'bin', 'program.txt')) == 'PROGRAM-FILES-v2.1\n')
        check('升级保留用户数据（字节级一致）', data_snapshot(install) == snap,
              sorted(snap))

        # ---- 回滚 ----
        print('-- 回滚：恢复旧版程序、保留用户数据 --')
        snap2 = data_snapshot(install)
        shutil.rmtree(os.path.join(install, 'data'))
        copy_program(old_src, install)
        restore_data(install, snap2)
        v_json, v_js = read_version(install)
        check('回滚后版本号恢复为 2.0', v_json == '2.0' and v_js == '2.0',
              'version.json=%s app-version.js=%s' % (v_json, v_js))
        check('回滚后程序文件恢复旧版',
              read_text(os.path.join(install, 'bin', 'program.txt')) == 'PROGRAM-FILES-v2.0\n')
        check('回滚不丢用户数据（字节级一致）', data_snapshot(install) == snap2,
              sorted(snap2))

        # ---- 路径穿越 ----
        print('-- 损坏包 / 路径穿越 --')
        trav_dest = os.path.join(tmp, 'trav_install')
        os.makedirs(trav_dest, exist_ok=True)
        bad_zip = os.path.join(tmp, 'evil.zip')
        with zipfile.ZipFile(bad_zip, 'w') as z:
            z.writestr('version.json', json.dumps({'version': '9.9'}))
            z.writestr('../evil.txt', b'PWNED')
            z.writestr('..\\evil_win.txt', b'PWNED')
        rejected = None
        try:
            safe_extract(bad_zip, trav_dest)
        except Exception as e:  # noqa: BLE001
            rejected = e
        check('含 ../ 的恶意 zip 被拒绝', rejected is not None,
              ('%s: %s' % (type(rejected).__name__, rejected)) if rejected else '未被拒绝')
        leaked = [p for p in (os.path.join(tmp, 'evil.txt'),
                              os.path.join(tmp, 'evil_win.txt'),
                              os.path.join(trav_dest, 'evil.txt'))
                  if os.path.exists(p)]
        check('目录外未写出 evil.txt', not leaked, leaked)
        check('两阶段校验：失败时未写出任何条目', os.listdir(trav_dest) == [],
              os.listdir(trav_dest))

        good_zip = os.path.join(tmp, 'good.zip')
        with zipfile.ZipFile(good_zip, 'w') as z:
            z.writestr('version.json', json.dumps({'version': '2.2'}))
            z.writestr('data/note.txt', b'ok')
        good_dest = os.path.join(tmp, 'good_install')
        os.makedirs(good_dest, exist_ok=True)
        try:
            safe_extract(good_zip, good_dest)
            positive = (os.path.isfile(os.path.join(good_dest, 'version.json'))
                        and os.path.isfile(os.path.join(good_dest, 'data', 'note.txt')))
            detail = os.listdir(good_dest)
        except Exception as e:  # noqa: BLE001
            positive, detail = False, '%s: %s' % (type(e).__name__, e)
        check('正常 zip 可安全解压（提取器非一律拒绝）', positive, detail)

        broken_zip = os.path.join(tmp, 'broken.zip')
        broken_dest = os.path.join(tmp, 'broken_install')
        os.makedirs(broken_dest, exist_ok=True)
        write_bytes(broken_zip, b'PK\x03\x04\x00\x00broken-not-a-real-zip')
        broken_err = None
        try:
            safe_extract(broken_zip, broken_dest)
        except Exception as e:  # noqa: BLE001
            broken_err = e
        check('坏 zip 字节被检测并拒绝', broken_err is not None,
              ('%s: %s' % (type(broken_err).__name__, broken_err)) if broken_err else '未被拒绝')
        check('坏 zip 未写出任何文件', os.listdir(broken_dest) == [], os.listdir(broken_dest))

        # ---- 写入失败近似 ----
        print('-- 写入失败近似（磁盘/权限） --')
        conflict = os.path.join(install, 'bin', 'program.txt')
        os.remove(conflict)
        os.mkdir(conflict)  # 目标路径被目录占用 → 任何写文件都必然失败
        conflict_err = None
        try:
            shutil.copyfile(os.path.join(new_src, 'bin', 'program.txt'), conflict)
        except OSError as e:
            conflict_err = e
        check('目标路径被占用时写入失败被检出（确定性近似）',
              conflict_err is not None,
              ('%s: %s' % (type(conflict_err).__name__, conflict_err))
              if conflict_err else '写入竟然成功')
        shutil.rmtree(conflict)
        shutil.copyfile(os.path.join(old_src, 'bin', 'program.txt'), conflict)
        check('写入失败后用户数据仍完好', data_snapshot(install) == snap2)

        ro_dir = os.path.join(tmp, 'readonly_probe')
        os.makedirs(ro_dir, exist_ok=True)
        write_text(os.path.join(ro_dir, 'keep.txt'), 'x')
        ro_err = None
        try:
            os.chmod(ro_dir, 0o500)
            write_text(os.path.join(ro_dir, 'new.txt'), 'should-fail')
        except OSError as e:
            ro_err = e
        finally:
            try:
                os.chmod(ro_dir, 0o700)
            except OSError:
                pass
        if ro_err is not None:
            check('只读目录写入被拒绝', True, '%s: %s' % (type(ro_err).__name__, ro_err))
        else:
            skip('只读目录写入被拒绝',
                 'Windows 提升权限/NTFS 下目录只读属性未阻止写入，环境不稳定，'
                 '按 SKIP 处理（不谎报 PASS）')

        p = sum(1 for _, lv, _ in results if lv == 'PASS')
        f = sum(1 for _, lv, _ in results if lv == 'FAIL')
        s = sum(1 for _, lv, _ in results if lv == 'SKIP')
        print('\n===== %d PASS / %d FAIL / %d SKIP =====' % (p, f, s))
        for name, lv, detail in results:
            if lv != 'PASS':
                print('  %s: %s  %s' % (lv, name, detail))
        return 1 if f else 0
    finally:
        rmtree_retry(tmp)


if __name__ == '__main__':
    sys.exit(main())
