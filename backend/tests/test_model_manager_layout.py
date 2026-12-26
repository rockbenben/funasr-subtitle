"""模型缓存布局与下载落点的护栏（修复 issue #4）。

背景：modelscope ≥1.38 默认把仓库放到 {cache}/models/<owner>--<name>/snapshots/<rev>，
而应用按 {cache}/<owner>/<name> 找模型。v0.2.2 因此出现「下完 230MB 后补 bpe 时
FileNotFoundError，重试必现，但磁盘上文件都在」。

这里把三件事钉住：
1. 两种布局都能被识别（老用户不必重下 230MB）；
2. onnx 下载显式传 local_dir，文件落回平铺目录；
3. 完整后端的 pt 模型下载同样落平铺目录（funasr 会当 legacy cache 复用）。
"""
from __future__ import annotations

from itertools import pairwise
from pathlib import Path

import pytest

from app.config import model_cache_dir
from app.models import manager as manager_mod
from app.models.manager import ModelManager
from app.models.registry import (
    FULL_PUNC_REPO,
    FULL_VAD_REPO,
    FULL_VAD_SIZE_MB,
    PARAFORMER_ZH,
    PARAFORMER_ZH_HOTWORD,
    PUNC_MODEL,
    SENSEVOICE,
    STREAMING_PARAFORMER,
    VAD_MODEL,
)

BPE = "chn_jpn_yue_eng_ko_spectok.bpe.model"


def _touch(path: Path, data: bytes = b"x") -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(data)


def _snapshot_dir(root: Path, repo: str) -> Path:
    return root / "models" / repo.replace("/", "--") / "snapshots" / "master"


def _fake_snapshot(calls: list[dict], oni: bool = True):
    """模拟 snapshot_download：把文件写进 local_dir，并记录调用参数。"""

    def fake(repo, root, local_dir, *, ignore=None, allow=None):
        calls.append({"repo": repo, "local_dir": Path(local_dir), "ignore": ignore, "allow": allow})
        if allow:
            for name in allow:
                _touch(Path(local_dir) / name)
        elif oni:
            _touch(Path(local_dir) / "model_quant.onnx")
        else:
            _touch(Path(local_dir) / "model.pt")
            _touch(Path(local_dir) / "config.yaml")
        return Path(local_dir)

    return fake


def test_model_cache_dir_honors_modelscope_cache(tmp_path, monkeypatch):
    """用户设了 MODELSCOPE_CACHE 时，应用下载和 funasr 必须跟着它走，不能各存一份。"""
    monkeypatch.setenv("MODELSCOPE_CACHE", str(tmp_path / "ms-cache"))
    assert model_cache_dir() == tmp_path / "ms-cache"

    monkeypatch.delenv("MODELSCOPE_CACHE")
    monkeypatch.setenv("FUNASR_SUBTITLE_DATA_DIR", str(tmp_path / "data"))
    assert model_cache_dir() == tmp_path / "data" / "models"


def test_engine_and_manager_share_cache_root(tmp_path, monkeypatch):
    """下载面板和引擎必须看同一个缓存根，否则「下完还是未下载 / 引擎又下一遍」。"""
    monkeypatch.setenv("MODELSCOPE_CACHE", str(tmp_path / "cache"))
    from app.engine import build_engine

    assert ModelManager().root == tmp_path / "cache"
    assert build_engine().opts.models_root == str(tmp_path / "cache")


def test_flat_cache_is_detected(tmp_path):
    mgr = ModelManager(root=tmp_path)
    flat = tmp_path / SENSEVOICE.repo
    _touch(flat / "model_quant.onnx")
    _touch(flat / BPE)
    assert mgr.local_dir(SENSEVOICE.id) == flat
    assert mgr.is_downloaded(SENSEVOICE.id) is True


def test_new_layout_snapshot_is_detected(tmp_path):
    snap = _snapshot_dir(tmp_path, SENSEVOICE.repo)
    _touch(snap / "model_quant.onnx")
    _touch(snap / BPE)
    mgr = ModelManager(root=tmp_path)
    assert mgr.local_dir(SENSEVOICE.id) == snap
    assert mgr.is_downloaded(SENSEVOICE.id) is True


