"""API 冒烟测试：不触发真实模型推理，只验证路由/契约形状。"""
import io
import time
import zipfile
from urllib.parse import quote

import pytest
from fastapi.testclient import TestClient

from app.main import create_app
from app.schemas import Job, JobStatus, Segment, Word

LOCAL_HEADERS = {"host": "localhost", "origin": "http://localhost", "x-funasr-subtitle": "1"}


@pytest.fixture()
def client(monkeypatch, tmp_path):
    # 用临时数据目录隔离，避免污染真实 %LOCALAPPDATA%\funasr-subtitle
    monkeypatch.setenv("FUNASR_SUBTITLE_DATA_DIR", str(tmp_path))
    # 本机若设了全局缓存根，会绕过上面的临时目录；测试里显式清掉
    monkeypatch.delenv("MODELSCOPE_CACHE", raising=False)
    with TestClient(create_app(), headers=LOCAL_HEADERS) as c:
        yield c


def _inject_done_job(client, filename: str) -> None:
    job = Job(
        id="cjk",
        filename=filename,
        status=JobStatus.done,
        segments=[Segment(start_ms=0, end_ms=1000, text="你好")],
    )
    client.app.state.jobs.jobs[job.id] = job


def test_health(client):
    r = client.get("/api/health")
    assert r.status_code == 200
    body = r.json()
    assert body["status"] == "ok" and "version" in body
    assert body["app"] == "funasr-subtitle"


def test_models_contract(client):
    r = client.get("/api/models")
    assert r.status_code == 200
    body = r.json()
    assert "models" in body and "default_id" in body
    assert any(m["id"] == body["default_id"] for m in body["models"])
    for m in body["models"]:
        assert {"id", "name", "task", "size_mb", "downloaded"} <= set(m)


def test_create_job_accepts_pause_ms(client):
    """停顿阈值要能随任务带进来（0=不按停顿断，是默认值）。"""
    files = {"file": ("a.wav", b"RIFFfake", "audio/wav")}
    r = client.post("/api/jobs", files=files, data={"pause_ms": "300", "max_chars": "12"})
    assert r.status_code == 200
    job_id = r.json()["job_id"]
    job = client.get(f"/api/jobs/{job_id}").json()
    assert job["options"]["pause_ms"] == 300
    assert job["options"]["max_chars"] == 12


def test_create_job_clamps_pause_ms(client):
    """非法值要夹到合法范围，不能把接口搞崩。"""
    files = {"file": ("a.wav", b"RIFFfake", "audio/wav")}
    r = client.post("/api/jobs", files=files, data={"pause_ms": "-5"})
    assert r.status_code == 200
    job_id = r.json()["job_id"]
    job = client.get(f"/api/jobs/{job_id}").json()
    assert job["options"]["pause_ms"] == 0


def test_create_job_accepts_itn_flag(client):
    """ITN（数字转阿拉伯数字）开关要能随任务带进来；默认开。"""
    files = {"file": ("a.wav", b"RIFFfake", "audio/wav")}
    r = client.post("/api/jobs", files=files, data={"itn": "false"})
    assert r.status_code == 200
    job_id = r.json()["job_id"]
    job = client.get(f"/api/jobs/{job_id}").json()
    assert job["options"]["itn"] is False

    r = client.post("/api/jobs", files=files, data={})
    job = client.get(f"/api/jobs/{r.json()['job_id']}").json()
    assert job["options"]["itn"] is True


def test_models_full_backend_contract(client, monkeypatch):
    """完整版：模型面板必须按 pt 模型（ASR+VAD+punc）判断，不能拿 onnx 的体积/状态充数。"""
    import app.engine as engine

    monkeypatch.setattr(engine, "backend", lambda: "full")
    body = client.get("/api/models").json()
    default = next(m for m in body["models"] if m["id"] == body["default_id"])
    assert default["size_mb"] > 500  # SenseVoice pt ≈ 0.9GB，而不是 onnx 的 235MB
    assert default["downloaded"] is False
    para = next(m for m in body["models"] if m["id"].endswith("vocab8404-onnx")
                and "contextual" not in m["id"])
    assert para["diarization"] is True


