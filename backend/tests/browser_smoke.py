"""Production UI + real local API, queue and FFmpeg. No models or microphone required."""
import re
import socket
import threading
import time
from pathlib import Path
from zipfile import ZipFile

import pytest
import uvicorn
from playwright.sync_api import expect, sync_playwright

from app.main import create_app
from app.schemas import Segment

SAMPLE = Path(__file__).parent / "fixtures" / "sample_zh.wav"


@pytest.fixture
def service(tmp_path, monkeypatch):
    monkeypatch.setenv("FUNASR_SUBTITLE_DATA_DIR", str(tmp_path))
    monkeypatch.delenv("MODELSCOPE_CACHE", raising=False)
    monkeypatch.setattr("app.api.models._model_ready", lambda *_: True)
    monkeypatch.setattr("app.api.live._model_ready", lambda *_: True)
    started = threading.Event()
    cancelled = threading.Event()

    class FileEngine:
        def transcribe(self, wav, sr, options, *, progress, cancel):
            assert len(wav) and sr == 16000
            progress("asr", 30)
            if not started.is_set():
                started.set()
                if cancel.wait(15):
                    cancelled.set()
            return [Segment(start_ms=0, end_ms=1200, text="测试字幕", speaker="spk0")]

    class LiveEngine:
        def load(self):
            pass

        def feed(self, wav, *, final=False):
            return "尾字" if final else "现场"

    app = create_app()
    monkeypatch.setattr(app.state.jobs, "_get_engine", lambda *_: FileEngine())
    monkeypatch.setattr("app.jobs.queue.LiveEngine", LiveEngine)
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        server = uvicorn.Server(uvicorn.Config(app, access_log=False))
        thread = threading.Thread(target=server.run, kwargs={"sockets": [sock]}, daemon=True)
        thread.start()
        try:
            for _ in range(200):
                if server.started:
                    break
                time.sleep(.025)
            assert server.started
            yield f"http://127.0.0.1:{sock.getsockname()[1]}", started, cancelled
        finally:
            server.should_exit = True
            thread.join(5)


def test_studio(service):
    url, started, cancelled = service
    with sync_playwright() as pw:
        browser = pw.chromium.launch(
            executable_path=pw.chromium.executable_path,
            args=["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream"],
        )
        page = browser.new_page(locale="zh-CN")
        errors = []
        page.on("pageerror", lambda error: errors.append(str(error)))
        page.set_default_timeout(8000)
        page.goto(url)

        def switch_language(current, target, lang):
            page.get_by_role("button", name=current, exact=True).click()
            page.get_by_role("menuitem", name=target, exact=True).click()
            expect(page.locator("html")).to_have_attribute("lang", lang)

        switch_language("界面语言", "English", "en")
        page.reload()
        expect(page.get_by_text("Live captions", exact=True)).to_be_visible()
        page.set_viewport_size({"width": 360, "height": 740})
        assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")
        page.get_by_role("button", name="Transcription settings").click()
        expect(page.get_by_text("Audio language", exact=True)).to_be_visible()
        languages = page.locator(".audio-language-options")
        expect(languages.get_by_role("radio")).to_have_count(6)
        assert languages.evaluate("el => el.scrollWidth <= el.clientWidth")
        languages.get_by_text("Cantonese").click()
        expect(page.get_by_text("SenseVoiceSmall (multilingual, fast, default)")).to_be_visible()
        page.keyboard.press("Escape")
        switch_language("Interface language", "繁體中文", "zh-Hant")
        expect(page.get_by_text("即時字幕", exact=True)).to_be_visible()
        expect(page.locator(".param-pill")).to_contain_text("粵語")
        switch_language("介面語言", "简体中文", "zh-Hans")
        page.set_viewport_size({"width": 1280, "height": 720})
        upload = page.locator("input[type=file]")
        upload.set_input_files(SAMPLE)
        expect(page.get_by_role("button", name=re.compile(r"^取\s*消$"))).to_be_visible()
        assert started.wait(5)
        page.get_by_role("button", name=re.compile(r"^取\s*消$")).click()
        assert cancelled.wait(5)

        upload.set_input_files(SAMPLE)
        expect(page.locator(".cue-text")).to_contain_text("测试字幕")
        page.get_by_label("编辑第 1 句", exact=True).click()
        editor = page.get_by_label("编辑第 1 句字幕", exact=True)
        editor.fill("校对完成")
        editor.press("Enter")
        expect(page.locator(".cue-text")).to_contain_text("校对完成")
        switch_language("界面语言", "English", "en")
        expect(page.locator(".cue-text")).to_contain_text("校对完成")
        switch_language("Interface language", "简体中文", "zh-Hans")
        page.reload()
        expect(page.locator(".transcript-count")).to_contain_text("已恢复")
        expect(page.locator(".cue-text")).to_contain_text("校对完成")
        with page.expect_download() as download:
            page.locator(".split-export-main").click()
        assert "[spk0] 校对完成" in download.value.path().read_text(encoding="utf8")

        upload.set_input_files([SAMPLE, SAMPLE])
        batch = page.get_by_text("批量导出 .srt (2)", exact=True)
        with page.expect_download() as archive:
            batch.click()
        with ZipFile(archive.value.path()) as files:
            assert len(files.namelist()) == 2
            assert all("测试字幕" in files.read(name).decode() for name in files.namelist())

        page.get_by_text("实时字幕", exact=True).click()
        page.get_by_text("麦克风收音", exact=True).click()
        expect(page.locator(".live-captions")).to_contain_text("现场", timeout=10000)
        switch_language("界面语言", "English", "en")
        expect(page.locator(".live-captions")).to_contain_text("现场")
        page.get_by_text("Stop and finish", exact=True).click()
        expect(page.locator(".cue-text").last).to_contain_text("尾字")
        assert not errors
        browser.close()