def test_partial_onnx_download_is_not_ready(tmp_path):
    """半截仓库（只有 model_eb.onnx / .incomplete）不能算已下载，否则引擎加载会缺主模型。"""
    mgr = ModelManager(root=tmp_path)
    flat = tmp_path / SENSEVOICE.repo
    _touch(flat / "model_eb.onnx")
    _touch(flat / BPE)
    _touch(flat / "model_quant.onnx.incomplete")
    assert mgr.is_downloaded(SENSEVOICE.id) is False

    _touch(flat / "model_quant.onnx")
    assert mgr.is_downloaded(SENSEVOICE.id) is True


def test_old_modelscope_cache_layout_is_detected(tmp_path):
    """旧 SDK 的 {cache}/models/{owner}/{name} 布局也要认，别让老缓存被判定成未下载。"""
    old = tmp_path / "models" / "iic" / "SenseVoiceSmall-onnx"
    _touch(old / "model_quant.onnx")
    _touch(old / BPE)
    mgr = ModelManager(root=tmp_path)
    assert mgr.local_dir(SENSEVOICE.id) == old
    assert mgr.is_downloaded(SENSEVOICE.id) is True


def test_download_fixes_flat_local_dir(tmp_path, monkeypatch):
    calls: list[dict] = []
    monkeypatch.setattr(manager_mod, "_snapshot", _fake_snapshot(calls))
    mgr = ModelManager(root=tmp_path)

    out = mgr.download(SENSEVOICE.id)

    flat = tmp_path / SENSEVOICE.repo
    assert out == flat
    assert mgr.is_downloaded(SENSEVOICE.id) is True
    # 主仓库必须显式钉 local_dir（否则 modelscope 又落到新布局）
    assert calls[0]["repo"] == SENSEVOICE.repo
    assert calls[0]["local_dir"] == flat
    assert calls[0]["ignore"] == manager_mod._IGNORE_PATTERNS
    # aux 也直接落进模型目录
    assert calls[1]["repo"] == "iic/SenseVoiceSmall"
    assert calls[1]["local_dir"] == flat
    assert calls[1]["allow"] == [BPE]
    assert (flat / BPE).exists()


def test_new_layout_cache_is_healed_without_redownload(tmp_path, monkeypatch):
    """v0.2.2 已下完 230MB、只缺 bpe 的现场：原地补文件，不换目录重下。"""
    snap = _snapshot_dir(tmp_path, SENSEVOICE.repo)
    _touch(snap / "model_quant.onnx")
    calls: list[dict] = []
    monkeypatch.setattr(manager_mod, "_snapshot", _fake_snapshot(calls))
    mgr = ModelManager(root=tmp_path)

    out = mgr.download(SENSEVOICE.id)

    assert out == snap
    assert calls[0]["local_dir"] == snap
    assert (snap / BPE).exists()
    assert mgr.local_dir(SENSEVOICE.id) == snap
    assert mgr.is_downloaded(SENSEVOICE.id) is True


def test_new_layout_contextual_adds_local_copies(tmp_path, monkeypatch):
    """热词版在新布局里也要原地补出 model_eb_quant.onnx（重下 871MB 是不可接受的）。"""
    spec = PARAFORMER_ZH_HOTWORD
    snap = _snapshot_dir(tmp_path, spec.repo)
    _touch(snap / "model_quant.onnx")
    _touch(snap / "model_eb.onnx")
    calls: list[dict] = []
    monkeypatch.setattr(manager_mod, "_snapshot", _fake_snapshot(calls))
    mgr = ModelManager(root=tmp_path)

    assert mgr.is_downloaded(spec.id) is False
    out = mgr.download(spec.id)

    assert out == snap
    assert calls[0]["local_dir"] == snap
    assert (snap / "model_eb_quant.onnx").exists()
    assert mgr.is_downloaded(spec.id) is True


def test_full_downloaded_recognizes_new_layout(tmp_path):
    """v0.2.2 完整版懒下载留下的新布局缓存，升级后不能再让用户重下 900MB。"""
    for repo in (SENSEVOICE.full_repo, FULL_VAD_REPO):
        snap = _snapshot_dir(tmp_path, repo)
        _touch(snap / "model.pt")
        _touch(snap / "config.yaml")
    mgr = ModelManager(root=tmp_path)
    assert mgr.full_downloaded(SENSEVOICE.id) is True


