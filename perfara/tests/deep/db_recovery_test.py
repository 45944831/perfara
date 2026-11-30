#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""备份恢复 / 损坏库识别测试（离线、自带临时目录、不依赖真实发布包）。

用 perfara/_seed/webperf.db 作为样本，覆盖三组断言：
  1. 正常复制后 integrity_check = ok，且各表记录数与源库一致；
  2. 把工作库写成垃圾字节后，sqlite 必须能识别损坏（打开/完整性检查失败）；
  3. 用备份覆盖损坏库后，integrity_check = ok，且关键记录可查询。

退出码：0 = 全部通过；1 = 有 FAIL。
"""
import json
import os
import shutil
import sqlite3
import sys
import tempfile
import time

HERE = os.path.dirname(os.path.abspath(__file__))
PERFARA = os.path.dirname(os.path.dirname(HERE))
SEED_DB = os.path.join(PERFARA, '_seed', 'webperf.db')

results = []


def check(name, ok, detail=''):
    results.append((name, bool(ok), str(detail)))
    print('  %s  %s%s' % ('PASS' if ok else 'FAIL', name,
                          ('  | ' + str(detail)[:160]) if detail else ''))


def integrity(db_path):
    con = sqlite3.connect(db_path)
    try:
        row = con.execute('PRAGMA integrity_check').fetchone()
        return row[0] if row else None
    finally:
        con.close()


def table_counts(db_path):
    con = sqlite3.connect(db_path)
    try:
        tables = [r[0] for r in con.execute(
            "SELECT name FROM sqlite_master WHERE type='table' "
            "AND name NOT LIKE 'sqlite_%' ORDER BY name").fetchall()]
        out = {}
        for t in tables:
            safe = t.replace('"', '""')
            out[t] = con.execute('SELECT count(*) FROM "%s"' % safe).fetchone()[0]
        return out
    finally:
        con.close()


def corruption_detected(db_path):
    """返回 (是否被识别为损坏, 证据)。"""
    try:
        con = sqlite3.connect(db_path)
    except sqlite3.Error as e:
        return True, 'connect 失败: %s' % e
    try:
        row = con.execute('PRAGMA integrity_check').fetchone()
        val = row[0] if row else None
        if val != 'ok':
            return True, 'integrity_check=%r' % val
        con.execute('SELECT count(*) FROM test_runs').fetchone()
        return False, 'integrity_check=ok 且 test_runs 可读（未识别为损坏）'
    except sqlite3.Error as e:
        return True, '查询失败: %s' % e
    finally:
        con.close()


def key_records_queryable(db_path):
    """校验关键记录在恢复后确实可查询（不是只有文件头对）。"""
    con = sqlite3.connect(db_path)
    try:
        row = con.execute('SELECT id, summary FROM test_runs ORDER BY id LIMIT 1').fetchone()
        if not row:
            return False, 'test_runs 无记录'
        rid, summary = row
        parsed = json.loads(summary) if isinstance(summary, str) and summary.strip() else {}
        if not isinstance(parsed, dict) or 'fpsAvg' not in parsed:
            return False, 'test_runs id=%s 的 summary 不可解析出 fpsAvg' % rid
        uid = con.execute('SELECT uid FROM web_users ORDER BY id LIMIT 1').fetchone()
        if not uid or not uid[0]:
            return False, 'web_users 无有效 uid'
        blobs = con.execute('SELECT count(*) FROM metric_blobs').fetchone()[0]
        if blobs <= 0:
            return False, 'metric_blobs 为空'
        return True, 'test_runs id=%s fpsAvg=%.2f, uid=%s, blobs=%d' % (
            rid, float(parsed['fpsAvg']), uid[0], blobs)
    except Exception as e:  # noqa: BLE001
        return False, '%s: %s' % (type(e).__name__, e)
    finally:
        con.close()


def rmtree_retry(path):
    for _ in range(6):
        shutil.rmtree(path, ignore_errors=True)
        if not os.path.exists(path):
            return
        time.sleep(0.2)


def main():
    print('=== 备份恢复 / 损坏库识别测试 ===')
    check('种子库存在', os.path.isfile(SEED_DB), SEED_DB)
    if not os.path.isfile(SEED_DB):
        return 1

    tmp = tempfile.mkdtemp(prefix='perfara_db_recovery_')
    try:
        backup = os.path.join(tmp, 'backup', 'webperf.db')
        working = os.path.join(tmp, 'active', 'webperf.db')
        os.makedirs(os.path.dirname(backup), exist_ok=True)
        os.makedirs(os.path.dirname(working), exist_ok=True)

        src_counts = table_counts(SEED_DB)
        check('源库 integrity_check = ok', integrity(SEED_DB) == 'ok', integrity(SEED_DB))
        check('源库含演示记录（test_runs > 0）', src_counts.get('test_runs', 0) > 0,
              'test_runs=%d' % src_counts.get('test_runs', 0))

        # ---- 1. 正常复制：完整性 + 记录数一致 ----
        shutil.copyfile(SEED_DB, backup)
        shutil.copyfile(backup, working)
        print('-- 组 1：正常复制 --')
        check('备份 integrity_check = ok', integrity(backup) == 'ok', integrity(backup))
        check('复制后工作库 integrity_check = ok', integrity(working) == 'ok',
              integrity(working))
        work_counts = table_counts(working)
        check('复制后各表记录数与源库一致', work_counts == src_counts,
              'src=%s / work=%s' % (src_counts, work_counts))

        # ---- 2. 损坏识别：写垃圾字节后必须失败 ----
        print('-- 组 2：损坏识别 --')
        garbage = (b'NOT-A-SQLITE-DATABASE-CORRUPTED\x00' * 64) + bytes(range(256)) * 16
        with open(working, 'wb') as f:
            f.write(garbage)
        detected, evidence = corruption_detected(working)
        check('写垃圾字节后 sqlite 能识别损坏', detected, evidence)
        check('损坏库与备份字节不同',
              open(working, 'rb').read() != open(backup, 'rb').read())

        # ---- 3. 备份覆盖恢复 ----
        print('-- 组 3：备份覆盖恢复 --')
        shutil.copyfile(backup, working)
        check('恢复后 integrity_check = ok', integrity(working) == 'ok', integrity(working))
        recovered_counts = table_counts(working)
        check('恢复后各表记录数与源库一致', recovered_counts == src_counts,
              'src=%s / recovered=%s' % (src_counts, recovered_counts))
        ok, detail = key_records_queryable(working)
        check('恢复后关键记录可查询', ok, detail)

        p = sum(1 for _, ok_, _ in results if ok_)
        f = len(results) - p
        print('\n===== %d PASS / %d FAIL =====' % (p, f))
        for name, ok_, detail in results:
            if not ok_:
                print('  FAIL: %s  %s' % (name, detail))
        return 0 if f == 0 else 1
    finally:
        rmtree_retry(tmp)


if __name__ == '__main__':
    sys.exit(main())