def test_onnx_panel_requires_vad_after_asr_download(client, monkeypatch):
    from app.models.registry import SENSEVOICE, VAD_MODEL

    monkeypatch.setenv("FUNASR_SUBTITLE_BACKEND", "onnx")
    mgr = client.app.state.models
    asr = mgr.root / SENSEVOICE.repo
    asr.mkdir(parents=True)
    (asr / "model_quant.onnx").write_bytes(b"x")
    for name, _ in SENSEVOICE.aux_files:
        (asr / name).write_bytes(b"x")
    default = next(m for m in client.get("/api/models").json()["models"] if m["id"] == SENSEVOICE.id)
    assert not default["downloaded"]
    assert default["size_mb"] == SENSEVOICE.size_mb + VAD_MODEL.size_mb
    vad = mgr.root / VAD_MODEL.repo
    vad.mkdir(parents=True)
    (vad / "model_quant.onnx").write_bytes(b"x")
    default = next(m for m in client.get("/api/models").json()["models"] if m["id"] == SENSEVOICE.id)
    assert default["downloaded"]


def test_job_not_found_error_shape(client):
    r = client.get("/api/jobs/nope")
    assert r.status_code == 404
    assert r.json()["error"]["code"] == "not_found"


def test_unknown_model_download(client):
    r = client.post("/api/models/does%2Fnotexist/download")
    assert r.status_code == 404
    assert r.json()["error"]["code"] == "unknown_model"


def test_full_backend_download_dispatches_to_pt_models(client, monkeypatch):
    """完整版的下载按钮必须走 download_full，不能还去下 onnx 仓库。"""
    import app.engine as engine

    monkeypatch.setattr(engine, "backend", lambda: "full")
    mgr = client.app.state.models
    called: list[str] = []
    monkeypatch.setattr(mgr, "download_full", lambda model_id, progress=None: called.append(model_id))

    default_id = client.get("/api/models").json()["default_id"]
    r = client.post(f"/api/models/{quote(default_id, safe='')}/download")
    assert r.status_code == 200
    for _ in range(100):
        if called:
            break
        time.sleep(0.02)
    assert called == [default_id]


def test_export_bad_format(client):
    # 任务不存在时优先 404；此处只验证格式校验路径存在
    r = client.get("/api/jobs/whatever/export", params={"format": "xml"})
    assert r.status_code == 404  # 任务不存在


def test_export_non_ascii_filename_uses_rfc5987(client):
    """中文源文件名必须能导出；HTTP 头只能放 ASCII，文件名走 RFC 5987。"""
    _inject_done_job(client, "会议录音 2026-10-26.wav")
    r = client.get("/api/jobs/cjk/export", params={"format": "srt"})
    assert r.status_code == 200
    disposition = r.headers["content-disposition"]
    assert "filename*=UTF-8''" in disposition
    assert "%E4%BC%9A%E8%AE%AE%E5%BD%95%E9%9F%B3" in disposition
    assert "你好" in r.text


def test_export_batch_zip_with_dedup_and_cjk_filenames(client):
    """批量导出返回 ZIP：保留中文文件名、去重同名条目、跳过空字幕和重复 job_id。"""
    mgr = client.app.state.jobs
    mgr.jobs["j1"] = Job(
        id="j1",
        filename="第一讲.mp4",
        status=JobStatus.done,
        segments=[Segment(start_ms=0, end_ms=1200, text="欢迎来到第一讲")],
    )
    mgr.jobs["j2"] = Job(
        id="j2",
        filename="第一讲.mkv",
        status=JobStatus.done,
        segments=[Segment(start_ms=0, end_ms=1500, text="这是同名视频")],
    )
    mgr.jobs["j3"] = Job(
        id="j3",
        filename="silent.mp4",
        status=JobStatus.done,
        segments=[],
    )
    r = client.post(
        "/api/jobs/export-batch",
        json={"job_ids": ["j1", "j2", "j1", "j3", "missing_id"], "format": "srt"},
    )
    assert r.status_code == 200
    assert r.headers["content-type"] == "application/zip"
    assert r.headers["x-exported-count"] == "2"
    assert r.headers["x-missing-count"] == "1"
    with zipfile.ZipFile(io.BytesIO(r.content)) as zf:
        names = zf.namelist()
        assert names == ["第一讲.srt", "第一讲 (2).srt"]
        assert "欢迎来到第一讲" in zf.read("第一讲.srt").decode("utf-8")
        assert "这是同名视频" in zf.read("第一讲 (2).srt").decode("utf-8")


def test_export_batch_supports_all_formats(client):
    """批量导出应覆盖 srt / vtt / txt / json 四种格式。"""
    _inject_done_job(client, "clip.mp4")
    for fmt, marker in [("srt", "-->"), ("vtt", "WEBVTT"), ("txt", "你好"), ("json", '"text": "你好"')]:
        r = client.post("/api/jobs/export-batch", json={"job_ids": ["cjk"], "format": fmt})
        assert r.status_code == 200
        with zipfile.ZipFile(io.BytesIO(r.content)) as zf:
            assert zf.namelist() == [f"clip.{fmt}"]
            assert marker in zf.read(f"clip.{fmt}").decode("utf-8")