def test_full_download_lands_in_flat_dirs(tmp_path, monkeypatch):
    calls: list[dict] = []
    monkeypatch.setattr(manager_mod, "_snapshot", _fake_snapshot(calls, oni=False))
    mgr = ModelManager(root=tmp_path)

    assert mgr.full_downloaded(SENSEVOICE.id) is False
    mgr.download_full(SENSEVOICE.id)

    # SenseVoice 自带标点 -> 只下 ASR + VAD
    assert [c["repo"] for c in calls] == [SENSEVOICE.full_repo, FULL_VAD_REPO]
    assert calls[0]["local_dir"] == tmp_path / SENSEVOICE.full_repo
    assert calls[1]["local_dir"] == tmp_path / FULL_VAD_REPO
    assert mgr.full_downloaded(SENSEVOICE.id) is True
    assert mgr.full_total_mb(SENSEVOICE.id) == pytest.approx(
        SENSEVOICE.full_size_mb + FULL_VAD_SIZE_MB)


def test_full_download_paraformer_includes_punc(tmp_path, monkeypatch):
    calls: list[dict] = []
    monkeypatch.setattr(manager_mod, "_snapshot", _fake_snapshot(calls, oni=False))
    mgr = ModelManager(root=tmp_path)

    mgr.download_full(PARAFORMER_ZH.id)

    assert [c["repo"] for c in calls] == [PARAFORMER_ZH.full_repo, FULL_VAD_REPO, FULL_PUNC_REPO]
    assert mgr.full_downloaded(PARAFORMER_ZH.id) is True


def test_full_download_reuses_cached_repo(tmp_path, monkeypatch):
    """ASR 已在（新布局），只补 VAD；不能再把 953MB 重下一遍。"""
    snap = _snapshot_dir(tmp_path, PARAFORMER_ZH.full_repo)
    _touch(snap / "model.pt")
    _touch(snap / "config.yaml")
    calls: list[dict] = []
    monkeypatch.setattr(manager_mod, "_snapshot", _fake_snapshot(calls, oni=False))
    mgr = ModelManager(root=tmp_path)

    mgr.download_full(PARAFORMER_ZH.id)

    assert [c["repo"] for c in calls] == [FULL_VAD_REPO, FULL_PUNC_REPO]
    assert mgr.full_downloaded(PARAFORMER_ZH.id) is True


@pytest.mark.parametrize("spec", [SENSEVOICE, PARAFORMER_ZH])
def test_onnx_bundle_completes_existing_asr_for_offline_use(tmp_path, monkeypatch, spec):
    calls = []
    monkeypatch.setattr(manager_mod, "_snapshot", _fake_snapshot(calls))
    mgr = ModelManager(root=tmp_path)
    mgr.download(spec.id)
    calls.clear()
    assert not mgr.onnx_downloaded(spec.id)
    progress = []
    mgr.download_onnx(spec.id, lambda *args: progress.append(args))
    expected = [VAD_MODEL.repo] + ([] if spec.builtin_punc else [PUNC_MODEL.repo])
    assert [c["repo"] for c in calls] == expected
    assert mgr.onnx_downloaded(spec.id)
    assert progress[-1][0] == 100
    assert progress[-1][2] == mgr.onnx_total_mb(spec.id)
    assert all(a[0] <= b[0] for a, b in pairwise(progress))
    monkeypatch.setattr(manager_mod, "_snapshot", lambda *a, **kw: pytest.fail("unexpected network"))
    mgr.download_onnx(spec.id)
    for part in mgr.onnx_parts(spec.id):
        assert mgr.ensure_dir(part.id).is_dir()


def test_streaming_bundle_needs_no_offline_helpers(tmp_path):
    mgr = ModelManager(root=tmp_path)
    assert mgr.onnx_parts(STREAMING_PARAFORMER.id) == [STREAMING_PARAFORMER]


