"""完整版（torch 后端）**切段逻辑**的单测——不需要 torch。

完整版的推理要 torch，但「上游 sentence_info → 我们的字幕条」这段是纯逻辑，
用 `FunasrFullEngine.__new__` 绕开 `__init__`（写法见 test_full_tail_recovery.py），
所以 CI（只装 `[dev]`）也能跑。真正跑推理的版本见 test_full_engine_integration.py。

覆盖三件事：
1. **每行最多几个字在完整版上真正生效**——以前直接用上游的句子，行宽是摆设；
2. **时间来自上游**（逐字时间戳优先，其次句级时间戳），不被重新按比例摊到整段音频上；
3. 逐字时间戳能落到拆出来的每一行上（对不上就整个不给，不给错的）。
"""
from app.engine.funasr_full_engine import FunasrFullEngine
from app.schemas import JobOptions
from app.subtitle.segmentation import _visible_len


def _segs(res, max_chars=30, total_ms=10000):
    eng = FunasrFullEngine.__new__(FunasrFullEngine)   # 只用纯方法，不触发 __init__
    return eng._to_segments(res, JobOptions(max_chars=max_chars), total_ms)


LONG = "今天天气非常好我们一起去公园散步好不好这是一个本地语音转写的测试"


def test_line_width_limit_applies_to_upstream_sentences():
    """上游给的是整句（可能很长），我们按「每行最多几个字」再拆。"""
    res = [{
        "text": LONG + "。",
        "sentence_info": [{"text": LONG + "。", "start": 0, "end": 8000}],
    }]
    segs = _segs(res, max_chars=10)
    assert len(segs) >= 3
    for s in segs:
        # 标点算 0.5 宽，允许略微超出上限（标点跟随前句）
        assert _visible_len(s.text) <= 10 + 1, [s.text for s in segs]


def test_sentence_times_are_kept_not_reproportioned():
    """时间沿用上游给的真实起止，不按字数重新摊。"""
    res = [{
        "text": "第一句。第二句。",
        "sentence_info": [
            {"text": "第一句。", "start": 1200, "end": 3400},
            {"text": "第二句。", "start": 3400, "end": 5600},
        ],
    }]
    segs = _segs(res, max_chars=30, total_ms=9000)
    assert [(s.start_ms, s.end_ms) for s in segs] == [(1200, 3400), (3400, 5600)]


def test_speaker_label_survives_the_split():
    """说话人标签要跟着每一行走（拆行后不能丢 spk）。"""
    res = [{
        "text": LONG + "。",
        "sentence_info": [{"text": LONG + "。", "start": 0, "end": 8000, "spk": 1}],
    }]
    segs = _segs(res, max_chars=10)
    assert len(segs) >= 2
    assert all(s.speaker == "spk1" for s in segs)


def test_no_width_limit_keeps_upstream_sentences_merged_to_terminal():
    """max_chars=0：上游在逗号处断的句子要合并回整句（与 onnx 默认一致）。"""
    res = [{
        "text": "第一句，第二句。第三句。",
        "sentence_info": [
            {"text": "第一句，", "start": 0, "end": 1000},
            {"text": "第二句。", "start": 1000, "end": 2000},
            {"text": "第三句。", "start": 2000, "end": 3000},
        ],
    }]
    segs = _segs(res, max_chars=0, total_ms=3000)
    assert [s.text for s in segs] == ["第一句，第二句。", "第三句。"]


# ---- 上游 output_timestamp 的逐字时间戳（完整版 SenseVoice 靠它拿到真实时间）----
# 上游给 words（与正文同序的词/字）+ timestamp（每个词的起止毫秒）。


def test_per_token_timestamps_give_real_times():
    """有逐字时间戳就用它：时间来自 token，不再按字数比例摊到整段音频。"""
    text = "你好。世界。"
    words = list(text)
    ts = [[100 + 100 * i, 180 + 100 * i] for i in range(len(words))]
    res = [{"text": f"<|zh|><|NEUTRAL|><|Speech|><|withitn|>{text}", "words": words, "timestamp": ts}]
    segs = _segs(res, max_chars=30, total_ms=10000)
    assert [s.text for s in segs] == ["你好。", "世界。"]
    assert (segs[0].start_ms, segs[0].end_ms) == (100, 380)
    assert (segs[1].start_ms, segs[1].end_ms) == (400, 680)


def test_per_token_alignment_keeps_english_spaces():
    """英文的 words 是词级（不含空格），对齐后正文里的空格不能丢。"""
    text = "hello world"
    words = ["hello", "world"]
    ts = [[0, 500], [600, 1000]]
    res = [{"text": text, "words": words, "timestamp": ts}]
    segs = _segs(res, max_chars=30, total_ms=1000)
    assert [s.text for s in segs] == ["hello world"]
    assert segs[0].start_ms == 0


def test_per_token_alignment_failure_falls_back():
    """词对不上正文时不能瞎配：退回按比例分配那条路。"""
    res = [{
        "text": "你好世界",
        "words": ["不", "一", "样"],
        "timestamp": [[0, 100], [100, 200], [200, 300]],
    }]
    eng = FunasrFullEngine.__new__(FunasrFullEngine)
    assert eng._per_token_pieces(res[0]) is None


def test_words_from_times_aligns_chinese_by_char():
    """上游 sentence_info 的逐词时间：中文按字对齐。"""
    eng = FunasrFullEngine.__new__(FunasrFullEngine)
    words = eng._words_from_times("你好，世界。", [[0, 100], [100, 200], [300, 400], [400, 500]])
    assert [(w.text, w.start_ms, w.end_ms) for w in words] == [
        ("你", 0, 100), ("好", 100, 200), ("世", 300, 400), ("界", 400, 500),
    ]


