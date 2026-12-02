#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""路径降级与发布剔除单测（P2-2 / P2-3）。

P2-2：exe 被放在只读位置（如 Program Files）时，数据库/日志目录建不出来会直接
      崩在启动阶段。修复后 _app_root 会做可写探测并降到用户数据目录。
P2-3：打包机的 weaknet_settings.json（本机实例 id + 分享 PIN）不能进发布包。

用法：python perfara/tests/path_fallback_test.py
"""
import importlib.util
import os
import sys
import tempfile
from pathlib import Path

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
sys.path.insert(0, ROOT)

from backend.paths import _fallback_root, _is_writable  # noqa: E402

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


# ── P2-2：可写探测 ──────────────────────────────────────────────────────────
tmp = Path(tempfile.mkdtemp(prefix='perfara_wr_'))
check('可写临时目录探测为 True', _is_writable(tmp) is True)
check('探测不残留文件', not (tmp / '.perfara_write_probe').exists())

# 不可写路径：Windows 上取一个不存在的盘符根；POSIX 上取根目录下的只读位置
if os.name == 'nt':
    bogus = Path('Z:/perfara_should_not_exist/deep')
else:
    bogus = Path('/proc/perfara_should_not_exist')
check('不可写路径探测为 False', _is_writable(bogus) is False, '路径：%s' % bogus)

fb = _fallback_root()
check('降级目录非空', str(fb).strip() != '')
check('降级目录不是项目根', str(fb).rstrip('\\/') != str(ROOT).rstrip('\\/'), fb)
check('降级目录落在用户目录下',
      str(Path.home()).split('\\')[0].lower() in str(fb).lower() or
      str(fb).lower().startswith(str(Path.home()).lower()[:3].lower()), fb)


# ── P2-3：weaknet_settings.json 必须被发布包剔除 ────────────────────────────
spec = importlib.util.spec_from_file_location(
    'make_release_zip', os.path.join(ROOT, '..', 'tools', 'make_release_zip.py')
)
check('打包脚本存在', spec is not None)
try:
    mr = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mr)
    check('SKIP_FILENAMES 含 weaknet_settings.json',
          'weaknet_settings.json' in mr.SKIP_FILENAMES,
          sorted(mr.SKIP_FILENAMES))
except Exception as e:  # 打包脚本可能依赖未安装模块
    check('打包脚本可导入', False, '%s: %s' % (type(e).__name__, e))


print('\n%d PASS / %d FAIL' % (PASS, FAIL))
sys.exit(1 if FAIL else 0)