def test_full_engine_uses_local_dirs_and_local_only_when_cached(tmp_path, monkeypatch):
    """FunASR 1.4.30 (#4097)：全部模型已缓存时传本地目录并开启 FUNASR_MODELSCOPE_LOCAL_ONLY=1。"""
    import os
    import sys
    from types import SimpleNamespace

    from app.engine.base import EngineOptions
    from app.engine.funasr_full_engine import FunasrFullEngine
    from app.engine.live import LiveEngine
    from app.models.registry import FULL_SPK_REPO

    monkeypatch.delenv("FUNASR_MODELSCOPE_LOCAL_ONLY", raising=False)
    monkeypatch.setenv("FUNASR_SUBTITLE_FORCE_CPU", "1")
    monkeypatch.setenv("FUNASR_SUBTITLE_BACKEND", "full")
    monkeypatch.setenv("MODELSCOPE_CACHE", str(tmp_path))

    # 1) 预置 SenseVoice（平铺）+ VAD（新快照布局）-> 全部就位，必须开 LOCAL_ONLY 并传本地目录
    sv_flat = tmp_path / SENSEVOICE.full_repo
    _touch(sv_flat / "model.pt")
    _touch(sv_flat / "config.yaml")
    vad_snap = _snapshot_dir(tmp_path, FULL_VAD_REPO)
    _touch(vad_snap / "model.pt")
    _touch(vad_snap / "config.yaml")

    captured = []

    def fake_auto(**kw):
        captured.append((kw, os.environ.get("FUNASR_MODELSCOPE_LOCAL_ONLY")))
        return object()

    monkeypatch.setitem(sys.modules, "funasr", SimpleNamespace(AutoModel=fake_auto))
    eng = FunasrFullEngine(EngineOptions(SENSEVOICE.id, str(tmp_path)))
    eng.load()
    assert captured[-1][0]["model"] == str(sv_flat)
    assert captured[-1][0]["vad_model"] == str(vad_snap)
    assert captured[-1][1] == "1"
    assert "FUNASR_MODELSCOPE_LOCAL_ONLY" not in os.environ  # 退出后恢复环境

    # 2) 开启说话人分离但 cam++ 尚未缓存 -> 不强制 LOCAL_ONLY，让上游按需下载 cam++
    pf_flat = tmp_path / PARAFORMER_ZH.full_repo
    _touch(pf_flat / "model.pt")
    _touch(pf_flat / "config.yaml")
    punc_flat = tmp_path / FULL_PUNC_REPO
    _touch(punc_flat / "model.pt")
    _touch(punc_flat / "config.yaml")

    eng_diar = FunasrFullEngine(EngineOptions(PARAFORMER_ZH.id, str(tmp_path), diarization=True))
    eng_diar.load()
    assert captured[-1][0]["model"] == str(pf_flat)
    assert captured[-1][0]["punc_model"] == str(punc_flat)
    assert captured[-1][0]["spk_model"] == "cam++"
    assert captured[-1][1] is None

    # 3) cam++ 缓存齐后 -> 传 cam++ 本地目录并重新启用 LOCAL_ONLY
    spk_dir = tmp_path / FULL_SPK_REPO
    _touch(spk_dir / "campplus_cn_common.bin")
    _touch(spk_dir / "config.yaml")
    eng_diar2 = FunasrFullEngine(EngineOptions(PARAFORMER_ZH.id, str(tmp_path), diarization=True))
    eng_diar2.load()
    assert captured[-1][0]["spk_model"] == str(spk_dir)
    assert captured[-1][1] == "1"

    # 4) 实时流式模型同理：已缓存时直传本地目录并开启 LOCAL_ONLY
    live_dir = tmp_path / STREAMING_PARAFORMER.full_repo
    _touch(live_dir / "model.pt")
    _touch(live_dir / "config.yaml")
    live = LiveEngine()
    live.load()
    assert captured[-1][0]["model"] == str(live_dir)
    assert captured[-1][1] == "1"


