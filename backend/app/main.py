"""FastAPI 实例 + 路由挂载 + StaticFiles + 启动逻辑（端口/浏览器/托盘）（§4）。

开发：uvicorn app.main:app --reload --port 8765
发布：冻结出的 funasr-subtitle.exe 调用 run()（找空闲端口 -> 起服务 -> 开浏览器 -> 托盘）。
"""
from __future__ import annotations

import asyncio
import contextlib
import ctypes
import http.client
import json
import os
import socket
import sys
import threading
import time
import webbrowser
from collections.abc import Iterator
from contextlib import asynccontextmanager, contextmanager
from pathlib import Path

from fastapi import FastAPI, Request
from fastapi.exceptions import RequestValidationError
from fastapi.staticfiles import StaticFiles

from . import __version__
from .api.errors import _err
from .api.events import register_ws
from .api.live import register_live_ws
from .api.local import LocalAccess
from .api.routes import router
from .config import DEFAULT_PORT, bundle_dir, is_frozen
from .jobs import JobManager
from .models import ModelManager


def _frontend_dist() -> Path | None:
    """前端静态产物目录：发布期在包内，开发期在 ../frontend/dist。"""
    bundle = [bundle_dir() / "frontend_dist", bundle_dir() / "_internal" / "frontend_dist"]
    dev = [Path(__file__).resolve().parents[2] / "frontend" / "dist"]
    # 开发态必须先看 ../frontend/dist：backend/frontend_dist 是上一次打包留下的快照，
    # 它排在前面的话，uvicorn 会静默服务几周前的界面，而新构建看着像没生效。
    candidates = dev + bundle if not is_frozen() else bundle + dev
    for c in candidates:
        if c.is_dir() and (c / "index.html").exists():
            return c
    return None


@asynccontextmanager
async def _lifespan(app: FastAPI):
    app.state.jobs.start(asyncio.get_running_loop())
    try:
        yield
    finally:
        with contextlib.suppress(Exception):
            app.state.jobs.stop()
        app.state.jobs.cleanup()


def create_app() -> FastAPI:
    app = FastAPI(title="funasr-subtitle", version=__version__, lifespan=_lifespan)

    app.add_middleware(LocalAccess)
    app.state.jobs = JobManager()
    app.state.models = ModelManager()
    app.state._server = None
    app.state._shutdown = threading.Event()

    def request_shutdown() -> None:
        app.state._shutdown.set()
        with contextlib.suppress(Exception):
            app.state.jobs.stop()
            app.state.jobs.cleanup()
        server = app.state._server
        if server is not None:
            server.should_exit = True
        else:
            # 开发模式（uvicorn --reload 无 server 句柄）：延迟硬退出
            threading.Timer(0.5, lambda: os._exit(0)).start()

    app.state.request_shutdown = request_shutdown

    # 统一错误响应 {error:{code,message[,detail]}}（§7）：message 给人看，detail 放原文。
    @app.exception_handler(RequestValidationError)
    async def _validation(_req: Request, exc: RequestValidationError):
        return _err("validation_error", "请求内容不完整，请重试。", 422, detail=str(exc.errors()))

    @app.exception_handler(Exception)
    async def _unhandled(_req: Request, exc: Exception):
        return _err("internal_error", "后台出错了，请重试；还不行就重启程序。", 500, detail=str(exc))

    # 路由
    app.include_router(router)
    register_live_ws(app)
    register_ws(app)

    # 前端静态资源（放在最后，作为 SPA 兜底）
    dist = _frontend_dist()
    if dist is not None:
        app.mount("/", StaticFiles(directory=str(dist), html=True), name="spa")

    return app


app = create_app()


# ---- 便携启动器（frozen funasr-subtitle.exe 入口）----

_INSTANCE_MUTEX_NAME = r"Local\funasr-subtitle-instance"
_instance_lock_handle: int | None = None


def _acquire_instance_lock(name: str = _INSTANCE_MUTEX_NAME) -> bool:
    """Windows 命名互斥锁：只有拿到锁的进程可以启动服务。

    非 Windows 不做限制（本项目发布目标是 Windows，CI 只在 Linux 上导入模块）。
    """
    global _instance_lock_handle
    if sys.platform != "win32":
        return True
    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    create = kernel32.CreateMutexW
    create.restype = ctypes.c_void_p
    create.argtypes = [ctypes.c_void_p, ctypes.c_bool, ctypes.c_wchar_p]
    close = kernel32.CloseHandle
    close.argtypes = [ctypes.c_void_p]
    close.restype = ctypes.c_bool
    handle = create(None, False, name)
    if not handle:
        return True
    if ctypes.get_last_error() == 183:  # ERROR_ALREADY_EXISTS
        close(ctypes.c_void_p(handle))
        return False
    _instance_lock_handle = handle
    return True


