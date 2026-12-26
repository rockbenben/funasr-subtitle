"""REST + WebSocket 路由（§7）。"""
from __future__ import annotations

import io
import re
import shutil
import threading
import uuid
import zipfile
from pathlib import Path
from urllib.parse import quote

from fastapi import APIRouter, File, Form, Request, UploadFile, WebSocket, WebSocketDisconnect
from fastapi.responses import JSONResponse, Response

from .. import __version__
from ..config import MAX_UPLOAD_MB, jobs_dir
from ..models import DEFAULT_MODEL_ID, ModelManager, get_model
from ..models.registry import ASR_MODELS
from ..schemas import BatchExportRequest, JobOptions, JobStatus, UpdateSegmentsRequest
from ..subtitle import EXPORT_FORMATS, export_segments

router = APIRouter(prefix="/api")


def _err(code: str, message: str, status: int = 400, detail: str | None = None) -> JSONResponse:
    body = {"code": code, "message": message}
    if detail:
        body["detail"] = detail
    return JSONResponse(status_code=status, content={"error": body})


_ASCII_FILENAME = re.compile(r"[^A-Za-z0-9._-]+")


def _content_disposition(stem: str, ext: str) -> str:
    """HTTP 头只能放 latin-1；中文名放 RFC 5987 的 filename*，再给个 ASCII 回退。"""
    safe_stem = _ASCII_FILENAME.sub("_", stem).strip("._") or "subtitle"
    filename = f"{stem or 'subtitle'}.{ext}"
    quoted = quote(filename, safe="")
    return f'attachment; filename="{safe_stem}.{ext}"; filename*=UTF-8\'\'{quoted}'


_WIN_RESERVED_STEM = re.compile(r"^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$", re.IGNORECASE)


def _safe_zip_stem(filename: str) -> str:
    """去掉可能残留的路径分隔符、控制字符与 Windows 保留设备名，避免 ZIP 条目异常或解压失败。"""
    normalized = filename.replace("\\", "/")
    stem = Path(normalized).stem.strip()
    stem = re.sub(r'[\x00-\x1f<>:"/\\|?*]+', "_", stem).strip(" .")
    if not stem:
        return "subtitle"
    if _WIN_RESERVED_STEM.match(stem):
        return f"_{stem}"
    return stem


# ---- health ----
@router.get("/health")
async def health() -> dict:
    return {"status": "ok", "app": "funasr-subtitle", "version": __version__}


# ---- models ----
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


# ---- jobs ----
# File()/Form() 写在参数默认值里是 FastAPI 的规定写法（依赖注入靠读签名），
# 不能改成在函数体内取值——那样 FastAPI 就识别不出这是表单字段了。
@router.post("/jobs")
async def create_job(
    request: Request,
    file: UploadFile = File(...),
    model_id: str = Form(""),
    language: str = Form("auto"),
    diarization: str = Form("false"),
    hotwords: str = Form(""),
    use_gpu: str = Form("false"),
    max_chars: int = Form(30),
    pause_ms: int = Form(0),
    itn: str = Form("true"),
    punctuation: str = Form("auto"),
):
    mgr = request.app.state.jobs
    if mgr.live_active:
        return _err("busy", "正在实时转写，请先停止录音，再转写文件。", 409)
    try:
        if get_model(model_id or DEFAULT_MODEL_ID).streaming:
            return _err("live_only", "这个模型用于实时转写，请为文件选择其他模型。")
    except KeyError:
        return _err("unknown_model", "没有这个模型。", 404)
    # 落盘上传文件到 jobs/<uuid>/<filename>
    safe_name = Path(file.filename or "input").name
    dest_dir = jobs_dir() / uuid.uuid4().hex[:12]
    dest_dir.mkdir(parents=True, exist_ok=True)
    dest = dest_dir / safe_name
    limit = MAX_UPLOAD_MB * 1024 * 1024 if MAX_UPLOAD_MB > 0 else 0
    written = 0
    too_large = False
    try:
        with dest.open("wb") as f:
            while chunk := await file.read(1024 * 1024):
                written += len(chunk)
                if limit and written > limit:
                    too_large = True
                    break
                f.write(chunk)
    except Exception:  # noqa: BLE001  写盘失败/客户端中断 -> 清理半成品，不留垃圾
        shutil.rmtree(dest_dir, ignore_errors=True)
        return _err("upload_failed", "文件没传上后台，请重新拖一次", 400)
    if too_large:
        shutil.rmtree(dest_dir, ignore_errors=True)
        return _err("file_too_large", f"文件太大（上限 {MAX_UPLOAD_MB} MB），先切成小段再试", 413)

    options = JobOptions(
        model_id=model_id or DEFAULT_MODEL_ID,
        language=language if language in {"auto", "zh", "yue", "en", "ja", "ko"} else "auto",
        diarization=str(diarization).lower() in {"true", "1", "yes", "on"},
        hotwords=hotwords or "",
        use_gpu=str(use_gpu).lower() in {"true", "1", "yes", "on"},
        max_chars=max(0, min(100, int(max_chars))),
        pause_ms=max(0, min(5000, int(pause_ms))),
        itn=str(itn).lower() in {"true", "1", "yes", "on"},
        punctuation=punctuation if punctuation in {"auto", "on", "off"} else "auto",
    )
    if mgr.live_active:
        shutil.rmtree(dest_dir, ignore_errors=True)
        return _err("busy", "正在实时转写，请先停止录音，再转写文件。", 409)
    job = mgr.create(safe_name, dest, options)
    return {"job_id": job.id}


