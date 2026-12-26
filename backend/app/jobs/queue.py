"""任务队列 + 状态机 + 事件广播（§6B, §7, §8）。

- 单用户单机：内存存储 Job + 一个后台 worker 线程串行处理队列。
  Job 常驻全部 segments，故按 MAX_JOBS 封顶：超出后从最旧的**终态**任务开始丢弃，
  排队中/执行中的永不丢。
- ASR 是阻塞型 CPU 任务，放在 worker 线程里跑；通过 EventBroker 把进度事件
  跨线程投递到 asyncio 侧的 WebSocket。
- 引擎缓存：键是 (model_id, use_gpu, diarization)——三者任一不同就是另一组会话
  （onnx 后端是一组 ONNX session，完整版是一个 torch 模型），所以键比 model_id 细。
  加载昂贵故命中复用；同时按 ENGINE_CACHE_SIZE 做 LRU 淘汰，
  否则来回切模型会把内存吃光（实测 4 键切换 1857MB → 2 键 1027MB，见 engine/README.md §7）。
"""
from __future__ import annotations

import asyncio
import logging
import queue as _queue
import threading
import traceback
import uuid
from collections import OrderedDict
from concurrent.futures import Future
from dataclasses import dataclass
from pathlib import Path
from typing import ClassVar

import numpy as np

from ..config import ENGINE_CACHE_SIZE, MAX_CUE_MS, MAX_JOBS
from ..engine import build_engine
from ..engine.live import LiveEngine
from ..media import DecodeCancelled, DecodeError, decode_to_16k_mono
from ..schemas import Job, JobError, JobOptions, JobStatus, SegmentPatch
from ..subtitle import segment_span


@dataclass
class LiveChunk:
    job_id: str
    pcm: bytes
    result: Future
    final: bool = False


@dataclass
class LiveSession:
    engine: LiveEngine | None = None
    samples: int = 0
    text: str = ""
    start_ms: int = 0
    committed: int = 0


class EventBroker:
    """把后台线程产生的事件投递给 asyncio 侧的订阅者（每个 WS 一个 asyncio.Queue）。"""

    def __init__(self) -> None:
        self._subs: dict[str, list[asyncio.Queue]] = {}
        self._loop: asyncio.AbstractEventLoop | None = None
        self._lock = threading.Lock()

    def bind_loop(self, loop: asyncio.AbstractEventLoop) -> None:
        self._loop = loop

    def subscribe(self, key: str) -> asyncio.Queue:
        q: asyncio.Queue = asyncio.Queue()
        with self._lock:
            self._subs.setdefault(key, []).append(q)
        return q

    def unsubscribe(self, key: str, q: asyncio.Queue) -> None:
        with self._lock:
            if key in self._subs and q in self._subs[key]:
                self._subs[key].remove(q)

    def publish(self, key: str, event: dict) -> None:
        """线程安全：可从 worker 线程调用。"""
        if self._loop is None:
            return
        with self._lock:
            subs = list(self._subs.get(key, []))
        for q in subs:
            try:
                self._loop.call_soon_threadsafe(q.put_nowait, event)
            except RuntimeError:
                pass  # loop 已关闭


