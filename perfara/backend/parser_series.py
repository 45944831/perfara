"""metricConfig 过滤、展示顺序和上传去重载荷。"""

import json
from typing import Any, DefaultDict, Dict, List, Optional

from .parser_rules import METRIC_GROUPS, METRIC_SERIES_MAP
from .utils import compute_content_hash

MAX_LABEL_LEN = 1024


def normalize_metric_config(payload: Dict[str, Any]) -> Optional[Dict[str, bool]]:
    """payload.metricConfig → 已知组的开关；旧数据返回 None。"""
    cfg = payload.get("metricConfig") if isinstance(payload, dict) else None
    if not isinstance(cfg, dict) or not cfg:
        return None
    out: Dict[str, bool] = {}
    for group in METRIC_GROUPS:
        if group in cfg:
            out[group] = bool(cfg[group])
    return out or None


def normalize_metric_order(payload: Dict[str, Any]) -> Optional[List[str]]:
    """payload.metricOrder → 去重、只认已知指标组；兼容旧的 __order。"""
    if not isinstance(payload, dict):
        return None
    order = payload.get("metricOrder")
    if not isinstance(order, list) or not order:
        cfg = payload.get("metricConfig")
        order = cfg.get("__order") if isinstance(cfg, dict) else None
    if not isinstance(order, list) or not order:
        return None
    out: List[str] = []
    for group in order:
        if isinstance(group, str) and group in METRIC_GROUPS and group not in out:
            out.append(group)
    return out or None


def filter_series_by_metric_config(
    series: DefaultDict[str, List[Any]],
    category: str,
    metric_config: Optional[Dict[str, bool]],
) -> List[str]:
    """删除被移除组的 series 键，返回实际命中的组名。"""
    if not metric_config:
        return []
    rules = METRIC_SERIES_MAP.get(category, {})
    removed: List[str] = []
    for group, enabled in metric_config.items():
        if enabled:
            continue
        patterns = rules.get(group)
        if not patterns:
            continue
        hit = False
        for key in list(series.keys()):
            for pattern in patterns:
                if (pattern.endswith(".") and key.startswith(pattern)) or key == pattern:
                    del series[key]
                    hit = True
                    break
        if hit:
            removed.append(group)
    return removed


def filter_perf_items_for_raw(
    perf: List[Dict[str, Any]],
    category: str,
    metric_config: Optional[Dict[str, bool]],
) -> List[Dict[str, Any]]:
    """按 metricConfig 删除 raw_json 中被移除组的字段。"""
    if not metric_config:
        return perf
    rules = METRIC_SERIES_MAP.get(category, {})
    patterns: List[str] = []
    for group, enabled in metric_config.items():
        if not enabled:
            patterns.extend(rules.get(group, []))
    if not patterns:
        return perf
    for item in perf:
        if not isinstance(item, dict):
            continue
        for pattern in patterns:
            if pattern.endswith("."):
                item.pop(pattern[:-1], None)
            elif "." in pattern:
                top, sub = pattern.split(".", 1)
                box = item.get(top)
                if isinstance(box, dict):
                    box.pop(sub, None)
                    if not box:
                        item.pop(top, None)
            else:
                item.pop(pattern, None)
    return perf


def canonical_payload_for_hash(
    payload: Dict[str, Any],
    category: str,
    metric_config: Optional[Dict[str, bool]],
) -> Dict[str, Any]:
    """哈希与落库共用的规范化载荷：只按 metricConfig 过滤一次。"""
    if not metric_config:
        return payload
    raw = json.loads(json.dumps(payload, ensure_ascii=False, allow_nan=False))
    items = raw.get("perf")
    if isinstance(items, list):
        raw["perf"] = filter_perf_items_for_raw(items, category, metric_config)
    raw["metricConfig"] = metric_config
    return raw


def canonical_content_hash(payload: Dict[str, Any], validate_category) -> str:
    """校验由调用方注入，避免 series 层依赖 validation 层形成循环。"""
    category = validate_category(payload)
    metric_config = normalize_metric_config(payload)
    return compute_content_hash(canonical_payload_for_hash(payload, category, metric_config))