def test_snapshot_forces_single_worker_on_windows_with_typeerror_fallback(tmp_path, monkeypatch):
    """Windows 下必须传 max_workers=1 防 .msc 索引写损；旧 SDK 不认参数时逐级回退。"""
    import sys
    from types import ModuleType

    calls: list[dict] = []

    def install_fake(fn):
        ms = ModuleType("modelscope")
        hub = ModuleType("modelscope.hub")
        snap = ModuleType("modelscope.hub.snapshot_download")
        snap.snapshot_download = fn
        monkeypatch.setitem(sys.modules, "modelscope", ms)
        monkeypatch.setitem(sys.modules, "modelscope.hub", hub)
        monkeypatch.setitem(sys.modules, "modelscope.hub.snapshot_download", snap)

    # 1) 现代 SDK：Windows 传 max_workers=1，非 Windows 传 8
    def modern(repo, **kw):
        calls.append({"repo": repo, **kw})
        return str(kw["local_dir"])

    install_fake(modern)
    monkeypatch.setattr(sys, "platform", "win32")
    manager_mod._snapshot("iic/demo", tmp_path, tmp_path / "iic/demo", ignore=["*.pt"])
    assert calls[-1]["max_workers"] == 1
    assert calls[-1]["local_dir"] == str(tmp_path / "iic/demo")

    monkeypatch.setattr(sys, "platform", "linux")
    manager_mod._snapshot("iic/demo", tmp_path, tmp_path / "iic/demo")
    assert calls[-1]["max_workers"] == 8

    # 2) 中间版本 SDK 不接受 max_workers，但仍接受 local_dir + ignore_file_pattern
    def no_workers(repo, cache_dir=None, local_dir=None, ignore_file_pattern=None):
        calls.append({"mode": "no_workers", "local_dir": local_dir, "ignore": ignore_file_pattern})
        return str(local_dir)

    install_fake(no_workers)
    manager_mod._snapshot("iic/demo", tmp_path, tmp_path / "iic/demo", ignore=["*.pt"])
    assert calls[-1] == {"mode": "no_workers", "local_dir": str(tmp_path / "iic/demo"), "ignore": ["*.pt"]}

    # 3) 最老 SDK 只认 cache_dir + ignore_patterns
    def legacy(repo, cache_dir=None, ignore_patterns=None):
        calls.append({"mode": "legacy", "cache_dir": cache_dir, "ignore_patterns": ignore_patterns})
        return str(cache_dir)

    install_fake(legacy)
    manager_mod._snapshot("iic/demo", tmp_path, tmp_path / "iic/demo", ignore=["*.pt"])
    assert calls[-1] == {"mode": "legacy", "cache_dir": str(tmp_path), "ignore_patterns": ["*.pt"]}


def test_corrupt_flat_cache_falls_back_to_complete_snapshot(tmp_path):
    mgr = ModelManager(root=tmp_path)
    flat = tmp_path / SENSEVOICE.repo
    snap = _snapshot_dir(tmp_path, SENSEVOICE.repo)
    for d in (flat, snap):
        _touch(d / "model_quant.onnx")
        _touch(d / BPE)
    _touch(flat / BPE, b"")
    assert mgr.ensure_dir(SENSEVOICE.id) == snap
    _touch(snap / "model_quant.onnx", b"")
    assert not mgr.is_downloaded(SENSEVOICE.id)


def test_incomplete_download_retry_and_cache_hit(tmp_path, monkeypatch):
    mgr = ModelManager(root=tmp_path)
    calls = []
    target = tmp_path / VAD_MODEL.repo

    def broken(*args, **kwargs):
        _touch(target / "model_quant.onnx", b"")
        return target

    monkeypatch.setattr(manager_mod, "_snapshot", broken)
    with pytest.raises(RuntimeError, match="incomplete"):
        mgr.download(VAD_MODEL.id)
    monkeypatch.setattr(manager_mod, "_snapshot", _fake_snapshot(calls))
    assert mgr.ensure_dir(VAD_MODEL.id) == target
    assert mgr.ensure_dir(VAD_MODEL.id) == target
    assert len(calls) == 1


def test_full_repair_only_damaged_component(tmp_path, monkeypatch):
    mgr = ModelManager(root=tmp_path)
    calls = []
    monkeypatch.setattr(manager_mod, "_snapshot", _fake_snapshot(calls, oni=False))
    mgr.download_full(SENSEVOICE.id)
    calls.clear()
    _touch(tmp_path / FULL_VAD_REPO / "model.pt", b"")
    assert not mgr.full_downloaded(SENSEVOICE.id)
    mgr.download_full(SENSEVOICE.id)
    assert [c["repo"] for c in calls] == [FULL_VAD_REPO]
    assert mgr.full_downloaded(SENSEVOICE.id)
