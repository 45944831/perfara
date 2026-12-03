#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""P3 加固项的回归测试（P3-1 / P3-3 / P3-7 / P3-8）。

这四项都是「低危但真实存在」的问题，靠人眼 review 容易回退，所以固化成测试：

  · P3-1 分享令牌必须走 hmac.compare_digest（行为不变：对的通过、错的/非 ASCII 拒绝）
  · P3-3 UID 过滤用的是 lower(owner_uid) / lower(para1)，必须存在与之对齐的表达式索引，
         否则 /api/tests 的 count(*) 会退化成全表扫描
  · P3-7 para1 / para2 的长度上限必须与模型列宽一致（128 / 256）
  · P3-8 PERFARA_MAX_UPLOAD_BYTES 配成非数字时只能回退默认，绝不能让进程启动即崩

需要 sqlalchemy，必须用 venv 里的 python 跑：
    python perfara/tests/p3_hardening_test.py
"""
import os
import subprocess
import sys
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(os.path.dirname(HERE))  # perfara/tests -> 项目根
sys.path.insert(0, os.path.join(ROOT, 'perfara'))

# 必须在 import backend.* 之前把库指到临时文件，避免碰真实 data/webperf.db。
_TMPDIR = tempfile.mkdtemp(prefix='perfara_p3_')
os.environ['WEB_PERF_DB'] = os.path.join(_TMPDIR, 'p3_probe.db')
os.environ['PERFARA_HOME'] = _TMPDIR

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


def _run_py(code, env_extra=None):
    """在子进程里跑一段代码，返回 (returncode, stdout+stderr)。

    模块级常量（MAX_UPLOAD_BYTES）在 import 时就定了，同进程改环境变量无效，
    所以 P3-8 必须每次起新进程验证。
    """
    env = dict(os.environ)
    env.update(env_extra or {})
    env['PYTHONIOENCODING'] = 'utf-8'
    proc = subprocess.run(
        [sys.executable, '-c', code],
        capture_output=True, text=True, encoding='utf-8', errors='replace',
        cwd=ROOT, env=env, timeout=120,
    )
    return proc.returncode, (proc.stdout or '') + (proc.stderr or '')


def test_share_token():
    print('[P3-1] 分享令牌恒定时间比较')
    from backend.routers._common import share_token_matches

    good = 't' + 'a1b2c3d4e5f60718293a4b5c6d7e8f'
    check('相同令牌通过', share_token_matches(good, good) is True)
    check('末位不同被拒', share_token_matches(good[:-1] + '0', good) is False)
    check('首部不同被拒', share_token_matches('x' + good[1:], good) is False)
    check('长度不同被拒', share_token_matches(good + 'x', good) is False)
    check('空串被拒', share_token_matches('', good) is False)
    check('None 被拒', share_token_matches(None, good) is False)
    check('期望值为 None 被拒', share_token_matches(good, None) is False)

    # hmac.compare_digest 对非 ASCII str 会抛 TypeError，必须被吞成 False 而不是 500。
    try:
        r = share_token_matches('测试令牌', good)
        check('非 ASCII 不抛异常且判否', r is False, r)
    except Exception as e:
        check('非 ASCII 不抛异常且判否', False, '%s: %s' % (type(e).__name__, e))

    check('int 入参与字符串等价', share_token_matches(123, '123') is True)
    # 大小写敏感：令牌是十六进制，不做大小写折叠（折叠会削弱熵）。
    check('大小写敏感', share_token_matches(good.upper(), good) is False)


def test_para_limits():
    print('[P3-7] para1 / para2 长度上限与列宽一致')
    from backend.models import TestRun
    from backend.routers._common import MAX_PARA1_LEN, MAX_PARA2_LEN

    p1_len = TestRun.__table__.c.para1.type.length
    p2_len = TestRun.__table__.c.para2.type.length
    check('para1 上限 == 列宽 %s' % p1_len, MAX_PARA1_LEN == p1_len,
          'const=%s col=%s' % (MAX_PARA1_LEN, p1_len))
    check('para2 上限 == 列宽 %s' % p2_len, MAX_PARA2_LEN == p2_len,
          'const=%s col=%s' % (MAX_PARA2_LEN, p2_len))


def test_count_indexes():
    print('[P3-3] UID 过滤表达式索引')
    from backend.database import Base, engine, ensure_sqlite_migrations
    from backend.models import TestRun
    from backend.routers._common import _match_uid_to_testrun_sql
    from sqlalchemy.dialects import sqlite as sqlite_dialect
    from sqlalchemy.orm import Session

    Base.metadata.create_all(bind=engine)
    ensure_sqlite_migrations()

    with engine.connect() as conn:
        names = {row[0] for row in conn.exec_driver_sql(
            "SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='test_runs'")}
        check('owner_uid 表达式索引存在',
              'ix_test_runs_owner_lower_started' in names, sorted(names))
        check('para1 表达式索引存在',
              'ix_test_runs_para1_lower_started' in names, sorted(names))

        # 用真实查询条件生成 SQL，确认查询计划真的选了新索引。
        # 只断言「索引建了」不够 —— 条件写法一变索引就用不上，那才是要防的回退。
        cond = _match_uid_to_testrun_sql('probe-user')
        stmt = Session(engine).query(TestRun.id).filter(cond).statement
        sql = str(stmt.compile(dialect=sqlite_dialect.dialect(),
                               compile_kwargs={'literal_binds': True}))
        plan = '\n'.join(str(r) for r in conn.exec_driver_sql(
            'EXPLAIN QUERY PLAN ' + sql))
        check('count 计划走 owner 表达式索引',
              'ix_test_runs_owner_lower_started' in plan, plan)
        check('count 计划走 para1 表达式索引',
              'ix_test_runs_para1_lower_started' in plan, plan)
        check('count 计划不再全表 SCAN', 'SCAN test_runs' not in plan, plan)


def test_upload_limit_env():
    print('[P3-8] PERFARA_MAX_UPLOAD_BYTES 非法值健壮回退')
    code = (
        "import sys; sys.path.insert(0, 'perfara')\n"
        "from backend.routers import _common as c\n"
        "print('VALUE=%d' % c.MAX_UPLOAD_BYTES)\n"
    )

    def value_for(raw):
        rc, out = _run_py(code, {'PERFARA_MAX_UPLOAD_BYTES': raw})
        for line in out.splitlines():
            if line.startswith('VALUE='):
                return rc, int(line.split('=', 1)[1]), out
        return rc, None, out

    default = 16 * 1024 * 1024

    rc, val, out = value_for('16MB')
    check('非数字不崩溃', rc == 0, out[-300:])
    check('非数字回退默认', val == default, val)
    check('非数字留 warning', '不是合法整数' in out, out[-300:])

    rc, val, out = value_for('2097152')
    check('合法值生效', val == 2097152, val)

    rc, val, out = value_for('10')
    check('低于下限夹到 1024', val == 1024, val)

    rc, val, out = value_for('')
    check('空值用默认', val == default, val)

    rc, val, out = value_for('-1')
    check('负数夹到下限', val == 1024, val)


def main():
    test_share_token()
    test_para_limits()
    test_count_indexes()
    test_upload_limit_env()
    print()
    print('%d PASS / %d FAIL' % (PASS, FAIL))
    return 0 if FAIL == 0 else 1


if __name__ == '__main__':
    sys.exit(main())
