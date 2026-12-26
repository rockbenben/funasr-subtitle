from fastapi.responses import JSONResponse


def _err(code: str, message: str, status: int = 400, detail: str | None = None) -> JSONResponse:
    body = {"code": code, "message": message}
    if detail:
        body["detail"] = detail
    return JSONResponse(status_code=status, content={"error": body})