def test_export_batch_validation_errors(client):
    r = client.post("/api/jobs/export-batch", json={"job_ids": ["cjk"], "format": "xml"})
    assert r.status_code == 400
    assert r.json()["error"]["code"] == "bad_format"

    r = client.post("/api/jobs/export-batch", json={"job_ids": [], "format": "srt"})
    assert r.status_code == 400
    assert r.json()["error"]["code"] == "empty_batch"

    r = client.post("/api/jobs/export-batch", json={"job_ids": ["missing"], "format": "srt"})
    assert r.status_code == 404
    assert r.json()["error"]["code"] == "not_found"


def test_export_batch_skips_inflight_and_sanitizes_zip_names(client):
    """未完成任务应被跳过，且 ZIP 条目名必须剥离路径、非法字符与 Windows 保留设备名。"""
    mgr = client.app.state.jobs
    mgr.jobs["running"] = Job(
        id="running",
        filename="still_running.mp4",
        status=JobStatus.asr,
        segments=[Segment(start_ms=0, end_ms=1000, text="不应导出")],
    )
    mgr.jobs["weird"] = Job(
        id="weird",
        filename=r"..\dir\bad:name?.mp4",
        status=JobStatus.done,
        segments=[Segment(start_ms=0, end_ms=1000, text="安全条目")],
    )
    mgr.jobs["reserved"] = Job(
        id="reserved",
        filename="CON.mp4",
        status=JobStatus.done,
        segments=[Segment(start_ms=0, end_ms=1000, text="保留名条目")],
    )
    r = client.post(
        "/api/jobs/export-batch",
        json={"job_ids": ["running", "weird", "reserved"], "format": "srt"},
    )
    assert r.status_code == 200
    assert r.headers["x-exported-count"] == "2"
    with zipfile.ZipFile(io.BytesIO(r.content)) as zf:
        assert zf.namelist() == ["bad_name_.srt", "_CON.srt"]
        assert "安全条目" in zf.read("bad_name_.srt").decode("utf-8")
        assert "保留名条目" in zf.read("_CON.srt").decode("utf-8")


@pytest.mark.parametrize("variant", ["onnx", "full"])
def test_model_download_retry_resets_stale_error_for_ws(client, monkeypatch, variant):
    """下载失败后重试时，先 POST 再连 WS 不得收到上一次失败的残留 error。"""
    import threading

    mgr = client.app.state.models
    default_id = client.get("/api/models").json()["default_id"]
    client.app.state.jobs.model_status[default_id] = {
        "type": "error",
        "code": "download_failed",
        "message": "旧错误",
    }
    release = threading.Event()

    def _fake_download(model_id, progress=None):
        release.wait(timeout=2.0)

    monkeypatch.setenv("FUNASR_SUBTITLE_BACKEND", variant)
    monkeypatch.setattr(mgr, f"download_{variant}", _fake_download)

    r = client.post(f"/api/models/{quote(default_id, safe='')}/download")
    assert r.status_code == 200
    assert client.app.state.jobs.model_status[default_id] == {"type": "downloading"}

    with client.websocket_connect(f"/ws/models/{quote(default_id, safe='')}") as ws:
        release.set()
        ev = ws.receive_json()
        assert ev == {"type": "done"}


def test_patch_segments_edits_text_clears_words_and_updates_exports(client):
    """编辑字幕后，查询、单文件导出和批量导出都应使用新内容，且改过文本的句清掉过期 words。"""
    mgr = client.app.state.jobs
    mgr.jobs["ed1"] = Job(
        id="ed1",
        filename="demo.mp4",
        status=JobStatus.done,
        segments=[
            Segment(
                start_ms=0, end_ms=1000, text="旧文本", speaker="spk0",
                words=[Word(text="旧", start_ms=0, end_ms=500)],
            ),
            Segment(
                start_ms=1000, end_ms=2000, text="未改动", speaker="spk1",
                words=[Word(text="未", start_ms=1000, end_ms=1500)],
            ),
        ],
    )

    r = client.patch(
        "/api/jobs/ed1/segments",
        json={"edits": [{"index": 0, "text": "  新文本  "}]},
    )
    assert r.status_code == 200
    body = r.json()
    assert body["segments"][0]["text"] == "新文本"
    assert body["segments"][0]["words"] is None
    assert body["segments"][1]["text"] == "未改动"
    assert body["segments"][1]["words"] == [{"text": "未", "start_ms": 1000, "end_ms": 1500}]

    # GET 刷新恢复与单/批量导出均一致
    assert client.get("/api/jobs/ed1").json()["segments"][0]["text"] == "新文本"
    srt = client.get("/api/jobs/ed1/export", params={"format": "srt"})
    assert srt.status_code == 200 and "新文本" in srt.text and "旧文本" not in srt.text

    batch = client.post("/api/jobs/export-batch", json={"job_ids": ["ed1"], "format": "txt"})
    assert batch.status_code == 200
    with zipfile.ZipFile(io.BytesIO(batch.content)) as zf:
        txt = zf.read("demo.txt").decode("utf-8")
        assert "新文本" in txt and "旧文本" not in txt