class JobManager:
    def __init__(self) -> None:
        self.jobs: dict[str, Job] = {}
        # 每个模型最近一次下载的终态（done/error），供 WS 迟到订阅者补发
        self.model_status: dict[str, dict] = {}
        self.broker = EventBroker()
        self._q: _queue.Queue[str | LiveChunk] = _queue.Queue()
        self._live_sessions: dict[str, LiveSession] = {}
        self._inputs: dict[str, Path] = {}
        self._cancels: dict[str, threading.Event] = {}
        self._engines: OrderedDict[str, object] = OrderedDict()  # model_id -> 引擎（LRU）
        self._engine_lock = threading.Lock()
        self._worker: threading.Thread | None = None
        self._stop = threading.Event()
        self._submission_lock = threading.Lock()

    # ---- 生命周期 ----
    def start(self, loop: asyncio.AbstractEventLoop) -> None:
        self.broker.bind_loop(loop)
        if self._worker is None:
            self._worker = threading.Thread(target=self._run, daemon=True, name="funasr-subtitle-worker")
            self._worker.start()

    def stop(self) -> None:
        with self._submission_lock:
            self._stop.set()
        # 取消所有在途任务，让当前 job 的解码/推理尽快中断。
        # 用快照遍历：worker 线程可能并发 pop _cancels（终态清理），避免「dict 遍历中改大小」。
        for ev in list(self._cancels.values()):
            ev.set()
        self._q.put("")  # 唤醒 worker
        w = self._worker
        if w is not None and w.is_alive():
            w.join(timeout=5.0)  # 关机前等 worker 退出，避免 cleanup 与读文件竞争

    # ---- 提交/查询/取消 ----
    def create(self, filename: str, input_path: Path, options: JobOptions) -> Job:
        with self._submission_lock:
            if self._stop.is_set():
                raise RuntimeError("Worker is stopping")
            job_id = uuid.uuid4().hex[:12]
            job = Job(id=job_id, filename=filename, status=JobStatus.queued,
                      options=options, percent=0.0)
            self.jobs[job_id] = job
            self._cancels[job_id] = threading.Event()
            # 记录输入路径
            self._inputs[job_id] = input_path
            self._q.put(job_id)
            return job

    def get(self, job_id: str) -> Job | None:
        return self.jobs.get(job_id)

    def update_segments(
        self,
        job_id: str,
        edits: list[SegmentPatch],
        speaker_renames: dict[str, str],
    ) -> Job | None:
        """修改已完成任务的字幕文本或批量重命名说话人。

        文本发生实质变化时清掉逐字时间戳（words=None），避免导出 JSON 里文字与字级时间错位；
        仅改说话人时保留 words。先校验全部入参再落盘，保证原子性。
        """
        job = self.jobs.get(job_id)
        if not job:
            return None
        if job.status != JobStatus.done:
            raise PermissionError("任务尚未完成，暂时不能编辑字幕。")

        total = len(job.segments)
        for patch in edits:
            if patch.index < 0 or patch.index >= total:
                raise IndexError(f"segment index out of range: {patch.index}")
            if patch.text is not None and not patch.text.strip():
                raise ValueError("字幕内容不能为空。")

        renames = {
            old: new.strip()
            for old, new in speaker_renames.items()
            if old and new and new.strip()
        }
        if renames:
            for seg in job.segments:
                if seg.speaker and seg.speaker in renames:
                    seg.speaker = renames[seg.speaker]

        for patch in edits:
            seg = job.segments[patch.index]
            if patch.text is not None:
                cleaned = patch.text.strip()
                if cleaned != seg.text:
                    seg.text = cleaned
                    seg.words = None
            if patch.speaker is not None:
                seg.speaker = patch.speaker.strip() or None

        return job

    @property
    def live_active(self) -> bool:
        return bool(self._live_sessions)

    def is_live(self, job_id: str) -> bool:
        return job_id in self._live_sessions

    def create_live(self, options: JobOptions, source: str) -> Job:
        if any(j.status not in {JobStatus.done, JobStatus.error} for j in self.jobs.values()):
            raise ValueError("请先等当前转写结束，再开始实时转写。")
        job_id = uuid.uuid4().hex[:12]
        # 在线模型只输出中文文本；不把未接入的离线选项写成已经生效。
        options = options.model_copy(update={
            "diarization": False, "language": "zh", "hotwords": "", "pause_ms": 0,
            "itn": False, "punctuation": "off", "use_gpu": False,
        })
        job = Job(id=job_id, filename="课堂实时转写", source=source,
                  status=JobStatus.asr, options=options)
        self.jobs[job_id] = job
        self._cancels[job_id] = threading.Event()
        self._live_sessions[job_id] = LiveSession()
        return job

    def submit_live(self, job_id: str, pcm: bytes, *, final: bool = False) -> Future:
        result: Future = Future()
        self._q.put(LiveChunk(job_id, pcm, result, final))
        return result

    def finish_live(self, job_id: str) -> None:
        if job_id not in self._live_sessions:
            return
        job = self.jobs[job_id]
        if job.status != JobStatus.error:
            job.status = JobStatus.done
            job.percent = 100.0
        self._live_sessions.pop(job_id, None)
        self._cleanup_input(job_id)

    def _process_live(self, task: LiveChunk) -> None:
        if not task.result.set_running_or_notify_cancel():
            return
        job = self.jobs[task.job_id]
        try:
            cancel = self._cancels[task.job_id]
            session = self._live_sessions[task.job_id]
            if cancel.is_set() or job.status == JobStatus.error:
                task.result.set_result({"replace_from": len(job.segments), "segments": []})
                return
            if session.engine is None:
                # 流式模型的前端也有状态，每次收音单独创建；先释放闲置文件引擎控制峰值内存。
                self._engines.clear()
                session.engine = LiveEngine()
                session.engine.load()
            wav = np.frombuffer(task.pcm, dtype="<i2").astype(np.float32) / 32768.0
            before = session.samples // 16
            session.samples += len(wav)
            end = session.samples // 16
            text = session.engine.feed(wav, final=task.final) if len(wav) or (
                task.final and session.samples
            ) else ""
            if text and not session.text:
                session.start_ms = min(before, max(0, end - 1))
            session.text += text
            # 在线模型不返回逐字时间；这里只提供按收音块估计的行级时间，words 始终为空。
            segments = segment_span(session.text, session.start_ms, max(end, session.start_ms + 1),
                                    max_chars=job.options.max_chars) if session.text else []
            replace_from = session.committed
            job.segments[replace_from:] = segments
            if end - session.start_ms >= MAX_CUE_MS or task.final:
                session.committed = len(job.segments)
                session.text = ""
                session.start_ms = end
            task.result.set_result({"replace_from": replace_from,
                                    "segments": [s.model_dump() for s in segments]})
        except Exception as exc:  # noqa: BLE001
            traceback.print_exc()
            self._fail(job, "live_failed", "实时转写中断了，已显示的字幕仍可导出。", detail=str(exc))
            task.result.set_exception(exc)
        finally:
            if task.final:
                self.finish_live(task.job_id)

    def cancel(self, job_id: str) -> bool:
        ev = self._cancels.get(job_id)
        if ev:
            ev.set()
            return True
        return False

    # ---- worker ----
    def _run(self) -> None:
        try:
            self._process_queue()
        finally:
            self._discard_pending()

    def _process_queue(self) -> None:
        while not self._stop.is_set():
            item = self._q.get()
            if self._stop.is_set() or not item:
                break
            if isinstance(item, LiveChunk):
                self._process_live(item)
                continue
            job_id = item
            job = self.jobs.get(job_id)
            if not job:
                continue
            # 排队期间就被取消：不必再解码/推理
            ev = self._cancels.get(job_id)
            if ev is not None and ev.is_set():
                self._cancelled(job)
                self._cleanup_input(job_id)
                continue
            try:
                self._process(job)
            except DecodeCancelled:  # 解码被取消（子类，必须在 DecodeError 之前捕获）
                self._cancelled(job)
            except DecodeError as e:  # 格式不支持/无音轨/解码失败 -> 面向用户的清晰错误
                self._fail(job, "decode_error", str(e), detail=getattr(e, "detail", None))
            except Exception as e:  # noqa: BLE001
                traceback.print_exc()
                self._fail(job, "internal_error", "后台出错了，请重试；还不行就重启程序。", detail=str(e))
            finally:
                # 终态后删掉该任务的上传文件，避免长会话下 %LOCALAPPDATA% 无限增长
                self._cleanup_input(job_id)

    def _get_engine(self, model_id: str, use_gpu: bool = False, diarization: bool = False):
        """取（必要时加载）引擎。命中复用——模型加载很贵。

        缓存是 LRU：超过 ENGINE_CACHE_SIZE 就丢弃最久未用的那个，被丢弃的引擎引用计数
        归零后其会话占的常驻内存随之释放（否则来回切模型会把内存吃光）。
        淘汰安全前提：任务由**单个 worker 线程串行**执行，_get_engine 与随后的 transcribe
        同线程顺序发生，不存在「另一个任务正在用被淘汰的引擎」。
        """
        key = f"{model_id}|gpu={use_gpu}|diar={diarization}"
        with self._engine_lock:
            eng = self._engines.get(key)
            if eng is not None:
                self._engines.move_to_end(key)  # 命中 -> 顶回最新
                return eng
            eng = build_engine(model_id, use_gpu=use_gpu, diarization=diarization)
            eng.load()
            self._engines[key] = eng
            while len(self._engines) > ENGINE_CACHE_SIZE:
                self._engines.popitem(last=False)  # 丢最久未用的
            return eng

    def _process(self, job: Job) -> None:
        cancel = self._cancels.get(job.id) or threading.Event()
        input_path = self._inputs.get(job.id)
        if not input_path or not Path(input_path).exists():
            self._fail(job, "input_missing", "找不到刚上传的文件，请重新拖一次。")
            return

        # 1) 解码
        self._set_stage(job, JobStatus.decoding, 0.0)

        def dec_progress(pct: float) -> None:
            self._emit_progress(job, "decoding", pct)

        wav, sr = decode_to_16k_mono(input_path, progress=dec_progress, cancel=cancel)
        if cancel.is_set():
            return self._cancelled(job)

        # 2) 引擎转写（VAD/ASR/punc），进度回调映射到各 stage
        eng = self._get_engine(job.options.model_id or "", job.options.use_gpu, job.options.diarization)

        def eng_progress(stage: str, pct: float) -> None:
            self._set_status_only(job, stage)
            self._emit_progress(job, stage, pct)

        if cancel.is_set():
            return self._cancelled(job)

        segments = eng.transcribe(wav, sr, job.options, progress=eng_progress, cancel=cancel)
        if cancel.is_set():
            return self._cancelled(job)

        # 3) 组装完成
        job.segments = segments
        job.status = JobStatus.done
        job.percent = 100.0
        self.broker.publish(f"job:{job.id}", {"type": "done", "job": job.model_dump(mode="json")})

    # ---- 状态/事件 helpers ----
    _STAGE_TO_STATUS: ClassVar[dict[str, JobStatus]] = {
        "decoding": JobStatus.decoding, "vad": JobStatus.vad, "asr": JobStatus.asr,
        "punc": JobStatus.punc, "diar": JobStatus.diar, "assembling": JobStatus.assembling,
    }

    def _set_stage(self, job: Job, status: JobStatus, percent: float) -> None:
        job.status = status
        job.percent = percent
        self._emit_progress(job, status.value, percent)

    def _set_status_only(self, job: Job, stage: str) -> None:
        st = self._STAGE_TO_STATUS.get(stage)
        if st:
            job.status = st

    def _emit_progress(self, job: Job, stage: str, percent: float) -> None:
        job.percent = round(percent, 1)
        self.broker.publish(f"job:{job.id}",
                            {"type": "progress", "stage": stage, "percent": round(percent, 1)})

    def _fail(self, job: Job, code: str, message: str, detail: str | None = None) -> None:
        job.status = JobStatus.error
        job.error = JobError(code=code, message=message, detail=detail)
        self.broker.publish(f"job:{job.id}", {
            "type": "error", "code": code, "message": message, "detail": detail,
        })

    def _cancelled(self, job: Job) -> None:
        # 用户主动停止不是失败：code=cancelled 让界面按「已取消」收口。
        job.status = JobStatus.error
        job.error = JobError(code="cancelled", message="已取消转写")
        self.broker.publish(f"job:{job.id}", {"type": "error", "code": "cancelled", "message": "已取消转写"})

    def _prune_jobs(self) -> None:
        """丢弃超出 MAX_JOBS 上限的最旧**终态**任务。

        每个 Job 常驻全部 segments，长会话下不设限会无限增长。
        只裁剪 done/error——排队中/执行中的任务绝不丢，否则 get() 会让 UI 误报
        「任务不存在，可能后台已经重启」。dict 保持插入序（= 创建序），从头丢弃即可。
        被裁掉的任务再导出时按既有逻辑回 404（见 exports.export_job）。
        """
        overflow = len(self.jobs) - MAX_JOBS
        if overflow <= 0:
            return
        for job_id, job in list(self.jobs.items()):
            if overflow <= 0:
                break
            if job.status.value in {"done", "error"}:
                self.jobs.pop(job_id, None)
                overflow -= 1

    def _cleanup_input(self, job_id: str) -> None:
        """终态清理：删上传目录 + 丢弃 cancel 事件 + 裁剪过期的已完成任务。

        输入文件不再需要（导出用的是内存里的 segments）。
        """
        self._cancels.pop(job_id, None)
        p = self._inputs.pop(job_id, None)
        if p:
            try:
                p.unlink(missing_ok=True)
                p.parent.rmdir()
            except OSError:
                logging.getLogger(__name__).warning("Cannot clean upload for %s", job_id, exc_info=True)
        # jobs 里只剩「终态且未超上限」的部分，长会话不再无限堆积 segments。
        self._prune_jobs()

    # ---- 清理 ----
    def cleanup(self) -> None:
        if not self._worker or not self._worker.is_alive():
            self._discard_pending()

    def _discard_pending(self) -> None:
        # 只处理本实例登记过的上传，绝不遍历其他实例正在使用的目录。
        for job_id in list(self._inputs):
            self._cleanup_input(job_id)
