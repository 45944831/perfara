#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""用 GitHub REST API 创建 Release 并上传资产（本机没有 gh CLI 时的替代）。

认证走 git 凭据（credential fill）或环境变量 GITHUB_TOKEN，不落盘。
用法：
    python tools/gh_release.py --tag v2.2 --name Perfara v2.2 \
        --notes-file release/交付_xxx/NOTES.md \
        --asset release/交付_xxx/perfara-v2.2-full.zip
"""
import argparse
import json
import mimetypes
import os
import subprocess
import sys
import urllib.error
import urllib.request

API = 'https://api.github.com'
OWNER, REPO = '45944831', 'perfara'


def _token():
    tok = os.environ.get('GITHUB_TOKEN') or os.environ.get('GH_TOKEN')
    if tok:
        return tok.strip()
    # 退回 git credential helper（Windows 上通常是 manager，存的就是 PAT）
    try:
        p = subprocess.run(
            ['git', 'credential', 'fill'],
            input='protocol=https\nhost=github.com\n\n',
            capture_output=True, text=True, timeout=30,
        )
    except Exception:
        return None
    for line in (p.stdout or '').splitlines():
        if line.startswith('password='):
            return line[len('password='):].strip()
    return None


def _req(method, path, token, data=None, ctype='application/json'):
    url = API + path
    body = None
    if data is not None:
        body = data if isinstance(data, bytes) else json.dumps(data).encode('utf-8')
    req = urllib.request.Request(url, data=body, method=method)
    req.add_header('Authorization', 'Bearer ' + token)
    req.add_header('Accept', 'application/vnd.github+json')
    req.add_header('User-Agent', 'perfara-release')
    req.add_header('X-GitHub-Api-Version', '2022-11-28')
    if body is not None:
        req.add_header('Content-Type', ctype)
    try:
        with urllib.request.urlopen(req, timeout=120) as r:
            raw = r.read()
            return r.status, (json.loads(raw) if raw else {})
    except urllib.error.HTTPError as e:
        raw = e.read().decode('utf-8', 'replace')
        try:
            payload = json.loads(raw)
        except Exception:
            payload = {'raw': raw[:800]}
        return e.code, payload


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--tag', required=True)
    ap.add_argument('--name', required=True)
    ap.add_argument('--notes-file', required=True)
    ap.add_argument('--asset', action='append', default=[])
    ap.add_argument('--replace', action='store_true',
                    help='覆盖模式：更新 Release 说明，并删除同名旧资产后再上传（GitHub 不允许同名资产直接覆盖）')
    args = ap.parse_args()

    token = _token()
    if not token:
        print('FAIL 拿不到 GitHub 凭据（GITHUB_TOKEN / git credential 均不可用）')
        return 2

    with open(args.notes_file, encoding='utf-8') as f:
        notes = f.read()

    # 已存在则复用（幂等重跑），不存在则创建
    status, rel = _req('GET', '/repos/%s/%s/releases/tags/%s' % (OWNER, REPO, args.tag), token)
    if status == 200:
        print('复用已有 Release: %s' % rel.get('html_url'))
        if args.replace:
            # 同时刷新 Release 正文（弱网版本/校验值变了，说明必须跟着变）
            st, patched = _req('PATCH', '/repos/%s/%s/releases/%s' % (
                OWNER, REPO, rel['id']), token, {'body': notes})
            if st == 200:
                rel = patched
                print('  Release 说明已更新')
            else:
                print('  FAIL 更新说明: HTTP %s %s' % (st, patched))
                return 1
    else:
        status, rel = _req('POST', '/repos/%s/%s/releases' % (OWNER, REPO), token, {
            'tag_name': args.tag,
            'name': args.name,
            'body': notes,
            'draft': False,
            'prerelease': False,
        })
        if status not in (200, 201):
            print('FAIL 创建 Release: HTTP %s %s' % (status, rel))
            return 1
        print('Release 已创建: %s' % rel.get('html_url'))

    upload_base = rel.get('upload_url', '').split('{')[0]
    ok = True
    for path in args.asset:
        name = os.path.basename(path)
        size = os.path.getsize(path)
        ctype = mimetypes.guess_type(name)[0] or 'application/octet-stream'

        # 覆盖模式：先删同名资产（GitHub 对重名资产返回 422，不支持直接覆盖）
        if args.replace:
            for old in rel.get('assets', []):
                if old.get('name') == name:
                    st, _ = _req('DELETE', '/repos/%s/%s/releases/assets/%s' % (
                        OWNER, REPO, old['id']), token)
                    if st in (200, 204):
                        print('  已删除旧资产 %s (id=%s)' % (name, old['id']))
                    else:
                        print('  FAIL 删除旧资产: HTTP %s' % st)
                        ok = False
                        break

        with open(path, 'rb') as f:
            blob = f.read()
        url = '%s?name=%s' % (upload_base, urllib.request.quote(name))
        req = urllib.request.Request(url, data=blob, method='POST')
        req.add_header('Authorization', 'Bearer ' + token)
        req.add_header('Accept', 'application/vnd.github+json')
        req.add_header('User-Agent', 'perfara-release')
        req.add_header('Content-Type', ctype)
        req.add_header('Content-Length', str(len(blob)))
        print('上传 %s (%.1f MB)...' % (name, size / 1048576.0))
        try:
            with urllib.request.urlopen(req, timeout=900) as r:
                info = json.loads(r.read())
            print('  上传成功: %s  (%d B)' % (info.get('browser_download_url'), info.get('size', 0)))
        except urllib.error.HTTPError as e:
            print('  上传失败: HTTP %s %s' % (e.code, e.read().decode('utf-8', 'replace')[:500]))
            ok = False
        except Exception as e:  # 网络中断
            print('  上传失败: %r' % (e,))
            ok = False

    print('Release 页面: %s' % rel.get('html_url'))
    return 0 if ok else 1


if __name__ == '__main__':
    sys.exit(main())
