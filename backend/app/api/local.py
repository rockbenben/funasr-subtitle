"""Restrict the local API and WebSocket handshakes to the app's own origin."""
import re

from starlette.datastructures import Headers
from starlette.types import ASGIApp, Receive, Scope, Send

from .errors import _err

_LOCAL = re.compile(r"(?:localhost|127\.0\.0\.1|\[::1\])(?::[0-9]{1,5})?", re.I)


class LocalAccess:
    def __init__(self, app: ASGIApp):
        self.app = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] not in {"http", "websocket"}:
            await self.app(scope, receive, send)
            return

        headers = Headers(scope=scope)
        host = headers.get("host", "")
        origin = headers.get("origin")
        scheme = "https" if scope["scheme"] in {"https", "wss"} else "http"
        local = len(headers.getlist("host")) == 1 and _LOCAL.fullmatch(host)
        same_origin = len(headers.getlist("origin")) == 1 and origin == f"{scheme}://{host}"
        if scope["type"] == "websocket":
            # 浏览器的 WebSocket API 不能自定义请求头，握手必须核对来源和端口。
            if not local or not same_origin:
                await send({"type": "websocket.close", "code": 1008})
                return
        else:
            write = scope["method"] not in {"GET", "HEAD", "OPTIONS"}
            if not local or (write and (
                headers.get("x-funasr-subtitle") != "1" or (origin is not None and not same_origin)
            )):
                response = _err("forbidden", "请从本机打开的字幕页面重试。", 403)
                await response(scope, receive, send)
                return

        await self.app(scope, receive, send)