@router.post("/jobs/export-batch")
async def export_batch(payload: BatchExportRequest, request: Request):
    fmt = payload.format.lower()
    if fmt not in EXPORT_FORMATS:
        return _err("bad_format", "不支持这种格式。", 400, detail=payload.format)
    if not payload.job_ids:
        return _err("empty_batch", "没有可导出的已完成任务。", 400)

    mgr = request.app.state.jobs
    _, ext = EXPORT_FORMATS[fmt]
    seen_ids: set[str] = set()
    exportable = []
    missing = 0
    for jid in payload.job_ids:
        if not jid or jid in seen_ids:
            continue
        seen_ids.add(jid)
        job = mgr.get(jid)
        if not job:
            missing += 1
            continue
        if job.status == JobStatus.done and job.segments:
            exportable.append(job)

    if not exportable:
        if missing > 0:
            return _err("not_found", "任务已过期或后台已重启，请重新转写。", 404)
        return _err("empty_batch", "没有可导出的字幕内容。", 400)

    buf = io.BytesIO()
    used_names: set[str] = set()
    with zipfile.ZipFile(buf, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        for job in exportable:
            stem = _safe_zip_stem(job.filename)
            candidate = f"{stem}.{ext}"
            seq = 2
            while candidate.lower() in used_names:
                candidate = f"{stem} ({seq}).{ext}"
                seq += 1
            used_names.add(candidate.lower())
            body = export_segments(job.segments, fmt)
            zf.writestr(candidate, body.encode("utf-8"))

    headers = {
        "Content-Disposition": _content_disposition(f"subtitles-{fmt}", "zip"),
        "X-Exported-Count": str(len(exportable)),
        "X-Missing-Count": str(missing),
    }
    return Response(content=buf.getvalue(), media_type="application/zip", headers=headers)


@router.get("/jobs/{job_id}")
async def get_job(job_id: str, request: Request):
    job = request.app.state.jobs.get(job_id)
    if not job:
        return _err("not_found", "任务不存在，可能后台已经重启。", 404, detail=job_id)
    return job.model_dump(mode="json")


@router.patch("/jobs/{job_id}/segments")
async def update_job_segments(job_id: str, payload: UpdateSegmentsRequest, request: Request):
    try:
        job = request.app.state.jobs.update_segments(
            job_id, payload.edits, payload.speaker_renames
        )
    except PermissionError as exc:
        return _err("not_ready", str(exc), 409)
    except IndexError as exc:
        return _err("bad_index", "字幕序号无效。", 400, detail=str(exc))
    except ValueError as exc:
        return _err("empty_text", str(exc), 400)
    if not job:
        return _err("not_found", "任务不存在，可能后台已经重启。", 404, detail=job_id)
    return job.model_dump(mode="json")


@router.get("/jobs/{job_id}/export")
async def export_job(job_id: str, request: Request, format: str = "srt"):
    job = request.app.state.jobs.get(job_id)
    if not job:
        return _err("not_found", "任务不存在，可能后台已经重启。", 404, detail=job_id)
    fmt = format.lower()
    if fmt not in EXPORT_FORMATS:
        return _err("bad_format", "不支持这种格式。", 400, detail=format)
    body = export_segments(job.segments, fmt)
    mime, ext = EXPORT_FORMATS[fmt]
    stem = Path(job.filename).stem or "subtitle"
    headers = {"Content-Disposition": _content_disposition(stem, ext)}
    return Response(content=body, media_type=mime, headers=headers)


@router.post("/jobs/{job_id}/cancel")
async def cancel_job(job_id: str, request: Request):
    ok = request.app.state.jobs.cancel(job_id)
    if not ok:
        return _err("not_found", "任务不存在，可能已经结束了。", 404, detail=job_id)
    return {"ok": True}


# ---- shutdown ----
@router.post("/shutdown")
async def shutdown(request: Request):
    request.app.state.request_shutdown()
    return {"ok": True}


# ---- WebSocket（注册到 app，不带 /api 前缀，匹配 spec /ws/...）----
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
