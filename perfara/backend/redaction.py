# -*- coding: utf-8 -*-
"""对外产物脱敏（S-02）—— 后端侧实现。

``/api/public/test`` 是**公开链接**：任何人拿到 share token 都能读，
因此返回体里不能出现真机型号、设备唯一标识、真实包名与应用名。

本模块与客户端侧 ``_client_src/app/src/redaction.js`` 是同一套口径
（字段分组、占位符、平台标签完全一致），由 ``tools/check_redaction_sync.py``
做一致性守卫 —— 两边任一侧改了字段分组而另一侧没跟上，守卫即报错。

口径：
    device.deviceId / device.udid   -> 已脱敏
    device.brand / model / name     -> 平台级标签（Android 设备 / iOS 设备 / PC 设备）
    device.bundleId                 -> com.example.app
    device.appName                  -> 示例应用
    project.package_name            -> com.example.app
    project.app_name / display_name -> 示例应用
"""

from typing import Any, Dict, List, Optional, Tuple

REDACTED_ID = "已脱敏"
REDACTED_PACKAGE = "com.example.app"
REDACTED_APP_NAME = "示例应用"

# ── 字段分组（与 redaction.js 一一对应，守卫按组名比对）────────────────────────
DEVICE_ID_FIELDS = ("deviceId", "udid")
DEVICE_MODEL_FIELDS = ("brand", "model", "name")
APP_ID_FIELDS = ("bundleId",)
APP_NAME_FIELDS = ("appName",)

PROJECT_PACKAGE_FIELDS = ("package_name",)
PROJECT_APP_NAME_FIELDS = ("app_name", "display_name", "project_display_name")

_PLATFORM_LABELS = {"android": "Android 设备", "ios": "iOS 设备", "pc": "PC 设备"}


def platform_label(value: Any) -> str:
    """平台级标签：不带型号、不带系统版本。"""
    v = str(value or "").strip().lower()
    return _PLATFORM_LABELS.get(v, "未知设备")


def redact_device(device: Any) -> Any:
    """脱敏设备对象（返回副本，不改原对象）。"""
    if not isinstance(device, dict):
        return device
    out = dict(device)
    for f in DEVICE_ID_FIELDS:
        if out.get(f):
            out[f] = REDACTED_ID
    label = platform_label(out.get("category") or out.get("platform"))
    for f in DEVICE_MODEL_FIELDS:
        if out.get(f):
            out[f] = label
    for f in APP_ID_FIELDS:
        if out.get(f):
            out[f] = REDACTED_PACKAGE
    for f in APP_NAME_FIELDS:
        if out.get(f):
            out[f] = REDACTED_APP_NAME
    return out


def collect_device_secrets(device: Any) -> List[Tuple[str, str]]:
    """收集设备身份原文，用于文本级兜底替换。

    返回 [(原文, 占位符)]，按原文长度倒序（先替换更具体的串）。
    """
    if not isinstance(device, dict):
        return []
    label = platform_label(device.get("category") or device.get("platform"))
    pairs: List[Tuple[str, str]] = []

    def _push(value: Any, to: str) -> None:
        s = str(value or "").strip()
        if not s or len(s) < 2:
            return
        pairs.append((s, to))

    for f in DEVICE_ID_FIELDS:
        _push(device.get(f), REDACTED_ID)
    for f in DEVICE_MODEL_FIELDS:
        _push(device.get(f), label)
    for f in APP_ID_FIELDS:
        _push(device.get(f), REDACTED_PACKAGE)
    for f in APP_NAME_FIELDS:
        _push(device.get(f), REDACTED_APP_NAME)
    pairs.sort(key=lambda p: len(p[0]), reverse=True)
    return pairs


def redact_text(value: Any, secrets: List[Tuple[str, str]]) -> Any:
    """把字符串里的敏感原文替换成占位符；非字符串原样返回。"""
    if not isinstance(value, str) or not value or not secrets:
        return value
    out = value
    for src, dst in secrets:
        if src and src in out:
            out = out.replace(src, dst)
    return out


def redact_payload(payload: Any, secrets: List[Tuple[str, str]]) -> Any:
    """递归脱敏一个自由结构的 payload（dict / list / 标量）。"""
    if isinstance(payload, dict):
        out = {}
        for k, v in payload.items():
            if k in DEVICE_ID_FIELDS and v:
                out[k] = REDACTED_ID
            elif k in DEVICE_MODEL_FIELDS and v:
                out[k] = platform_label(payload.get("category") or payload.get("platform"))
            elif k in APP_ID_FIELDS and v:
                out[k] = REDACTED_PACKAGE
            elif k in APP_NAME_FIELDS and v:
                out[k] = REDACTED_APP_NAME
            else:
                out[k] = redact_payload(v, secrets)
        return out
    if isinstance(payload, list):
        return [redact_payload(v, secrets) for v in payload]
    return redact_text(payload, secrets)


def redact_public_detail(out: Any) -> Any:
    """脱敏 ``TestRunDetailOut``（/api/public/test 的返回体）。

    公开链接只应暴露「性能数据本体」，任何身份信息一律不带：
    owner_uid / para1 / para2 / label / device 型号 / 真实包名 / 应用名。
    """
    if out is None:
        return out
    test = getattr(out, "test", None)
    if test is not None:
        test.owner_uid = None
        test.para1 = None
        test.para2 = None
        test.label = None
        if getattr(test, "device", None):
            test.device = platform_label(test.category)
        for f in PROJECT_PACKAGE_FIELDS:
            if getattr(test, f, None):
                setattr(test, f, REDACTED_PACKAGE)
        for f in PROJECT_APP_NAME_FIELDS:
            if getattr(test, f, None):
                setattr(test, f, REDACTED_APP_NAME)
    project = getattr(out, "project", None)
    if project is not None:
        for f in PROJECT_PACKAGE_FIELDS:
            if getattr(project, f, None):
                setattr(project, f, REDACTED_PACKAGE)
        for f in PROJECT_APP_NAME_FIELDS:
            if getattr(project, f, None):
                setattr(project, f, REDACTED_APP_NAME)
    # test_raw / blobs 里可能混进设备身份（原始 payload 的 device 段）
    raw = getattr(out, "test_raw", None)
    if isinstance(raw, dict):
        secrets = collect_device_secrets(raw.get("device") if isinstance(raw.get("device"), dict) else {})
        out.test_raw = redact_payload(raw, secrets)
    for blob in getattr(out, "blobs", None) or []:
        content = getattr(blob, "content", None)
        if isinstance(content, dict) and content:
            secrets = collect_device_secrets(
                content.get("device") if isinstance(content.get("device"), dict) else {}
            )
            blob.content = redact_payload(content, secrets)
    return out
