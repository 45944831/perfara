"""统一路径解析：同一套代码既能在源码目录运行，也能在 PyInstaller 打包后的 exe 里运行。

打包后有两类目录，必须分开：
- 只读资源（前端构建产物、图表配置、种子数据库）→ 位于 PyInstaller 的解包目录 ``sys._MEIPASS``；
- 可写数据（数据库、日志）→ 位于 exe 所在目录，便携式程序拷走即可带走数据。
"""
from __future__ import annotations

import os
import sys
from pathlib import Path

#: 是否运行在 PyInstaller 打包环境中
FROZEN = bool(getattr(sys, "frozen", False))


def _bundle_root() -> Path:
    """只读资源根目录。"""
    if FROZEN:
        return Path(getattr(sys, "_MEIPASS", Path(sys.executable).resolve().parent))
    return Path(__file__).resolve().parent.parent


def _fallback_root() -> Path:
    """exe 同级目录不可写时的降级目录（P2-2）。

    典型场景：程序被解压到 ``C:\\Program Files\\...`` 等需要管理员权限的位置，
    直接 ``makedirs`` 会抛 PermissionError 导致启动即崩。此时退到用户数据目录，
    保证「能起来」优先于「便携」。
    """
    if os.name == "nt":
        base = os.environ.get("LOCALAPPDATA") or os.environ.get("APPDATA")
        if base:
            return Path(base, "Perfara")
        return Path.home() / "AppData" / "Local" / "Perfara"
    if sys.platform == "darwin":
        return Path.home() / "Library" / "Application Support" / "Perfara"
    base = os.environ.get("XDG_DATA_HOME") or str(Path.home() / ".local" / "share")
    return Path(base) / "perfara"


def _is_writable(d: Path) -> bool:
    """实写探测：尝试在目录里建/删一个临时文件。"""
    try:
        d.mkdir(parents=True, exist_ok=True)
        probe = d / ".perfara_write_probe"
        probe.write_text("ok", encoding="utf-8")
        probe.unlink()
        return True
    except Exception:
        return False


def _app_root() -> Path:
    """可写数据根目录。可用环境变量 PERFARA_HOME 覆盖（例如放到 U 盘固定目录）。

    若首选目录不可写（只读安装位置），自动降级到用户数据目录 —— 显式指定
    PERFARA_HOME 时不做降级，交给用户排查。
    """
    env = (os.environ.get("PERFARA_HOME") or "").strip()
    if env:
        return Path(env).expanduser().resolve()
    primary = (
        Path(sys.executable).resolve().parent if FROZEN
        else Path(__file__).resolve().parent.parent
    )
    if _is_writable(primary):
        return primary
    fallback = _fallback_root()
    if _is_writable(fallback):
        return fallback
    # 都不可写：仍返回首选目录，让后续错误信息指向用户实际选择的位置
    return primary


BUNDLE_ROOT = _bundle_root()
APP_ROOT = _app_root()


def resource(*parts: str) -> Path:
    """只读资源路径（打包后在解包目录，源码运行时在项目根）。"""
    return BUNDLE_ROOT.joinpath(*parts)


def user_data(*parts: str) -> Path:
    """可写数据路径（打包后在 exe 同级目录，源码运行时在项目根）。"""
    return APP_ROOT.joinpath(*parts)


def ensure_data_dir() -> Path:
    """确保 data 目录存在并返回其路径。"""
    d = user_data("data")
    d.mkdir(parents=True, exist_ok=True)
    return d


def seed_database(target: Path, bundled: Path | None = None) -> bool:
    """首次运行时把随包携带的演示数据库复制到可写目录。

    返回 True 表示发生了复制。目标已存在时不覆盖，避免升级 exe 冲掉用户数据。
    """
    target = Path(target)
    if target.exists():
        return False
    src = Path(bundled) if bundled else resource("data", "webperf.db")
    if not src.is_file():
        return False
    target.parent.mkdir(parents=True, exist_ok=True)
    try:
        import shutil

        shutil.copy2(src, target)
        return True
    except Exception:
        return False
