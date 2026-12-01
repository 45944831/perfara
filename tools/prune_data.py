#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""数据保留策略（D-2 / D-3）：清理过期测试记录与报告历史。

默认 dry-run：只打印将删除什么，不改动任何文件。必须显式 --apply 才执行。
安全约束：
  · 只删 test_runs / metric_blobs / parsed_info 中超过 N 天的记录；
  · 演示快照表 perfara_demo_snapshot 永远不动（演示账号依赖它）；
  · 报告历史只保留最近 K 个文件，且只处理 reports/history/ 下的 *.js；
  · 删除前打印完整清单与释放字节数，--apply 时逐条执行并汇总。

用法：
    python tools/prune_data.py                       # 预演（默认 180 天 / 50 个报告）
    python tools/prune_data.py --days 90 --reports 20
    python tools/prune_data.py --apply               # 确认后真删
"""
import argparse
import os
import sqlite3
import sys
from datetime import datetime, timedelta

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
DB = os.environ.get('WEB_PERF_DB') or os.path.join(ROOT, 'perfara', 'data', 'webperf.db')
HISTORY = os.path.join(ROOT, 'perfara', 'collector', 'resources', 'reports', 'history')
PROTECTED_TABLES = {'perfara_demo_snapshot', 'web_users', 'project_aliases', 'projects'}


def prune_db(db_path, days, apply):
    if not os.path.isfile(db_path):
        print('  SKIP 数据库不存在: %s' % db_path)
        return 0
    cutoff = (datetime.now() - timedelta(days=days)).isoformat(sep=' ')
    conn = sqlite3.connect(db_path)
    try:
        tables = {r[0] for r in conn.execute("SELECT name FROM sqlite_master WHERE type='table'")}
        if 'test_runs' not in tables:
            print('  SKIP 数据库无 test_runs 表')
            return 0

        # 先找出过期 id；只删这些 id 关联的子表行，保证外键一致。
        rows = conn.execute(
            'SELECT id FROM test_runs WHERE started_at IS NOT NULL AND started_at < ?',
            (cutoff,),
        ).fetchall()
        ids = [r[0] for r in rows]
        if not ids:
            print('  数据库：无超过 %d 天的记录' % days)
            return 0
        marks = ','.join('?' * len(ids))
        total = 0
        for table, col in (('metric_blobs', 'test_run_id'), ('parsed_info', 'test_run_id'),
                           ('test_runs', 'id')):
            if table not in tables:
                continue
            n = conn.execute('SELECT count(*) FROM %s WHERE %s IN (%s)'
                             % (table, col, marks), ids).fetchone()[0]
            total += n
            print('  %s: %d 行' % (table, n))
            if apply:
                conn.execute('DELETE FROM %s WHERE %s IN (%s)' % (table, col, marks), ids)
        if apply:
            conn.commit()
            conn.execute('VACUUM')
        print('  %s %d 行（%s）' % ('已删除' if apply else '将删除', total,
                                   '已 VACUUM' if apply else 'dry-run'))
        return total
    finally:
        conn.close()


def prune_reports(history_dir, keep, apply):
    if not os.path.isdir(history_dir):
        print('  SKIP 报告历史目录不存在: %s' % history_dir)
        return 0, 0
    files = []
    for name in os.listdir(history_dir):
        if not name.endswith('.js'):
            continue
        p = os.path.join(history_dir, name)
        if os.path.isfile(p):
            files.append((os.path.getmtime(p), os.path.getsize(p), p))
    if len(files) <= keep:
        print('  报告历史：%d 个文件，未超过上限 %d' % (len(files), keep))
        return 0, 0
    files.sort(reverse=True)  # mtime 新的在前
    victims = files[keep:]
    size = sum(f[1] for f in victims)
    for _, _, p in victims:
        print('  %s %s' % ('删除' if apply else '将删除', p))
    if apply:
        for _, _, p in victims:
            try:
                os.unlink(p)
            except OSError as e:
                print('    删除失败: %s' % e, file=sys.stderr)
    print('  %s %d 个报告 / %.1f MB' % ('已删除' if apply else '将删除', len(victims),
                                        size / 1048576))
    return len(victims), size


def main():
    ap = argparse.ArgumentParser(description=__doc__,
                                 formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument('--days', type=int, default=180, help='数据库记录保留天数（默认 180）')
    ap.add_argument('--reports', type=int, default=50, help='报告历史保留个数（默认 50）')
    ap.add_argument('--apply', action='store_true', help='真正执行删除（默认只预演）')
    args = ap.parse_args()
    if args.days < 1 or args.reports < 1:
        print('错误：--days 与 --reports 必须 >= 1')
        return 2

    print('=== 数据保留清理（%s）===' % ('APPLY' if args.apply else 'DRY-RUN'))
    print('数据库: %s （保留 %d 天）' % (DB, args.days))
    prune_db(DB, args.days, args.apply)
    print('报告历史: %s （保留最近 %d 个）' % (HISTORY, args.reports))
    prune_reports(HISTORY, args.reports, args.apply)
    if not args.apply:
        print('\n以上为预演。确认后加 --apply 执行。')
    return 0


if __name__ == '__main__':
    sys.exit(main())
