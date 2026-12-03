"""app.py 按 domain 拆分后的共享层。

职责：
  1. 集中 re-export 原先 ``app.py`` 顶层的后端依赖（models / schemas / database /
     auth_deps / parsers / utils / version / trend_metrics 等），让各 ``routers/*.py``
     的路由函数体可以逐字迁移 —— 路径、HTTP 方法、响应模型、状态码、鉴权依赖不变。
  2. 存放被多个路由共用的无状态纯函数与常量，避免在每个 router 里复制一份。

本模块**不做任何 I/O 副作用**：logging 初始化、建表、app 创建、静态挂载、
SPA fallback 全部留在 ``app.py``。这里只 import 模块，不调用有副作用的入口。
"""
import os
import hmac
import json
import logging
from urllib.parse import urlsplit
from typing import List, Optional
from datetime import datetime, timedelta

from fastapi import APIRouter, HTTPException, Depends, Request, Query, Path
from fastapi.responses import JSONResponse, FileResponse, Response
from sqlalchemy.orm import Session, joinedload, load_only
from sqlalchemy.exc import IntegrityError
from sqlalchemy import delete as sa_delete
from sqlalchemy import delete, func, and_, or_, not_

from ..database import Base, engine, get_db, new_share_token
from ..models import (
    Project, TestRun, MetricBlob, ProjectAlias, ParsedInfo, PerfaraDemoSnapshot,
)
from ..schemas import (
    ProjectOut,
    TestRunOut,
    TestRunDetailOut,
    ProjectAliasIn,
    ProjectAliasOut,
    PagedTestRuns,
    ProjectWithInfoOut,
    ParsedInfoOut,
    TestLabelPatch,
    TrendSeriesOut,
    TrendPointOut,
)
from ..auth_deps import require_uid, resolve_uid, is_super_uid, is_demo_perfara_uid
from ..lan_guard import is_local_host_header
from ..paths import APP_ROOT, resource
from ..parsers import parse_uploaded_json, canonical_content_hash
from ..utils import ensure_project_for_payload, sanitize_non_finite
from ..version import __version__
from ..trend_metrics import peaks_from_blob_content, parse_summary_dict
from ..logging_setup import setup_logging


# ── 常量（原 app.py 模块级常量，逐字迁移）────────────────────────────────────
def _cors_allow_origins():
    raw = os.environ.get("WEBPERF_CORS_ORIGINS", "").strip()
    if raw:
        return [o.strip() for o in raw.split(",") if o.strip()]
    return [
        "http://127.0.0.1:5173",
        "http://localhost:5173",
        "http://127.0.0.1:8000",
        "http://localhost:8000",
    ]


_UPLOAD_CONTENT_TYPES = ("application/json", "text/json", "multipart/form-data")

# SQLite INTEGER 为有符号 64 位；超过 2**63-1 的 Python int 传给 SQLite 会抛
# OverflowError（此前未加约束时会以 500 泄漏给客户端）。路径/查询里的整型 id
# 一律用 le=_MAX_SQLITE_INT 约束；app.py 的全局处理器作为兜底，任何漏网的超大整数
# 也返回 400 而不是 500。
_MAX_SQLITE_INT = 2**63 - 1

# 上传体上限：默认 16 MiB，可用 PERFARA_MAX_UPLOAD_BYTES 覆盖。
# 6.8 MB / 2 万点的真实样本仍可通过；再大的请求在入口直接 413。
_DEFAULT_MAX_UPLOAD_BYTES = 16 * 1024 * 1024


def _env_positive_int(name: str, default: int, minimum: int) -> int:
    """读环境变量里的正整数；缺失 / 非法 / 过小都回退到安全值（P3-8）。

    原先写成 ``max(1024, int(os.environ.get(name, ...)))``：环境变量一旦被配成
    非数字（例如 ``16MB``、``16m``），``int()`` 会在 **import 期**抛 ValueError，
    后端启动即崩、整站不可用——一个笔误就换来一次全站故障。现在非法值只记一条
    warning 并回退默认，进程照常启动，运维仍能在日志里看到问题。
    """
    raw = os.environ.get(name)
    if raw is None or not str(raw).strip():
        return default
    try:
        value = int(str(raw).strip())
    except (TypeError, ValueError):
        logging.getLogger("api").warning(
            "%s=%r 不是合法整数，回退默认值 %d", name, raw, default)
        return default
    if value < minimum:
        logging.getLogger("api").warning(
            "%s=%d 低于下限 %d，按 %d 生效", name, value, minimum, minimum)
        return minimum
    return value


MAX_UPLOAD_BYTES = _env_positive_int("PERFARA_MAX_UPLOAD_BYTES", _DEFAULT_MAX_UPLOAD_BYTES, 1024)
MAX_UID_LEN = 128
# P3-7：与 models.TestRun 的列宽一致（para1 String(128) / para2 String(256)）。
# 超长值原先直接落库：SQLite 不强制 VARCHAR 长度，会把整串存进去撑大行，
# 之后列表接口每次都要多读这几 KB；导出/对比页也会带出异常长的标签。
MAX_PARA1_LEN = 128
MAX_PARA2_LEN = 256


