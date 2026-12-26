from __future__ import annotations

import io
import re
import zipfile
from pathlib import Path
from urllib.parse import quote

from fastapi import APIRouter, Request
from fastapi.responses import Response

from ..schemas import BatchExportRequest, JobStatus
from ..subtitle import EXPORT_FORMATS, export_segments
from .errors import _err

router = APIRouter()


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