def test_words_from_times_aligns_english_by_word():
    eng = FunasrFullEngine.__new__(FunasrFullEngine)
    words = eng._words_from_times("hello world", [[0, 100], [200, 300]])
    assert [(w.text, w.start_ms, w.end_ms) for w in words] == [("hello", 0, 100), ("world", 200, 300)]


def test_words_from_times_gives_up_when_counts_differ():
    """对不上就给 None（没有逐字时间戳），不给错的。"""
    eng = FunasrFullEngine.__new__(FunasrFullEngine)
    assert eng._words_from_times("你好世界", [[0, 100]]) is None
    assert eng._words_from_times("你好世界", None) is None


def test_sentence_info_carries_word_timings():
    """上游 sentence_info 的逐词时间要落到拆出来的每一行上。"""
    res = [{
        "text": "你好世界，这是一个测试。",
        "sentence_info": [{
            "text": "你好世界，这是一个测试。",
            "start": 0, "end": 2000,
            "timestamp": [[0, 100], [100, 200], [200, 300], [300, 400],
                          [600, 700], [700, 800], [800, 900], [900, 1000],
                          [1100, 1200], [1200, 1300]],
        }],
    }]
    segs = _segs(res, max_chars=10, total_ms=2000)
    assert len(segs) >= 2
    assert segs[0].words, "第一行应带逐字时间戳"
    assert "".join(w.text for w in segs[0].words).startswith("你好世界")


def test_trailing_silence_does_not_extend_last_cue_or_word():
    segs = _segs([{"text": "hello world", "words": ["hello", "world"],
                   "timestamp": [[100, 200], [300, 600]]}], total_ms=60000)
    assert segs[0].end_ms == 600
    assert [(w.start_ms, w.end_ms) for w in segs[0].words] == [(100, 200), (300, 600)]


def test_uneven_speech_keeps_words_on_their_text_line():
    text = "甲乙丙丁"
    times = [[0, 50], [90, 130], [170, 210], [900, 950]]
    segs = _segs([{"text": text, "sentence_info": [
        {"text": text, "start": 0, "end": 1000, "spk": 1, "timestamp": times},
    ]}], max_chars=2)
    assert [s.text for s in segs] == ["甲乙", "丙丁"]
    assert ["".join(w.text for w in s.words) for s in segs] == ["甲乙", "丙丁"]
    assert [(s.start_ms, s.end_ms) for s in segs] == [(0, 130), (170, 950)]
    assert all(s.speaker == "spk1" for s in segs)
    assert [[w.start_ms, w.end_ms] for s in segs for w in s.words] == times


def test_english_sentence_split_preserves_word_ends():
    text = "hello world again today"
    times = [[0, 100], [200, 300], [400, 500], [900, 1000]]
    segs = _segs([{"text": text, "sentence_info": [
        {"text": text, "start": 0, "end": 2000, "timestamp": times},
    ]}], max_chars=5)
    assert " ".join(s.text for s in segs) == text
    assert [w.text for s in segs for w in s.words] == text.split()
    assert [[w.start_ms, w.end_ms] for s in segs for w in s.words] == times


def test_partial_timing_sentence_info_keeps_vad_cue_and_aligned_words():
    """FunASR 1.4.30 (#4083)：部分 VAD 段无词级时间时，保留各自区间且合并时不错位借用时间。"""
    res = [{
        "text": "go B2",
        "sentence_info": [
            {"text": "go", "start": 100, "end": 900, "timestamp": []},
            {"text": "B2", "start": 1150, "end": 1450, "timestamp": [[1150, 1250], [1250, 1450]]},
        ],
    }]
    segs = _segs(res, max_chars=30, total_ms=2000)
    assert [(s.text, s.start_ms, s.end_ms) for s in segs] == [
        ("go", 100, 900),
        ("B2", 1150, 1450),
    ]
    assert segs[0].words is None
    assert [(w.text, w.start_ms, w.end_ms) for w in segs[1].words] == [
        ("B", 1150, 1250), ("2", 1250, 1450),
    ]

    # max_chars=0 合并无标点相邻段时，混合有无逐词时间必须清空 words，绝不能错位对齐
    merged = _segs(res, max_chars=0, total_ms=2000)
    assert [s.text for s in merged] == ["go B2"]
    assert (merged[0].start_ms, merged[0].end_ms) == (100, 1450)
    assert merged[0].words is None


def test_words_from_times_aligns_korean_space_words():
    eng = FunasrFullEngine.__new__(FunasrFullEngine)
    words = eng._words_from_times("접시의 물", [[0, 300], [350, 500]])
    assert [(w.text, w.start_ms, w.end_ms) for w in words] == [
        ("접시의", 0, 300), ("물", 350, 500),
    ]


def test_full_sensevoice_requests_merge_korean_subwords():
    """FunASR 1.4.30 (#4098)：SenseVoice 开启 merge_korean_subwords，Paraformer 不传。"""
    import numpy as np

    from app.engine.base import EngineOptions
    from app.models.registry import PARAFORMER_ZH, SENSEVOICE

    class FakeModel:
        def __init__(self):
            self.seen = {}

        def generate(self, **kw):
            self.seen.update(kw)
            return [{"text": "접시의 물", "words": ["접시의", "물"],
                     "timestamp": [[0, 300], [350, 500]]}]

    for spec, expected in [(SENSEVOICE, True), (PARAFORMER_ZH, False)]:
        fake = FakeModel()
        eng = FunasrFullEngine(EngineOptions(spec.id, ""))
        eng._model = fake
        eng._loaded = True
        eng.transcribe(np.zeros(1600, dtype=np.float32), 16000, JobOptions(language="ko"))
        assert fake.seen.get("merge_korean_subwords", False) is expected