# ── 共享纯函数（原 app.py，逐字迁移）────────────────────────────────────────
def guard_host_header(request: Request) -> None:
    """拒绝 Host 不是本机/内网地址字面量的请求（DNS rebinding 防线）。

    P1-1：浏览器发起的同源请求，Host 必然等于地址栏的域名。攻击者把自有域名
    解析到 127.0.0.1 后，其页面发出的请求 Host 仍是 ``evil.com``——这类请求必须拒绝。
    正常使用（127.0.0.1 / localhost / 局域网 IP）不受影响。

    判定逻辑在 ``lan_guard.is_local_host_header``（纯函数、零依赖），这里只做
    HTTP 层包装，避免两处规则漂移。
    """
    host = (request.headers.get("host") or "").strip()
    if not host:
        # HTTP/1.0 无 Host 头的老客户端：放行，保持兼容（浏览器一定带 Host）
        return
    if not is_local_host_header(host):
        raise HTTPException(
            status_code=403,
            detail={"code": "host_not_allowed",
                    "message": "host header must be a local address"},
        )


def guard_cross_site(request: Request) -> None:
    """挡跨站写入：带 Origin 的请求必须同源或在 CORS 白名单内。

    S-02：所有写接口（upload / admin/reparse / …）都该先过这一层。简单请求
    （如表单 POST）不触发 CORS 预检，浏览器照发，CORS 只防读不防写。
    不带 Origin 的脚本/采集端放行。

    P1-1：同源判定不能只看 ``Origin.netloc == Host`` —— DNS rebinding 下两者
    都可能是攻击者域名且相等。因此额外要求 Host 必须是本机/内网地址字面量。
    """
    origin = (request.headers.get("origin") or "").strip()
    if origin and origin not in _cors_allow_origins():
        host = (request.headers.get("host") or "").strip().lower()
        if (
            not host
            or urlsplit(origin).netloc.lower() != host
            or not is_local_host_header(host)
        ):
            raise HTTPException(
                status_code=403,
                detail={"code": "cross_site_denied",
                        "message": "cross-site write is not allowed"},
            )


def _guard_upload_request(request: Request, content_type: str) -> None:
    """挡跨站写入与不合规 content-type。

    /api/upload 无需登录，任何网页都能向 127.0.0.1 发「简单请求」往库里写垃圾数据。
    带 Origin 的请求必须与 Host 同源，或在 WEBPERF_CORS_ORIGINS 白名单内；不带
    Origin 的是脚本/采集端，放行。content-type 只收 JSON 与 multipart ——
    text/plain 不触发预检，正是这类投毒的入口。
    """
    guard_cross_site(request)
    ctype = content_type.split(";", 1)[0].strip().lower()
    if ctype not in _UPLOAD_CONTENT_TYPES:
        raise HTTPException(
            status_code=415,
            detail={"code": "unsupported_content_type",
                    "message": "content-type must be application/json or multipart/form-data"},
        )


def _payload_too_large():
    return HTTPException(
        status_code=413,
        detail={
            "code": "payload_too_large",
            "message": f"payload exceeds {MAX_UPLOAD_BYTES} bytes",
        },
    )


async def _read_body_limited(request: Request) -> bytes:
    """流式读取 JSON body，超过上限立即中断，避免无 Content-Length 的 chunked 请求撑爆内存。"""
    total = 0
    chunks = []
    async for chunk in request.stream():
        total += len(chunk)
        if total > MAX_UPLOAD_BYTES:
            raise _payload_too_large()
        chunks.append(chunk)
    return b"".join(chunks)


def _meter_request_body(request: Request) -> None:
    """给请求体套一层字节计量（S-03）：解析之前就把超限请求掐断。

    multipart 分支此前是「先 ``await request.form()`` 解析完，再判体积」：
    Starlette 1.9 的 ``MultiPartParser`` 对文件部分用 ``SpooledTemporaryFile(max_size=1MB)``，
    超出 1MB 的部分落临时文件，**磁盘侧没有任何上限**（``max_part_size`` 只约束非文件字段）。
    于是无 Content-Length 的 chunked multipart 请求会先把整个 body spool 到磁盘，
    之后才被「文件部分 > MAX_UPLOAD_BYTES」那条检查拒掉 —— 内存有 1MB 阈值保护，
    磁盘却可被打满。

    这里在解析前把 ``request._receive`` 换成带计量的版本（Starlette 1.9 的
    ``Request.stream()`` 直接从 ``_receive`` 取数据，没有可替换的 ``_stream``）：
    解析器每取一段就累加，超限立刻抛 413，中断解析 → 临时文件随解析器的
    finally 一并关闭，磁盘与内存都不会被撑大。
    """
    original = getattr(request, "_receive", None)
    if original is None:
        return
    total = 0

    async def metered_receive():
        """带字节计数的请求体读取，防止超限请求撑爆内存。"""
        nonlocal total
        message = await original()
        if message.get("type") == "http.request":
            total += len(message.get("body", b"") or b"")
            if total > MAX_UPLOAD_BYTES:
                raise _payload_too_large()
        return message

    request._receive = metered_receive


