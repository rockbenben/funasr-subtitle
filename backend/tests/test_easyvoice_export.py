"""The matching SRT and VTT files are also consumed by EasyVoice's import tests."""
from pathlib import Path

import pytest

from app.schemas import Segment
from app.subtitle import export_segments


@pytest.mark.parametrize("fmt", ["srt", "vtt"])
def test_easyvoice_export(fmt):
    segments = [
        Segment(start_ms=120, end_ms=1250, text="大家好！", speaker="spk0"),
        Segment(start_ms=2000, end_ms=3220, text="Café & tea:\n\n50% ☕", speaker="Jane Doe"),
        Segment(start_ms=3599999, end_ms=3600123, text="再见。", speaker="主持人"),
        Segment(start_ms=3601000, end_ms=3602000, text="12:30"),
    ]
    expected = Path(__file__).parent / "fixtures" / f"dialogue.{fmt}"
    assert export_segments(segments, fmt) == expected.read_text(encoding="utf8")
