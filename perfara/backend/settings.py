from functools import lru_cache
import os
try:
    from pydantic_settings import BaseSettings  # pydantic v2
except Exception:
    from pydantic import BaseSettings  # fallback for v1

from .paths import resource, user_data

# 打包后 chart-configs 随只读资源一起解包；源码运行时即 backend/chart-configs。
_cfg_dir = resource("backend", "chart-configs")
if not _cfg_dir.is_dir():
    _cfg_dir = user_data("backend", "chart-configs")
CONFIGS_DIR = str(_cfg_dir)
try:
    os.makedirs(CONFIGS_DIR, exist_ok=True)
except OSError:
    pass


class Settings(BaseSettings):
    """保留 session_secret 仅兼容旧环境变量；当前 API 不再使用 Session。

    默认值故意为空：旧默认串 `dev-webperf-session-change-me` 是可预测常量，
    一旦将来恢复 Session 而没人改配置，等于所有人共用同一把签名密钥。
    留空时若真的有代码要用，会立刻拿到空串而不是「看起来能用」的假密钥；
    需要 Session 的部署必须显式设置 WEBPERF_SESSION_SECRET（>=32 字节随机值）。
    """

    session_secret: str = ""

    class Config:
        env_prefix = "WEBPERF_"


@lru_cache()
def get_settings() -> Settings:
    """get_settings 的对外契约。"""
    return Settings()

