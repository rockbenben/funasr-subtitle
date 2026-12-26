import pytest
from fastapi.testclient import TestClient
from starlette.websockets import WebSocketDisconnect

from app.main import create_app


@pytest.fixture
def client(monkeypatch, tmp_path):
    monkeypatch.setenv("FUNASR_SUBTITLE_DATA_DIR", str(tmp_path))
    monkeypatch.delenv("MODELSCOPE_CACHE", raising=False)
    app = create_app()
    app.state.request_shutdown = lambda: pytest.fail("Rejected shutdown reached the handler")
    with TestClient(app, base_url="http://127.0.0.1:8765") as client:
        yield client


@pytest.mark.parametrize("headers", [
    {},
    {"X-FunASR-Subtitle": "1", "Origin": "http://localhost:8765"},
    {"X-FunASR-Subtitle": "1", "Origin": "http://127.0.0.1:5173"},
    {"X-FunASR-Subtitle": "1", "Origin": "null"},
])
def test_block_foreign_writes(client, headers):
    assert client.post("/api/shutdown", headers=headers).status_code == 403
    assert client.patch("/api/jobs/missing/segments", headers=headers).status_code == 403


def test_restrict_host_and_allow_local_clients(client):
    assert client.get("/api/health").is_success
    assert client.get("/api/health", headers={"Host": "localhost.example"}).status_code == 403
    for extra in [{}, {"Host": "localhost:5173", "Origin": "http://localhost:5173"}]:
        headers = {"X-FunASR-Subtitle": "1", **extra}
        assert client.post("/api/jobs/missing/cancel", headers=headers).status_code == 404


@pytest.mark.parametrize("path", ["/ws/live", "/ws/jobs/a", "/ws/models/a"])
@pytest.mark.parametrize("origin", [None, "null", "http://localhost:8765", "http://127.0.0.1:5173"])
def test_ws_requires_same_origin(client, path, origin):
    headers = {"Host": "127.0.0.1:8765"}
    if origin:
        headers["Origin"] = origin
    with pytest.raises(WebSocketDisconnect) as error, client.websocket_connect(path, headers=headers):
        pytest.fail("Unexpected WebSocket acceptance")
    assert error.value.code == 1008


def test_frozen_verifier_can_start_model_download(client, monkeypatch):
    import runpy
    from pathlib import Path

    script = Path(__file__).resolve().parents[2] / "packaging" / "verify-app.py"
    check = runpy.run_path(str(script))["check_inference"]
    model = client.get("/api/models").json()["default_id"]
    monkeypatch.setattr(client.app.state.models, "download_onnx", lambda *a, **kw: None)
    monkeypatch.setattr(client.app.state.models, "download_full", lambda *a, **kw: None)

    class DownloadAccepted(Exception):
        pass

    def send(request, **kwargs):
        response = client.request(request.method, request.full_url, headers=dict(request.header_items()))
        assert response.status_code == 200, response.text
        assert response.json() == {"ok": True}
        raise DownloadAccepted

    monkeypatch.setitem(check.__globals__, "urlopen", send)
    with pytest.raises(DownloadAccepted):
        check(str(client.base_url).rstrip("/"), None, model)
