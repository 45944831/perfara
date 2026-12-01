from __future__ import annotations

import os
from typing import Optional

from fastapi import HTTPException, Request

# 万能查看（仅此 UID，大小写不敏感）：可列出/查看/管理任意用户的数据；上传仍以请求中的 uid 为 owner。
# 默认禁用：uid 由调用方自报且服务无鉴权，内置万能 UID 会让任何请求方都能拿到全库权限。
# 只有显式设置 PERFARA_SUPER_UID 才启用（测试夹具需要时用；生产环境不建议开启）。
_SUPER_UID_CANONICAL = (os.environ.get("PERFARA_SUPER_UID", "") or "").strip().lower()


def is_super_uid(uid: Optional[str]) -> bool:
    """判断 UID 是否为显式配置的超级 UID（默认禁用）。"""
    if not _SUPER_UID_CANONICAL or not uid:
        return False
    return str(uid).strip().lower() == _SUPER_UID_CANONICAL


# 演示账号（非万能、非全库）：仅可读 perfara_demo_snapshot 中登记的 test_run；禁止上传/改删；快照表不随业务自动追加新行。
_DEMO_PERFARA_CANONICAL = "perfara123"


def is_demo_perfara_uid(uid: Optional[str]) -> bool:
    """判断 UID 是否为只读演示账号 perfara123。"""
    return bool(uid and str(uid).strip().lower() == _DEMO_PERFARA_CANONICAL)


def resolve_uid(request: Request) -> Optional[str]:
    """解析 UID：查询参数 `uid` → 请求头 `X-WebPerf-Uid` / `X-Uid`（无 Session / 无登录接口）。"""
    uq = (request.query_params.get("uid") or "").strip()
    if uq:
        return uq
    uid = request.headers.get("X-WebPerf-Uid") or request.headers.get("X-Uid")
    if uid:
        u = uid.strip()
        if u:
            return u
    return None


def require_uid(request: Request) -> str:
    """从查询参数或请求头解析 UID；缺失时抛 400。"""
    uid = resolve_uid(request)
    if uid:
        return uid
    raise HTTPException(
        status_code=400,
        detail="uid is required (query param ?uid=... or header X-WebPerf-Uid)",
    )
