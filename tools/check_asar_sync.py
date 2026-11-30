#!/usr/bin/env python3
"""asar 内容与源码一致性守卫（防止「模板是新的、逻辑是旧的」）。

报告模板 perf.html / library.html 在 asar 外、改动即时生效；
客户端 JS 必须重打 asar 才生效。两者漂移时排查成本极高，故做硬校验。

用法：python tools/check_asar_sync.py [--asar PATH] [--src PATH] [--require-asar]
- asar 不存在时默认打印醒目 SKIP 并返回 0（干净 checkout 里 asar 不入 git）；
- 传 --require-asar 时缺失即 FAIL —— CI 必须先构建 asar 再用它校验，
  否则守卫恒 SKIP，等于不设防（T-03）；
- asar 存在时逐文件比对 SHA256，缺失或内容不同即返回 1。
源码里未被打进 asar 的文件（node_modules / ios脚本 / reports/history 等）只打印数量，不算失败。
"""
import argparse
import hashlib
import json
import os
import struct
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)


def asar_entries(data):
    header_len = struct.unpack('<I', data[12:16])[0]
    header = json.loads(data[16:16 + header_len].decode('utf-8'))
    base = 8 + struct.unpack('<I', data[4:8])[0]
    files = {}

    def walk(node, prefix):
        for name, info in node.get('files', {}).items():
            p = (prefix + '/' + name).lstrip('/')
            if 'files' in info:
                walk(info, p)
            else:
                files[p] = info

    walk(header, '')
    return files, base


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--asar', default=os.path.join(ROOT, 'perfara', 'collector', 'resources', 'app.asar'))
    ap.add_argument('--src', default=os.path.join(ROOT, '_client_src', 'app'))
    ap.add_argument('--require-asar', action='store_true',
                    help='asar 缺失即失败（CI 中先构建再校验时必须传）')
    args = ap.parse_args()

    if not os.path.isfile(args.asar):
        if args.require_asar:
            print('FAIL 要求 asar 存在但未找到（CI 需先运行 tools/build_app.py）:', args.asar)
            return 1
        print('SKIP asar 不存在（clean checkout 预期；此守卫在 CI 需 --require-asar + 先构建）:', args.asar)
        return 0
    with open(args.asar, 'rb') as f:
        data = f.read()
    files, base = asar_entries(data)

    missing, diff, same = [], [], 0
    for p, info in files.items():
        sp = os.path.join(args.src, p.replace('/', os.sep))
        if not os.path.exists(sp):
            missing.append(p)
            continue
        off = int(info.get('offset', 0))
        size = int(info.get('size', 0))
        a = hashlib.sha256(data[base + off: base + off + size]).hexdigest()
        b = hashlib.sha256(open(sp, 'rb').read()).hexdigest()
        if a == b:
            same += 1
        else:
            diff.append(p)

    print('asar entries: %d, identical: %d' % (len(files), same))
    if missing:
        print('源码缺失（asar 有、源码无）: %d -> %s' % (len(missing), missing[:10]))
    if diff:
        print('内容不同（需重打 asar）: %d -> %s' % (len(diff), diff[:10]))

    src_files = []
    for root, _dirs, fns in os.walk(args.src):
        rel = os.path.relpath(root, args.src).replace('\\', '/')
        for fn in fns:
            src_files.append((rel + '/' + fn).lstrip('/') if rel != '.' else fn)
    extra = [p for p in src_files if p not in files]
    print('源码中未打进 asar: %d（多为 node_modules / ios脚本 / history，属预期）' % len(extra))

    if missing or diff:
        print('RESULT: FAIL — asar 与源码不一致')
        return 1
    print('RESULT: OK — asar 与源码一致')
    return 0


if __name__ == '__main__':
    sys.exit(main())
