from fastapi import WebSocket, WebSocketDisconnect

from .models import _model_ready


def register_ws(app) -> None:
    @app.websocket("/ws/jobs/{job_id}")
    async def ws_job(ws: WebSocket, job_id: str):
        await ws.accept()
        mgr = ws.app.state.jobs
        broker = mgr.broker
        q = broker.subscribe(f"job:{job_id}")
        try:
            # 若任务已是终态，立即补发一次
            job = mgr.get(job_id)
            if job and job.status.value in {"done", "error"}:
                if job.status.value == "done":
                    await ws.send_json({"type": "done", "job": job.model_dump(mode="json")})
                else:
                    e = job.error
                    await ws.send_json({"type": "error",
                                        "code": e.code if e else "error",
                                        "message": e.message if e else "",
                                        "detail": e.detail if e else None})
                return
            while True:
                event = await q.get()
                await ws.send_json(event)
                if event.get("type") in {"done", "error"}:
                    break
        except WebSocketDisconnect:
            pass
        finally:
            broker.unsubscribe(f"job:{job_id}", q)

    @app.websocket("/ws/models/{model_id:path}")
    async def ws_model(ws: WebSocket, model_id: str):
        await ws.accept()
        jobs = ws.app.state.jobs
        mgr = ws.app.state.models
        broker = jobs.broker
        q = broker.subscribe(f"model:{model_id}")
        try:
            # 以磁盘为准：已下载则立刻补发 done（覆盖「连上前就下完」「下载线程已死但文件已就位」
            # 以及避免对已被删除的模型补发过期 done）。
            try:
                already = _model_ready(mgr, model_id)
            except Exception:  # noqa: BLE001  未知 model_id 等
                already = False
            if already:
                await ws.send_json({"type": "done"})
                return
            last = jobs.model_status.get(model_id)
            if last and last.get("type") == "error":  # 上次下载失败：补发错误
                await ws.send_json(last)
                return
            while True:
                event = await q.get()
                await ws.send_json(event)
                if event.get("type") in {"done", "error"}:
                    break
        except WebSocketDisconnect:
            pass
        finally:
            broker.unsubscribe(f"model:{model_id}", q)
