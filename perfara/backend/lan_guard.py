"""局域网访问守卫（S-5）。

背景：服务默认只听 127.0.0.1，但 `--host 0.0.0.0` 会把无鉴权的看板整个暴露给
同一网络里的任何人（uid 是客户端自称的，形同虚设）。此前只打印一行 WARNING。

方案：中间件按来源 IP 区分——
  · 本机（127.* / ::1 / loopback）：永远放行，本地采集与全部现有测试不受影响；
  · 非本机：必须带有效 token（query `?token=` 或 header `X-Perfara-Token`），
    token 由启动器随机生成并通过环境变量 PERFARA_LAN_TOKEN 传入、打印在控制台。

未配置 token 时一律拒绝非本机请求（安全默认：开了 0.0.0.0 却没设 token = 拒绝所有远程访问）。

依赖分层：纯函数（is_local_client / token_ok）零第三方依赖，可在没有 FastAPI 的
环境里单测；Starlette 只在 install() 时导入。
"""
import hmac
import os
from ipaddress import ip_address

TOKEN_QUERY = 'token'
TOKEN_HEADER = 'x-perfara-token'
ENV_TOKEN = 'PERFARA_LAN_TOKEN'
LOCAL_IPS = {'127.0.0.1', '::1', '::ffff:127.0.0.1'}


def is_local_client(host):
    """判断请求来源是否本机；解析失败时按非本机处理（保守）。"""
    if not host:
        return False
    h = str(host).strip().lower()
    # 不能用 h.startswith('127.') —— '127.0.0.1.evil.com' 会匹配，成为绕过鉴权的入口
    # （单测已覆盖）。必须走精确 IP 解析。
    if h in LOCAL_IPS or h in ('ip6-localhost', 'localhost'):
        return True
    try:
        return ip_address(h).is_loopback
    except ValueError:
        return False


def is_local_host_header(value):
    """判断 ``Host`` 头（``host[:port]``）是不是本机/内网地址字面量（P1-1）。

    DNS rebinding 下，攻击者把自己的域名解析到 127.0.0.1，浏览器视为同源，
    于是 Origin 与 Host 都是 ``evil.com`` —— 只比较两者相等的跨站守卫拦不住。
    这里只信地址字面量：域名一律拒绝（判定结果无法被攻击者控制）；
    局域网用 IP 访问不受影响，因为 IP 字面量不会被重绑定成别人的机器。

    纯函数、零第三方依赖，便于无 FastAPI 环境下单测。
    """
    if not value:
        return False
    host = str(value).strip().lower()
    if host.startswith('['):
        # IPv6 字面量形如 ``[::1]:8000``
        end = host.find(']')
        if end < 0:
            return False
        bare = host[1:end]
    else:
        bare = host.rsplit(':', 1)[0] if host.count(':') == 1 else host
    if bare in ('localhost', '127.0.0.1', '::1'):
        return True
    try:
        ip = ip_address(bare)
    except ValueError:
        # 域名（含 ``127.0.0.1.evil.com`` 这类前缀伪装）一律不放行
        return False
    return ip.is_loopback or ip.is_private or ip.is_link_local


def token_ok(request, token):
    """检查 query / header 中是否有与期望 token 完全一致的值（常量时间比较）。"""
    given = request.query_params.get(TOKEN_QUERY) or request.headers.get(TOKEN_HEADER) or ''
    return bool(token) and hmac.compare_digest(str(given), str(token))


def install(app, token=None):
    """安装局域网守卫中间件；已安装时不重复添加。"""
    from starlette.middleware.base import BaseHTTPMiddleware
    from starlette.responses import JSONResponse

    token = token if token is not None else os.environ.get(ENV_TOKEN, '')

    class LANGuardMiddleware(BaseHTTPMiddleware):
        """LANGuardMiddleware 的对外契约。"""
        def __init__(self, inner_app):
            super().__init__(inner_app)
            self.token = token

        async def dispatch(self, request, call_next):
            """dispatch 的对外契约。"""
            host = request.client.host if request.client else ''
            if is_local_client(host) or token_ok(request, self.token):
                return await call_next(request)
            return JSONResponse(
                status_code=403,
                content={'detail': 'remote access requires a valid token '
                                   '(?token=... or X-Perfara-Token header)'},
            )

    LANGuardMiddleware.__name__ = 'LANGuardMiddleware'
    for mw in app.user_middleware:
        if getattr(mw.cls, '__name__', '') == 'LANGuardMiddleware':
            return False
    app.add_middleware(LANGuardMiddleware)
    return True