def test_patch_segments_renames_speakers_globally_and_preserves_words(client):
    """说话人批量改名应全局替换（含互换），并保留未改动文本的逐字时间戳。"""
    mgr = client.app.state.jobs
    mgr.jobs["spk"] = Job(
        id="spk",
        filename="interview.wav",
        status=JobStatus.done,
        segments=[
            Segment(
                start_ms=0, end_ms=1000, text="大家好", speaker="spk0",
                words=[Word(text="大", start_ms=0, end_ms=300)],
            ),
            Segment(start_ms=1000, end_ms=2000, text="欢迎收听", speaker="spk1"),
            Segment(start_ms=2000, end_ms=3000, text="今天聊什么", speaker="spk0"),
        ],
    )

    r = client.patch(
        "/api/jobs/spk/segments",
        json={"speaker_renames": {"spk0": "主持人", "spk1": "嘉宾"}},
    )
    assert r.status_code == 200
    segs = r.json()["segments"]
    assert [s["speaker"] for s in segs] == ["主持人", "嘉宾", "主持人"]
    assert segs[0]["words"] == [{"text": "大", "start_ms": 0, "end_ms": 300}]

    srt = client.get("/api/jobs/spk/export", params={"format": "srt"})
    assert "[主持人] 大家好" in srt.text
    assert "[嘉宾] 欢迎收听" in srt.text


def test_patch_segments_validation_and_atomicity(client):
    mgr = client.app.state.jobs
    mgr.jobs["running"] = Job(
        id="running", filename="a.wav", status=JobStatus.asr,
        segments=[Segment(start_ms=0, end_ms=500, text="原句")],
    )
    mgr.jobs["done1"] = Job(
        id="done1", filename="b.wav", status=JobStatus.done,
        segments=[Segment(start_ms=0, end_ms=500, text="原句")],
    )

    assert client.patch("/api/jobs/missing/segments", json={"edits": []}).status_code == 404

    r = client.patch("/api/jobs/running/segments", json={"edits": [{"index": 0, "text": "改"}]})
    assert r.status_code == 409 and r.json()["error"]["code"] == "not_ready"

    # 第一条合法、第二条越界 -> 原子拒绝，第一条也不能被改写
    r = client.patch(
        "/api/jobs/done1/segments",
        json={"edits": [{"index": 0, "text": "改"}, {"index": 9, "text": "越界"}]},
    )
    assert r.status_code == 400 and r.json()["error"]["code"] == "bad_index"
    assert mgr.jobs["done1"].segments[0].text == "原句"

    r = client.patch("/api/jobs/done1/segments", json={"edits": [{"index": 0, "text": "   "}]})
    assert r.status_code == 400 and r.json()["error"]["code"] == "empty_text"
    assert mgr.jobs["done1"].segments[0].text == "原句"


def test_upload_cleanup_on_failure(client, monkeypatch):
    import errno

    from app.config import jobs_dir

    root = jobs_dir()
    files = {"file": ("sample.wav", b"data")}
    empty = client.post("/api/jobs", files={"file": ("empty.wav", b"")})
    assert empty.json()["error"]["code"] == "empty_upload"

    def fail(*args):
        raise OSError(errno.ENOSPC, "disk full")

    monkeypatch.setattr(client.app.state.jobs, "create", fail)
    response = client.post("/api/jobs", files=files)
    assert response.status_code == 507
    assert response.json()["error"]["code"] == "no_space"
    assert "disk full" in response.json()["error"]["detail"]
    monkeypatch.setattr("app.api.jobs.MAX_UPLOAD_MB", 1)
    large = {"file": ("large.wav", b"x" * (1024 * 1024 + 1))}
    assert client.post("/api/jobs", files=large).status_code == 413
    assert not list(root.iterdir())