def _running_instance_url(preferred: int = DEFAULT_PORT) -> str | None:
    """双击第二次时找到已在跑的本应用，直接打开页面，而不是再起一个服务。"""
    for port in range(preferred, min(preferred + 50, 65536)):
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
            s.settimeout(0.05)
            if s.connect_ex(("127.0.0.1", port)) != 0:
                continue
        try:
            conn = http.client.HTTPConnection("127.0.0.1", port, timeout=0.5)
            try:
                conn.request("GET", "/api/health")
                response = conn.getresponse()
                payload = json.loads(response.read()) if response.status == 200 else None
            finally:
                conn.close()
        except Exception:  # noqa: BLE001  端口可能是别的服务，或不是 HTTP
            continue
        if isinstance(payload, dict) and payload.get("app") == "funasr-subtitle":
            return f"http://127.0.0.1:{port}"
    return None


def _wait_for_running_instance(timeout: float = 30.0) -> str | None:
    """第二个进程等先启动的实例开始监听，然后打开它的页面。"""
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        url = _running_instance_url()
        if url:
            return url
        time.sleep(0.25)
    return None


@contextmanager
def _bind_server_socket(preferred: int = DEFAULT_PORT) -> Iterator[socket.socket]:
    """选端口后保留套接字交给 Uvicorn，避免启动间隙端口被其他进程占用。"""
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        for port in range(preferred, min(preferred + 50, 65536)):
            try:
                sock.bind(("127.0.0.1", port))
            except OSError:
                continue
            break
        else:
            sock.bind(("127.0.0.1", 0))
        yield sock


def _tray_labels(language_id: int) -> tuple[str, str]:
    # A tray icon is shared by all browser profiles. Use the Windows UI language.
    if language_id in (0x0404, 0x0C04, 0x1404, 0x7C04):  # Taiwan, Hong Kong, Macao, zh-Hant
        return "開啟 funasr-subtitle", "結束（會清除字幕）"
    if language_id & 0x03FF == 0x09:  # English, any region
        return "Open funasr-subtitle", "Quit and clear subtitles"
    return "打开 funasr-subtitle", "退出（会清除字幕）"


def _start_tray(url: str, shutdown) -> None:  # noqa: ANN001
    """系统托盘（可选，§4）。缺 pystray/pillow 时静默跳过。"""
    try:
        import pystray
        from PIL import Image, ImageDraw
    except Exception:  # noqa: BLE001  # 缺 pystray/pillow 时静默跳过托盘（可选功能）
        return

    img = Image.new("RGBA", (64, 64), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)
    d.rounded_rectangle((0, 0, 63, 63), radius=16, fill=(29, 78, 216, 255))
    for x, y0, y1 in ((12, 25, 39), (21, 17, 47), (30, 11, 53), (39, 18, 46), (48, 25, 39)):
        d.rounded_rectangle((x, y0, x + 5, y1), radius=2, fill=(255, 255, 255, 255))

    def _open(icon, item):  # noqa: ANN001
        webbrowser.open(url)

    def _quit(icon, item):  # noqa: ANN001
        icon.stop()
        shutdown()

    language_id = ctypes.windll.kernel32.GetUserDefaultUILanguage() if sys.platform == "win32" else 0
    open_label, quit_label = _tray_labels(language_id)
    icon = pystray.Icon("funasr-subtitle", img, "funasr-subtitle",
                        menu=pystray.Menu(
                            pystray.MenuItem(open_label, _open, default=True),
                            pystray.MenuItem(quit_label, _quit)))
    threading.Thread(target=icon.run, daemon=True).start()


def run() -> None:
    if not _acquire_instance_lock():
        existing = _wait_for_running_instance()
        if existing:
            webbrowser.open(existing)
        return

    existing = _running_instance_url()
    if existing:
        webbrowser.open(existing)
        return

    import uvicorn

    with _bind_server_socket() as sock:
        port = sock.getsockname()[1]
        url = f"http://127.0.0.1:{port}"
        config = uvicorn.Config(app, host="127.0.0.1", port=port, log_level="warning")
        server = uvicorn.Server(config)
        app.state._server = server
        _start_tray(url, app.state.request_shutdown)

        def _open_browser() -> None:
            while not server.started:
                if server.should_exit or app.state._shutdown.wait(0.1):
                    return
            if not server.should_exit:
                webbrowser.open(url)

        threading.Thread(target=_open_browser, daemon=True).start()
        try:
            server.run(sockets=[sock])
        finally:
            app.state._shutdown.set()


if __name__ == "__main__":
    run()
