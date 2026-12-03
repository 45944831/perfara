from sqlalchemy import create_engine, event
from sqlalchemy.orm import sessionmaker, declarative_base
import os
import secrets
import sqlite3

from .paths import ensure_data_dir

# 打包后默认落在 exe 同级的 data/ 下，源码运行时为项目根的 data/。
DB_PATH = os.environ.get("WEB_PERF_DB") or str(ensure_data_dir() / "webperf.db")
DB_PATH = os.path.abspath(DB_PATH)
os.makedirs(os.path.dirname(DB_PATH), exist_ok=True)

SQLALCHEMY_DATABASE_URL = f"sqlite:///{DB_PATH}"

engine = create_engine(
    SQLALCHEMY_DATABASE_URL, connect_args={"check_same_thread": False}
)
SessionLocal = sessionmaker(autocommit=False, autoflush=False, bind=engine)
Base = declarative_base()

# D-1：数据库结构版本。新增结构性迁移时 +1（加列/加表/改索引都算），
# 纯数据修复不算。与采集侧 SCHEMA_VERSION 是两套概念，不要联动。
SCHEMA_VERSION = 1


def new_share_token() -> str:
    """公开分享令牌：120 bit 随机数，前缀 t 用于区分历史 md5(id) 令牌。

    share_md5 列宽 32，因此用 token_hex(15)（30 字符）+ 't' = 31 字符。
    """
    return "t" + secrets.token_hex(15)


@event.listens_for(engine, "connect")
def _sqlite_pragma(dbapi_conn, _connection_record):
    """每条连接建立时下发 PRAGMA。

    默认 journal_mode=DELETE + synchronous=FULL 时，每次上传都要等 fsync，
    且采集端上传与看板轮询并发时容易 `database is locked`。
    WAL 让读写互不阻塞，NORMAL 只对 checkpoint 做同步，busy_timeout 给出重试窗口。
    """
    try:
        cur = dbapi_conn.cursor()
        cur.execute("PRAGMA journal_mode=WAL")
        cur.execute("PRAGMA synchronous=NORMAL")
        cur.execute("PRAGMA busy_timeout=5000")
        cur.execute("PRAGMA temp_store=MEMORY")
        cur.close()
    except Exception:
        # PRAGMA 失败不应阻塞连接（只读介质 / 老版本 sqlite 等极端情况）
        pass


def get_db():
    """FastAPI 依赖：每条请求一个 Session，结束或异常时都关闭。"""
    db = SessionLocal()
    try:
        yield db
    finally:
        db.close()


