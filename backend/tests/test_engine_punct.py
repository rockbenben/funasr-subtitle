"""英文标点来源选择。

Root cause（实测）：英文路径原本剥离 SenseVoice 自带标点、改用 zh-cn ct-punc 重标点，
而 zh 模型会在错误位置插句号（把一句切成几段）。修复：原生标点优先，仅当原生无句末
标点时才退回 ct-punc。纯逻辑，无需加载模型。
"""
from app.engine.funasr_engine import _has_terminal, _latin_punct, _normalize_latin_punct


def test_latin_prefers_native_punct_over_ctpunc():
    # SenseVoice 原生已带正确句末标点：直接采用，绝不调用 ct-punc。
    native = "So the thing is they learn from data. And once you have enough data, you can train."
    bare = "".join(c for c in native if c not in ".,?!;:")
    called = {"ct": False}

    def fake_ctpunc(_s):
        called["ct"] = True
        return "wrong. all. over."

    out = _latin_punct(native, bare, fake_ctpunc)
    assert out == _normalize_latin_punct(native)
    assert called["ct"] is False  # 原生有句末标点 -> 不退回 ct-punc


def test_latin_falls_back_to_ctpunc_when_native_has_no_terminal():
    # 原生完全没有句末标点时，才退回 ct-punc 补。
    native = "hello world how are you today"  # 无终止标点
    out = _latin_punct(native, native, lambda _s: "hello world. how are you today?")
    assert _has_terminal(out)


def test_optional_punctuation_does_not_download_when_uncached(tmp_path, monkeypatch):
    import sys
    from types import SimpleNamespace

    from app.engine import build_engine

    monkeypatch.setenv("FUNASR_SUBTITLE_BACKEND", "onnx")
    engine = build_engine(models_root=str(tmp_path))
    calls = []
    monkeypatch.setitem(sys.modules, "funasr_onnx", SimpleNamespace(
        CT_Transformer=lambda *a, **kw: lambda text: text))
    monkeypatch.setattr(engine.manager, "ensure_dir", lambda model_id: calls.append(model_id) or tmp_path)
    assert engine._punctuate("没有标点") == "没有标点"
    assert not calls


def test_onnx_sensevoice_merges_korean_subwords_only():
    """ONNX SenseVoice 对齐 FunASR 1.4.30 (#4098)：合并无前导 ▁ 的连续韩文子词。"""
    from types import SimpleNamespace

    import numpy as np

    from app.engine.funasr_engine import FunasrEngine

    pieces_map = {
        1: "<|ko|>", 2: "<|NEUTRAL|>", 3: "<|Speech|>", 4: "<|withitn|>",
        5: "▁접", 6: "시", 7: "의", 8: "▁물", 9: "▁", 10: "하", 11: "나",
        12: "▁1", 13: "위", 14: "▁你", 15: "好",
    }
    seq = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15]
    logits = np.full((1, len(seq), 20), -10.0, dtype=np.float32)
    for frame, tok in enumerate(seq):
        logits[0, frame, tok] = 10.0

    eng = FunasrEngine.__new__(FunasrEngine)
    eng._asr = SimpleNamespace(
        extract_feat=lambda wavs: (np.zeros((1, len(seq), 8)), np.array([len(seq)])),
        _get_lid=lambda lang: 0,
        _get_tnid=lambda tn: 0,
        infer=lambda *a: (logits, np.array([len(seq)])),
        tokenizer=SimpleNamespace(sp=SimpleNamespace(id_to_piece=lambda i: pieces_map[i])),
    )
    timed = eng._sensevoice_timed(np.zeros(1600, dtype=np.float32), "ko", 0, 5000)
    assert [p for p, _ in timed] == [" 접시의", " 물", " ", "하나", " 1", "위", " 你", "好"]
    # " 접시의" 的起点取首片 "▁접"（frame 4 -> 4*60-30=210ms），不被 "시"/"의" 覆盖
    assert timed[0][1] == 210


def test_onnx_sensevoice_skips_chinese_ctpunc_for_korean():
    """纯韩文缺少句末标点时不调用中文 ct-punc（FunASR #4081），避免词内乱插标点。"""
    import numpy as np

    from app.engine.funasr_engine import FunasrEngine
    from app.schemas import JobOptions

    eng = FunasrEngine.__new__(FunasrEngine)
    eng._loaded = True
    eng._engine_kind = "sensevoice"
    eng._vad_for = lambda _ms: (lambda _wav: [[[0, 1000]]])
    eng._sensevoice_timed = lambda *a, **kw: [("명확하게", 100), (" 구분하는", 400)]
    called = []
    eng._punctuate = lambda text: called.append(text) or (text + "。")

    segs = eng.transcribe(np.zeros(16000, dtype=np.float32), 16000, JobOptions(language="ko"))
    assert [s.text for s in segs] == ["명확하게 구분하는"]
    assert not called