def _demo_snapshot_id_list(db: Session) -> List[int]:
    return [r[0] for r in db.query(PerfaraDemoSnapshot.test_run_id).all()]


def _uid_owns_test_row(test: TestRun, uid: str) -> bool:
    """是否视为该用户的测试：owner_uid 优先；为空时匹配 para1（旧数据仅 para1 时与列表一致）。"""
    u = (uid or "").strip().lower()
    if not u:
        return False
    ou = (test.owner_uid or "").strip()
    if ou:
        return ou.lower() == u
    p1 = (test.para1 or "").strip()
    return bool(p1) and p1.lower() == u


def _match_uid_to_testrun_sql(uid: str):
    """与 _uid_owns_test_row 一致的 SQL 条件（用于 query.filter）。"""
    u = (uid or "").strip().lower()
    if not u:
        return TestRun.id == -1
    return or_(
        func.lower(TestRun.owner_uid) == u,
        and_(
            or_(TestRun.owner_uid.is_(None), func.trim(TestRun.owner_uid) == ""),
            func.lower(TestRun.para1) == u,
        ),
    )


def _filter_test_runs_by_uid(query, db: Session, uid: str):
    """配置的超管 UID（PERFARA_SUPER_UID，大小写不敏感）全量；perfara123 仅 perfara_demo_snapshot 内 test_run（演示只读，非万能）；其余 owner_uid 或 para1 兜底。"""
    if is_super_uid(uid):
        return query
    if is_demo_perfara_uid(uid):
        ids = _demo_snapshot_id_list(db)
        if not ids:
            return query.filter(TestRun.id == -1)
        return query.filter(TestRun.id.in_(ids))
    return query.filter(_match_uid_to_testrun_sql(uid))


def _first_nonempty_str(*vals) -> Optional[str]:
    for v in vals:
        if v is None:
            continue
        if isinstance(v, str):
            s = v.strip()
            if s:
                return s
    return None


def share_token_matches(provided, expected) -> bool:
    """恒定时间比较分享令牌（P3-1）。

    原先用 ``str(testid) == expected_token``，比较在首个不同字节处提前返回，
    逐字节差异会体现在耗时上——理论上可被用来逐位试探 token。分享令牌是
    120 bit 随机数，实际爆破不现实，但恒定时间比较是零成本的正确做法。

    ``hmac.compare_digest`` 对含非 ASCII 的 ``str`` 会抛 TypeError，所以先
    编码成 bytes；编码失败（含非 ASCII 字符）直接判否——合法令牌恒为
    ``t`` + 30 位十六进制，纯 ASCII。
    """
    if not provided or not expected:
        return False
    try:
        a = str(provided).encode("ascii")
        b = str(expected).encode("ascii")
    except (UnicodeEncodeError, AttributeError):
        return False
    return hmac.compare_digest(a, b)


def _parse_query_date_day(s: Optional[str]) -> Optional[datetime]:
    """前端传 YYYY-MM-DD；返回该日 0 点（naive，与入库的 started_at 一致）。"""
    if not s or not str(s).strip():
        return None
    s = str(s).strip()[:10]
    try:
        return datetime.strptime(s, "%Y-%m-%d")
    except ValueError:
        return None


def _effective_project_label(app_name: Optional[str], package_name: Optional[str]) -> Optional[str]:
    """展示/筛选用名称：非空应用名优先，否则用包名。"""
    a = (app_name or "").strip()
    if a:
        return a
    p = (package_name or "").strip()
    return p or None


def _effective_project_display_name(
    display_name: Optional[str], app_name: Optional[str], package_name: Optional[str]
) -> Optional[str]:
    """与主页列表「项目名称」一致：非空 display_name 优先，否则同 _effective_project_label。"""
    d = _first_nonempty_str(display_name)
    if d:
        return d
    return _effective_project_label(app_name, package_name)


def _project_effective_display_eq_col(project_name: str):
    """WHERE coalesce(nullif(trim(display_name),''), …) = project_name（与列表展示名一致）。"""
    pn = project_name.strip()
    dn = func.nullif(func.trim(Project.display_name), "")
    an = func.nullif(func.trim(Project.app_name), "")
    pkg = func.nullif(func.trim(Project.package_name), "")
    eff = func.coalesce(dn, an, pkg)
    return eff == pn


def _resolve_trend_project_name(
    project_name: Optional[str], app_name: Optional[str]
) -> str:
    s = (project_name or app_name or "").strip()
    if not s:
        raise HTTPException(status_code=400, detail="project_name is required")
    return s


def _norm_alias_field(s: Optional[str]) -> Optional[str]:
    """别名表：空串与数据库 NULL 对齐。"""
    if s is None:
        return None
    t = str(s).strip()
    return t if t else None


def _column_eq_optional(col, val: Optional[str]):
    """WHERE 列等于 val；val 为 None 时匹配 SQL NULL。"""
    if val is None:
        return col.is_(None)
    return col == val
