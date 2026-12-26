from __future__ import annotations

import errno
import shutil
import tempfile
from pathlib import Path

from fastapi import APIRouter, File, Form, Request, UploadFile

from ..config import MAX_UPLOAD_MB, jobs_dir
from ..models import DEFAULT_MODEL_ID, get_model
from ..schemas import JobOptions, UpdateSegmentsRequest
from .errors import _err

router = APIRouter()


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

    safe_name = Path(file.filename or "input").name or "input"
    limit = MAX_UPLOAD_MB * 1024 * 1024
    folder = None
    submitted = False
    try:
        folder = Path(tempfile.mkdtemp(dir=jobs_dir()))
        dest = folder / ("upload" + Path(safe_name).suffix)
        written = 0
        with dest.open("xb") as output:
            while chunk := await file.read(1024 * 1024):
                written += len(chunk)
                if limit > 0 and written > limit:
                    return _err("file_too_large", f"文件太大（上限 {MAX_UPLOAD_MB} MB），先切成小段再试", 413)
                output.write(chunk)
        if mgr.live_active:
            return _err("busy", "正在实时转写，请先停止录音，再转写文件。", 409)
        if not written:
            return _err("empty_upload", "文件是空的，请重新选择音视频。")
        job = mgr.create(safe_name, dest, options)
        submitted = True
        return {"job_id": job.id}
    except OSError as exc:
        if exc.errno == errno.ENOSPC:
            return _err("no_space", "磁盘空间不足，请清理后重试。", 507, detail=str(exc))
        return _err("upload_failed", "无法保存上传文件，请检查磁盘和目录权限。", 500, detail=str(exc))
    finally:
        # 只有成功入队才把临时目录交给 worker，断开连接和异常也会执行清理。
        if folder is not None and not submitted:
            shutil.rmtree(folder, ignore_errors=True)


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


@router.post("/jobs/{job_id}/cancel")
async def cancel_job(job_id: str, request: Request):
    ok = request.app.state.jobs.cancel(job_id)
    if not ok:
        return _err("not_found", "任务不存在，可能已经结束了。", 404, detail=job_id)
    return {"ok": True}
