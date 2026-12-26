"""在不冻结应用的情况下验证便携包的解码工具闸门。"""
import os
import shutil
import subprocess
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[2]
SHELL = shutil.which("powershell")
pytestmark = pytest.mark.skipif(os.name != "nt" or not SHELL, reason="Windows packaging only")


def _verify(tools, sample=None):
    return subprocess.run(
        [SHELL, "-NoProfile", "-ExecutionPolicy", "Bypass", "-File",
         str(ROOT / "packaging/verify-media.ps1"), "-ToolDir", str(tools),
         "-Sample", str(sample or ROOT / "backend/tests/fixtures/sample_zh.wav")],
        env={**os.environ, "PATH": ""}, capture_output=True, text=True,
        encoding="utf-8", errors="replace", timeout=30,
    )


def test_missing_bundled_tool_fails_even_without_path(tmp_path):
    result = _verify(tmp_path)
    assert result.returncode != 0
    assert "Missing bundled tool" in result.stderr


@pytest.fixture()
def bundled_tools(tmp_path):
    for name in ("ffmpeg", "ffprobe"):
        source = shutil.which(name)
        if not source:
            pytest.skip(f"missing {name}")
        shutil.copy2(Path(source).resolve(), tmp_path / f"{name}.exe")
    return tmp_path


def test_bundled_tools_probe_and_decode_without_path(bundled_tools):
    result = _verify(bundled_tools)
    assert result.returncode == 0, result.stderr


def test_invalid_media_stops_packaging(bundled_tools):
    sample = bundled_tools / "broken.wav"
    sample.write_bytes(b"not audio")
    result = _verify(bundled_tools, sample)
    assert result.returncode != 0


def _make_fake_ffmpeg_zip(path: Path, version: str = "9.1") -> str:
    import hashlib
    import zipfile

    root = f"ffmpeg-{version}-essentials_build"
    with zipfile.ZipFile(path, "w") as zf:
        zf.writestr(f"{root}/bin/ffmpeg.exe", b"fake-ffmpeg")
        zf.writestr(f"{root}/bin/ffprobe.exe", b"fake-ffprobe")
        zf.writestr(f"{root}/LICENSE", b"GNU GENERAL PUBLIC LICENSE Version 3")
    return hashlib.sha256(path.read_bytes()).hexdigest()


def _install_ffmpeg(dest: Path, cache: Path, sha256: str, source_zip: Path, version: str = "9.1"):
    return subprocess.run(
        [SHELL, "-NoProfile", "-ExecutionPolicy", "Bypass", "-File",
         str(ROOT / "packaging/install-ffmpeg.ps1"),
         "-Destination", str(dest), "-CacheDir", str(cache),
         "-Version", version, "-Sha256", sha256, "-SourceUrl", source_zip.as_uri()],
        env={**os.environ, "PSModulePath": str(cache / "empty-modules")},
        capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=30,
    )


def test_install_ffmpeg_verifies_sha256_and_bundles_gpl_license(tmp_path):
    src = tmp_path / "upstream.zip"
    sha = _make_fake_ffmpeg_zip(src)
    dest = tmp_path / "out"
    cache = tmp_path / "cache"

    res = _install_ffmpeg(dest, cache, sha, src)
    assert res.returncode == 0, res.stderr
    assert (dest / "ffmpeg.exe").read_bytes() == b"fake-ffmpeg"
    assert (dest / "ffprobe.exe").read_bytes() == b"fake-ffprobe"
    assert b"Version 3" in (dest / "COPYING.GPLv3.txt").read_bytes()
    assert "GPLv3" in (dest / "README-LICENSE.txt").read_text(encoding="utf-8")


def test_install_ffmpeg_rejects_bad_hash_and_recovers_corrupt_cache(tmp_path):
    src = tmp_path / "upstream.zip"
    sha = _make_fake_ffmpeg_zip(src)
    cache = tmp_path / "cache"

    # 错误摘要必须中止打包
    bad = _install_ffmpeg(tmp_path / "bad_out", cache, "0" * 64, src)
    assert bad.returncode != 0
    assert "SHA-256 mismatch" in bad.stderr

    # 缓存文件损坏时，应自动重下并校验通过
    cache.mkdir(parents=True, exist_ok=True)
    (cache / "ffmpeg-9.1-essentials_build.zip").write_bytes(b"corrupt")
    good = _install_ffmpeg(tmp_path / "good_out", cache, sha, src)
    assert good.returncode == 0, good.stderr
    assert (tmp_path / "good_out" / "ffmpeg.exe").read_bytes() == b"fake-ffmpeg"
