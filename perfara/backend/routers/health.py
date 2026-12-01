"""健康检查路由。"""
import logging
import time
from datetime import datetime, timezone

from fastapi import APIRouter
from sqlalchemy import text

from ..database import engine
from ._common import __version__

router = APIRouter()

_STARTED_AT = time.monotonic()
_STARTED_WALL = datetime.now(timezone.utc).isoformat(timespec='seconds')


@router.get("/api/health")
def health():
    """探活 + 运行态诊断（T-2）。

    只增加字段、不改 status/version 的既有语义（多套测试只断言这两项）。
    DB 探测失败不抛 500：健康检查本身必须始终可用，用状态位告诉调用方。
    """
    logging.getLogger("api").info("health check")

    db = "ok"
    schema_version = 0
    try:
        with engine.connect() as conn:
            conn.execute(text("SELECT 1"))
            row = conn.execute(text("PRAGMA user_version")).fetchone()
            schema_version = int(row[0]) if row else 0
    except Exception as exc:  # noqa: BLE001 - 健康端点必须返回结构化状态而非 500
        db = "unavailable"
        logging.getLogger("api").warning("health: DB probe failed: %s", exc)

    return {
        "status": "ok",
        "version": __version__,
        "db": db,
        "schema_version": schema_version,
        "uptime_seconds": int(time.monotonic() - _STARTED_AT),
        "started_at": _STARTED_WALL,
    }