def ensure_sqlite_migrations():
    """
    Minimal auto-migration for SQLite in dev:
    - Add 'content_hash' and 'summary' columns to 'test_runs' if missing.
    - Create 'perfara_demo_snapshot' / 'parsed_info' if missing（演示快照不自动从 test_runs 灌数据）.
    """
    try:
        conn = sqlite3.connect(DB_PATH)
        cur = conn.cursor()
        cur.execute("PRAGMA table_info(test_runs)")
        cols = [row[1] for row in cur.fetchall()]
        if "content_hash" not in cols:
            cur.execute("ALTER TABLE test_runs ADD COLUMN content_hash TEXT")
        if "summary" not in cols:
            cur.execute("ALTER TABLE test_runs ADD COLUMN summary TEXT")
        if "para1" not in cols:
            cur.execute("ALTER TABLE test_runs ADD COLUMN para1 TEXT")
        if "para2" not in cols:
            cur.execute("ALTER TABLE test_runs ADD COLUMN para2 TEXT")
        if "share_md5" not in cols:
            cur.execute("ALTER TABLE test_runs ADD COLUMN share_md5 TEXT")
            try:
                cur.execute("CREATE INDEX IF NOT EXISTS ix_test_runs_share_md5 ON test_runs (share_md5)")
            except Exception:
                pass
        if "owner_uid" not in cols:
            cur.execute("ALTER TABLE test_runs ADD COLUMN owner_uid TEXT")
            try:
                cur.execute("CREATE INDEX IF NOT EXISTS ix_test_runs_owner_uid ON test_runs (owner_uid)")
            except Exception:
                pass
            # 历史数据：原将 UID 存在 para1，迁移到 owner_uid
            try:
                cur.execute(
                    "UPDATE test_runs SET owner_uid = para1 WHERE owner_uid IS NULL AND para1 IS NOT NULL AND trim(para1) != ''"
                )
            except Exception:
                pass
        # 分享令牌迁移：历史值是 md5(str(id))，任何人可离线穷举。
        # 新令牌统一为 t + 30 位随机十六进制；只扫描没有 t 前缀的行，避免每次启动全表比对。
        try:
            cur.execute(
                "SELECT id FROM test_runs WHERE share_md5 IS NULL OR share_md5 = '' OR share_md5 NOT LIKE 't%'"
            )
            legacy_tokens = cur.fetchall()
            for (rid,) in legacy_tokens:
                cur.execute(
                    "UPDATE test_runs SET share_md5=? WHERE id=?",
                    (new_share_token(), rid),
                )
        except Exception:
            pass
        try:
            cur.execute("DROP INDEX IF EXISTS uq_project_content_hash")
        except Exception:
            pass
        # P3-3：列表 / 计数的 UID 过滤条件写成 lower(owner_uid) = ?（以及 para1 兜底），
        # 函数包裹会让普通列索引 ix_test_runs_owner_uid 完全失效 —— EXPLAIN 里是
        # SCAN test_runs，几万条时 /api/tests 的 count(*) 每次都全表扫。
        # 建与之精确对齐的表达式索引（SQLite 3.9+），并带上排序键，让分页也能免排序。
        # 单列 lower 索引被复合索引的前缀覆盖，所以只建这两条。
        for ddl in (
            "CREATE INDEX IF NOT EXISTS ix_test_runs_owner_lower_started "
            "ON test_runs (lower(owner_uid), started_at DESC, id DESC)",
            "CREATE INDEX IF NOT EXISTS ix_test_runs_para1_lower_started "
            "ON test_runs (lower(para1), started_at DESC, id DESC)",
        ):
            try:
                cur.execute(ddl)
            except Exception:
                # 老版本 SQLite 不支持表达式索引时降级为「慢但可用」，不影响启动。
                pass
        # 去重唯一约束按「项目 + 用户 + para2」隔离；先确认没有历史重复，
        # 有重复时降级为应用层去重，避免 ALTER 失败导致启动中断。
        try:
            dup = cur.execute(
                "SELECT 1 FROM test_runs WHERE content_hash IS NOT NULL "
                "GROUP BY project_id, ifnull(owner_uid,''), content_hash, ifnull(para2,'') "
                "HAVING count(*) > 1 LIMIT 1"
            ).fetchone()
            if not dup:
                cur.execute(
                    "CREATE UNIQUE INDEX IF NOT EXISTS uq_project_owner_content_hash "
                    "ON test_runs (project_id, ifnull(owner_uid,''), content_hash, ifnull(para2,''))"
                )
        except Exception:
            pass
        # 项目别名加 owner_uid：历史行按同包名最早一条测试的 owner 回填。
        try:
            cur.execute("PRAGMA table_info(project_aliases)")
            alias_cols = [row[1] for row in cur.fetchall()]
            if alias_cols and "owner_uid" not in alias_cols:
                cur.execute("ALTER TABLE project_aliases ADD COLUMN owner_uid TEXT")
                cur.execute(
                    """
                    UPDATE project_aliases
                       SET owner_uid = (
                           SELECT tr.owner_uid
                             FROM test_runs tr
                             JOIN projects p ON p.id = tr.project_id
                            WHERE tr.owner_uid IS NOT NULL AND trim(tr.owner_uid) != ''
                              AND (
                                  (project_aliases.package_name IS NOT NULL
                                   AND p.package_name = project_aliases.package_name)
                               OR (project_aliases.package_name IS NULL
                                   AND project_aliases.app_name IS NOT NULL
                                   AND p.app_name = project_aliases.app_name)
                              )
                            ORDER BY tr.id ASC
                            LIMIT 1
                       )
                     WHERE owner_uid IS NULL
                    """
                )
                cur.execute(
                    "CREATE INDEX IF NOT EXISTS ix_project_aliases_owner_uid "
                    "ON project_aliases (owner_uid)"
                )
        except Exception:
            pass
        cur.execute("SELECT name FROM sqlite_master WHERE type='table' AND name='web_users'")
        if not cur.fetchone():
            cur.execute(
                """
                CREATE TABLE web_users (
                    id INTEGER PRIMARY KEY,
                    uid TEXT UNIQUE NOT NULL,
                    created_at TEXT,
                    updated_at TEXT
                )
                """
            )
        cur.execute("SELECT name FROM sqlite_master WHERE type='table' AND name='perfara_demo_snapshot'")
        if not cur.fetchone():
            cur.execute("CREATE TABLE perfara_demo_snapshot (test_run_id INTEGER PRIMARY KEY)")
        # perfara123 仅可读此表中的 test_run_id；不在迁移里从 test_runs 自动灌入，避免新数据进入演示快照。
        # 固定演示集由运维手动 INSERT；库内已有行始终保留。
        # parsed_info
        cur.execute("SELECT name FROM sqlite_master WHERE type='table' AND name='parsed_info'")
        if not cur.fetchone():
            cur.execute(
                """
                CREATE TABLE parsed_info (
                    id INTEGER PRIMARY KEY,
                    project_id INTEGER,
                    test_run_id INTEGER,
                    category TEXT,
                    device TEXT,
                    package_name TEXT,
                    app_name TEXT,
                    summary_json TEXT,
                    created_at TEXT
                )
                """
            )
        # D-1：记录迁移版本。SQLite 原生 PRAGMA user_version 存在数据库头里，
        # 无需额外表、随库备份/拷贝一起走；健康检查（/api/health）会把它上报。
        # 只在所有 DDL 成功完成后推进，避免半迁移库被标记成新版本。
        try:
            cur.execute("PRAGMA user_version")
            current = int(cur.fetchone()[0] or 0)
            if current < SCHEMA_VERSION:
                cur.execute("PRAGMA user_version = %d" % SCHEMA_VERSION)
        except Exception:
            pass
        conn.commit()
        conn.close()
    except Exception:
        # Best-effort, ignore if fails
        pass

ensure_sqlite_migrations()

