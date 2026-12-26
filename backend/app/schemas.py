"""Pydantic 数据模型（§8）。

JobStatus 同时充当管线 stage 名（§7 WS progress.stage）。
这些类型是所有未来模式（会议纪要/转图文/实时）的公共数据契约（§16）。
"""
from __future__ import annotations

from datetime import UTC, datetime
from enum import Enum
from typing import Literal

from pydantic import BaseModel, Field

from .config import DEFAULT_ITN, DEFAULT_MAX_CHARS, DEFAULT_PAUSE_MS


# 保持 (str, Enum) 而不是 StrEnum：StrEnum 会把 str() 变成取值本身，
# 而这里的 JobStatus 会经 job.model_dump() 序列化成 WS/REST 载荷，语义不能变。
class JobStatus(str, Enum):  # noqa: UP042
    queued = "queued"
    decoding = "decoding"
    vad = "vad"
    asr = "asr"
    punc = "punc"
    diar = "diar"
    assembling = "assembling"
    done = "done"
    error = "error"


Language = Literal["auto", "zh", "yue", "en", "ja", "ko"]


class Word(BaseModel):
    """逐字（逐词）时间戳——卡拉OK / 逐词高亮用。

    text 是这一字/词的原文；时间取自上游的逐字时间戳
    （onnx SenseVoice 由 CTC 帧位反推，完整版用上游 output_timestamp）。
    """
    text: str
    start_ms: int
    end_ms: int


class Segment(BaseModel):
    start_ms: int
    end_ms: int
    text: str
    speaker: str | None = None
    # 逐字时间戳；拿不到逐字时间的路径（onnx Paraformer）这里为 null
    words: list[Word] | None = None  # diarization 开启时存在，如 "spk0"


Punctuation = Literal["auto", "on", "off"]


class JobOptions(BaseModel):
    model_id: str = ""  # 空 -> 用 default
    language: Language = "auto"
    diarization: bool = False
    # 标点模式：auto=中文等自动加、英文按停顿不强加（默认）；on=都加；off=都不加句末标点
    punctuation: Punctuation = "auto"
    hotwords: str = ""  # 空格分隔，可空
    use_gpu: bool = False  # DirectML 显卡加速（§10/M8），不可用则回退 CPU
    # 每行最大「显示宽度」：中日韩字符=1，拉丁/数字=0.5（默认 30 ≈ 中文 30 字 / 英文 ~60 字）。
    # 0=不限制（只按句末标点切）。超长在安全边界（标点>词边界>CJK 字）断，不拆英文词。
    # 默认值可用环境变量 FUNASR_SUBTITLE_MAX_CHARS 调整。
    max_chars: int = Field(default=DEFAULT_MAX_CHARS, ge=0, le=100)
    # 停顿断句阈值（毫秒）：说话停下来的地方断成新的一段（上游 VAD 的静音阈值）。
    # 0=不按停顿断（默认，只按字数和标点断）。
    # 默认值可用环境变量 FUNASR_SUBTITLE_PAUSE_MS 调整。
    pause_ms: int = Field(default=DEFAULT_PAUSE_MS, ge=0, le=5000)
    # 逆文本规整（上游 use_itn / SenseVoice 的 withitn）：把口语里的中文数字写成阿拉伯数字
    # ——「二零二五年」→「2025年」、「十五台」→「15台」；「三个苹果」这种带量词的保持原样。
    # 关掉则保留「二〇二五年」原样。默认值可用环境变量 FUNASR_SUBTITLE_ITN 调整。
    itn: bool = DEFAULT_ITN


class JobError(BaseModel):
    code: str
    message: str
    # 原始技术细节（ffmpeg / 异常）：界面折叠进「查看详情」，message 只放人话。
    detail: str | None = None


class Job(BaseModel):
    id: str
    filename: str
    source: Literal["file", "microphone", "system"] = "file"
    status: JobStatus = JobStatus.queued
    percent: float = 0.0  # 0..100
    options: JobOptions = Field(default_factory=JobOptions)
    segments: list[Segment] = Field(default_factory=list)
    error: JobError | None = None
    created_at: str = Field(
        default_factory=lambda: datetime.now(UTC).isoformat()
    )


# ---- API 辅助响应 ----
# 这些类型是「声明的契约」：路由目前直接返回 dict，不走 response_model，
# 所以改了这里不会自动生效——**改 API 时路由和这里要一起改**（不一致时以路由为准）。
# 字段与实际返回保持一致，否则后来者会照着错的那份写前端。


class ModelInfo(BaseModel):
    id: str
    name: str
    task: str
    streaming: bool = False
    size_mb: float  # 按后端取：onnx 几百 MB，完整版 0.9–2.1 GB
    downloaded: bool  # 按后端取：清单内的 ASR/VAD/必要时 punc 均就位；实时模型只看本体
    diarization: bool = False  # 当前后端下该模型是否支持说话人分离（仅完整版 + Paraformer）


class ModelsResponse(BaseModel):
    models: list[ModelInfo]
    default_id: str
    compute: str = "CPU"  # "GPU · CUDA" | "CPU"


class HealthResponse(BaseModel):
    status: str = "ok"
    # app 字段被便携启动器用来认「这个端口跑的是不是本程序」（main._running_instance_url）
    app: str = "funasr-subtitle"
    version: str


class CreateJobResponse(BaseModel):
    job_id: str


class BatchExportRequest(BaseModel):
    job_ids: list[str]
    format: str = "srt"


class SegmentPatch(BaseModel):
    index: int = Field(ge=0)
    text: str | None = None
    speaker: str | None = None


class UpdateSegmentsRequest(BaseModel):
    edits: list[SegmentPatch] = Field(default_factory=list)
    speaker_renames: dict[str, str] = Field(default_factory=dict)


class OkResponse(BaseModel):
    ok: bool = True


class ErrorBody(BaseModel):
    code: str
    message: str  # 给人看的话
    detail: str | None = None  # 原始技术细节，界面折叠进「查看详情」


class ErrorResponse(BaseModel):
    error: ErrorBody
