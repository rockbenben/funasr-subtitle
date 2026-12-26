"""HTTP endpoints for the local application."""
from fastapi import APIRouter, Request

from .. import __version__
from . import exports, jobs, models

router = APIRouter(prefix="/api")
router.include_router(models.router)
router.include_router(jobs.router)
router.include_router(exports.router)


@router.get("/health")
async def health() -> dict:
    return {"status": "ok", "app": "funasr-subtitle", "version": __version__}


@router.post("/shutdown")
async def shutdown(request: Request):
    request.app.state.request_shutdown()
    return {"ok": True}
