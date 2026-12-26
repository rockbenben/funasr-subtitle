from __future__ import annotations

import threading

from fastapi import APIRouter, Request

from ..models import DEFAULT_MODEL_ID, ModelManager, get_model
from ..models.registry import ASR_MODELS
from .errors import _err

router = APIRouter()


def _full_backend() -> bool:
    """当前跑的是不是完整版（torch）后端。面板的体积/就位判定都随它变。"""
    from ..engine import backend
    return backend() == "full"


def _model_ready(mgr: ModelManager, model_id: str) -> bool:
    """当前后端真正能用的判断：onnx 看 onnx_parts 清单，full 看 _full_parts 清单。

    两侧都不只看 ASR 本体：还要 VAD（+ 不自带标点时的 ct-punc）齐了才算就位；
    实时模型 `streaming=True` 是例外，清单里只有本体（onnx 侧另查 required_files）。
    cam++ 不在清单里，勾了说话人分离才由 funasr 在加载引擎时补下。
    """
    if _full_backend():
        return mgr.full_downloaded(model_id)
    return mgr.onnx_downloaded(model_id)


@router.get("/models")
async def list_models(request: Request) -> dict:
    from ..engine import compute_label
    mgr: ModelManager = request.app.state.models
    full = _full_backend()
    out = []
    for spec in ASR_MODELS:
        out.append({
            "id": spec.id, "name": spec.name, "task": spec.task,
            # 体积与「已就位」都按后端取：onnx 包是 onnx 仓库的量级（几百 MB），
            # 完整版是 pt 权重（0.9–2.1 GB），拿 onnx 的数字充数会骗人。
            "size_mb": mgr.full_total_mb(spec.id) if full else mgr.onnx_total_mb(spec.id),
            "downloaded": _model_ready(mgr, spec.id),
            # 说话人分离仅完整版(full) + Paraformer 系（能出 sentence_info）支持
            "diarization": full and spec.engine in ("paraformer", "contextual"),
            "streaming": spec.streaming,
        })
    return {"models": out, "default_id": DEFAULT_MODEL_ID,
            "compute": compute_label()}


@router.post("/models/{model_id:path}/download")
async def download_model(model_id: str, request: Request):
    try:
        get_model(model_id)
    except KeyError:
        return _err("unknown_model", "没有这个模型。", 404, detail=model_id)

    mgr: ModelManager = request.app.state.models
    jobs = request.app.state.jobs
    broker = jobs.broker
    full = _full_backend()
    jobs.model_status[model_id] = {"type": "downloading"}  # 进行中：迟到订阅者不会被误判终态

    def _run() -> None:
        def progress(pct: float, got_mb: float, total_mb: float) -> None:
            broker.publish(f"model:{model_id}", {
                "type": "download", "percent": pct,
                "downloaded_mb": got_mb, "total_mb": total_mb,
            })
        try:
            if full:
                mgr.download_full(model_id, progress=progress)
            else:
                mgr.download_onnx(model_id, progress=progress)
            ev = {"type": "done"}
        except Exception as e:  # noqa: BLE001
            ev = {"type": "error", "code": "download_failed", "message": "下载失败，点重试", "detail": str(e)}
        jobs.model_status[model_id] = ev  # 记录终态，供 WS 迟到订阅者补发
        broker.publish(f"model:{model_id}", ev)

    threading.Thread(target=_run, daemon=True).start()
    return {"ok": True}
