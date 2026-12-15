"""上传 payload 的类型、时间和 schema 校验。"""

from datetime import datetime
from typing import Any, Dict

from fastapi import HTTPException

from .utils import as_text


def parse_timestamp(value: Any) -> datetime:
    """解析上传数据中的时间戳，兼容秒/毫秒与历史格式。"""
    if value is None:
        return datetime.utcnow()
    if isinstance(value, (int, float)):
        if value > 1_000_000_000_000:
            value = value / 1000.0
        return datetime.utcfromtimestamp(value)
    if isinstance(value, str):
        try:
            return datetime.fromisoformat(value.replace("Z", "+00:00"))
        except Exception:
            pass
    return datetime.utcnow()


def normalize_device(payload: Dict[str, Any]) -> str:
    """归一化设备字段，统一平台与机型标识。"""
    device = payload.get("device") or {}
    if isinstance(device, dict):
        return as_text(device.get("name")) or ""
    if isinstance(device, str):
        return device
    return ""


def _ensure(cond: bool, field: str, msg: str = "invalid_schema"):
    """断言条件成立，否则抛出带字段路径的 400。"""
    if not cond:
        raise HTTPException(status_code=400, detail={"code": "invalid_schema", "field": field, "message": msg})


def validate_schema_and_get_category(payload: Dict[str, Any]) -> str:
    """校验上传 payload 的 schema 并返回 category（device 优先于 root）。"""
    _ensure(isinstance(payload, dict), "root", "payload must be object")
    device = payload.get("device")
    _ensure(isinstance(device, dict), "device", "device must be object")
    perf = payload.get("perf")
    _ensure(isinstance(perf, list) and len(perf) > 0, "perf", "perf must be non-empty array")
    for i, it in enumerate(perf):
        _ensure(isinstance(it, dict), f"perf[{i}]", "perf item must be object")
        _ensure("timestamp" in it, f"perf[{i}].timestamp", "timestamp is required")
    cat_dev = device.get("category")
    cat_root = payload.get("category")
    category = cat_dev or cat_root
    _ensure(category in ("android", "ios", "ios_gpu", "pc"), "category", "unsupported category")
    if cat_root and cat_dev and cat_root != cat_dev:
        raise HTTPException(status_code=400, detail={"code": "invalid_schema", "field": "category", "message": "category mismatch"})
    return category


def validate_tag(perf_len: int, tag: Any) -> None:
    """校验根级 tag 的 perf 数组闭区间。"""
    if tag is None:
        return
    _ensure(isinstance(tag, list), "tag", "tag must be array")
    for i, pair in enumerate(tag):
        _ensure(isinstance(pair, list) and len(pair) >= 2, f"tag[{i}]", "each item must be [start, end]")
        try:
            s = int(pair[0])
            e = int(pair[1])
        except (TypeError, ValueError):
            raise HTTPException(
                status_code=400,
                detail={"code": "invalid_schema", "field": f"tag[{i}]", "message": "start/end must be integers"},
            )
        _ensure(0 <= s < perf_len, f"tag[{i}].start", "start out of range")
        _ensure(0 <= e < perf_len, f"tag[{i}].end", "end out of range")
        _ensure(s <= e, f"tag[{i}]", "start must be <= end")

