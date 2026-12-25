import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Alert,
  App as AntApp,
  Button,
  Flex,
  Popconfirm,
  Progress,
  Segmented,
  Tooltip,
} from "antd";
import {
  AudioOutlined,
  CloudDownloadOutlined,
  DesktopOutlined,
  PoweroffOutlined,
  ReloadOutlined,
  SlidersOutlined,
} from "@ant-design/icons";
import {
  cancelJob,
  createJob,
  downloadModel,
  getJob,
  getModels,
  shutdown,
  subscribeJob,
  subscribeModelDownload,
  SubtitleApiError,
  type WsHandle,
} from "./api";
import SettingsDrawer, {
  DEFAULT_PREFS,
  loadStoredPrefs,
  saveStoredPrefs,
  type UserPrefs,
} from "./components/SettingsDrawer";
import TranscriptStage from "./components/TranscriptStage";
import { formatSize, languageLabel, shortModelName } from "./format";
import { STAGE_LABELS } from "./labels";
import { startLive, type LiveHandle, type LiveSource } from "./live";
import LiveCaptions from "./LiveCaptions";
import { STUDIO } from "./theme";
import type { Job, Language, ModelInfo, Stage } from "./types";

const LAST_JOB_KEY = "funasr-subtitle.last-job";

const ACCEPT_MEDIA = [
  "audio/*",
  "video/*",
  ".mp3", ".m4a", ".aac", ".wav", ".flac", ".ogg", ".oga", ".opus", ".wma",
  ".aiff", ".aif", ".alac", ".ape", ".wv", ".amr", ".ac3", ".mka", ".caf", ".dts",
  ".mp4", ".m4v", ".mkv", ".mov", ".avi", ".wmv", ".flv", ".webm", ".ts", ".m2ts",
  ".mts", ".vob", ".mpg", ".mpeg", ".3gp", ".3g2", ".ogv", ".rmvb", ".asf", ".f4v",
].join(",");

const STAGE_FLOW: Stage[] = ["decoding", "vad", "asr", "punc", "assembling"];

type Mode = "file" | "live";

type StageState =
  | { kind: "ready" }
  | { kind: "downloading"; filename: string; modelName: string; percent: number; detail: string }
  | { kind: "transcribing"; job: Job; stage: Stage | null; percent: number; fetchingModel: boolean }
  | { kind: "error"; filename: string; message: string; detail?: string }
  | { kind: "live_active"; source: LiveSource; liveStatus: "starting" | "recording" | "stopping"; job: Job | null; notice?: string }
  | { kind: "done"; job: Job; restored: boolean; notice?: string; noticeDetail?: string };

function storedJobId(): string | null {
  try {
    return window.localStorage.getItem(LAST_JOB_KEY);
  } catch {
    return null;
  }
}

function rememberJob(id: string | null) {
  try {
    if (id) window.localStorage.setItem(LAST_JOB_KEY, id);
    else window.localStorage.removeItem(LAST_JOB_KEY);
  } catch {
    // 隐私模式禁用存储时忽略。
  }
}

function stageOf(job: Job): Stage | null {
  return job.status === "queued" || job.status === "done" || job.status === "error"
    ? null
    : job.status;
}

export default function App() {
  const { message } = AntApp.useApp();
  const [mode, setMode] = useState<Mode>("file");
  const [stageState, setStageState] = useState<StageState>({ kind: "ready" });
  const [drawerOpen, setDrawerOpen] = useState(false);

  const [models, setModels] = useState<ModelInfo[]>([]);
  const [defaultFileModelId, setDefaultFileModelId] = useState("");
  const [modelsError, setModelsError] = useState<string | null>(null);
  const [compute, setCompute] = useState("CPU");

  const [prefs, setPrefs] = useState<UserPrefs>(loadStoredPrefs);
  const [file, setFile] = useState<File | null>(null);
  const [windowDragging, setWindowDragging] = useState(false);

  // 实时模型独立前置下载状态（浏览器共享音频需点击同步触发，不能在点收音后再异步下载）。
  const [liveDl, setLiveDl] = useState<{
    active: boolean;
    percent: number;
    detail: string;
    error?: string;
    errorDetail?: string;
  }>({ active: false, percent: 0, detail: "" });

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const wsRef = useRef<WsHandle | null>(null);
  const liveDlWsRef = useRef<WsHandle | null>(null);
  const liveRef = useRef<LiveHandle | null>(null);
  const pollRef = useRef<number | null>(null);
  const runIdRef = useRef(0);
  const dragDepthRef = useRef(0);

  const isBusy =
    stageState.kind === "downloading" ||
    stageState.kind === "transcribing" ||
    stageState.kind === "live_active" ||
    liveDl.active;

  const stopPolling = useCallback(() => {
    if (pollRef.current !== null) {
      window.clearInterval(pollRef.current);
      pollRef.current = null;
    }
  }, []);

  useEffect(() => {
    return () => {
      wsRef.current?.close();
      liveDlWsRef.current?.close();
      liveRef.current?.close();
      stopPolling();
    };
  }, [stopPolling]);

  const loadModels = useCallback(async () => {
    setModelsError(null);
    try {
      const res = await getModels();
      setModels(res.models);
      setDefaultFileModelId(res.default_id);
      if (res.compute) setCompute(res.compute);
      setPrefs((prev) => {
        const validFileModel = res.models.some((m) => !m.streaming && m.id === prev.fileModelId);
        const nextModelId = validFileModel ? prev.fileModelId : res.default_id;
        const selected = res.models.find((m) => m.id === nextModelId);
        const nextDiar = prev.diarization && Boolean(selected?.diarization);
        if (nextModelId === prev.fileModelId && nextDiar === prev.diarization) return prev;
        const next = { ...prev, fileModelId: nextModelId, diarization: nextDiar };
        saveStoredPrefs(next);
        return next;
      });
    } catch (e) {
      setModelsError(
        e instanceof SubtitleApiError ? e.message : "连不上本地服务，后台可能尚未启动。",
      );
    }
  }, []);

  useEffect(() => void loadModels(), [loadModels]);

  const updatePrefs = useCallback((patch: Partial<UserPrefs>) => {
    setPrefs((prev) => {
      const next = { ...prev, ...patch };
      saveStoredPrefs(next);
      return next;
    });
  }, []);

  const activeFileModelId = prefs.fileModelId || defaultFileModelId;
  const activeFileModel = useMemo(
    () => models.find((m) => !m.streaming && m.id === activeFileModelId),
    [models, activeFileModelId],
  );
  const liveModel = useMemo(() => models.find((m) => m.streaming), [models]);

  const hasCustomPrefs = useMemo(() => {
    const modelChanged = Boolean(
      defaultFileModelId && activeFileModelId && activeFileModelId !== defaultFileModelId,
    );
    return (
      prefs.language !== DEFAULT_PREFS.language ||
      modelChanged ||
      prefs.diarization !== DEFAULT_PREFS.diarization ||
      prefs.hotwords.trim() !== "" ||
      prefs.maxChars !== DEFAULT_PREFS.maxChars ||
      prefs.pauseMs !== DEFAULT_PREFS.pauseMs ||
      prefs.itn !== DEFAULT_PREFS.itn ||
      prefs.punctuation !== DEFAULT_PREFS.punctuation
    );
  }, [activeFileModelId, defaultFileModelId, prefs]);

  const paramSummary = useMemo(() => {
    const parts: string[] = [
      prefs.language === "auto" ? "自动语言" : languageLabel(prefs.language),
      shortModelName(activeFileModel),
    ];
    if (prefs.diarization && activeFileModel?.diarization) parts.push("区分说话人");
    if (prefs.maxChars !== DEFAULT_PREFS.maxChars) {
      parts.push(prefs.maxChars === 0 ? "不限行宽" : `每行 ${prefs.maxChars} 字`);
    }
    if (prefs.pauseMs > 0) parts.push(`停顿 ${prefs.pauseMs}ms`);
    if (prefs.punctuation !== "auto") {
      parts.push(prefs.punctuation === "on" ? "强加标点" : "无标点");
    }
    if (!prefs.itn) parts.push("保留中文数字");
    return parts.join(" · ");
  }, [activeFileModel, prefs]);

  // 刷新后轮询恢复中的后台任务。
  const pollJob = useCallback(
    (jobId: string, myRun: number) => {
      stopPolling();
      pollRef.current = window.setInterval(() => {
        void (async () => {
          try {
            const current = await getJob(jobId);
            if (runIdRef.current !== myRun) return;
            if (current.status === "done") {
              stopPolling();
              rememberJob(current.id);
              setStageState({ kind: "done", job: current, restored: true });
              void loadModels();
            } else if (current.status === "error") {
              stopPolling();
              rememberJob(null);
              if (current.error?.code === "cancelled") {
                setStageState({ kind: "ready" });
              } else {
                setStageState({
                  kind: "error",
                  filename: current.filename,
                  message: current.error?.message || "转写未完成",
                  detail: current.error?.detail,
                });
              }
            } else {
              setStageState({
                kind: "transcribing",
                job: current,
                stage: stageOf(current),
                percent: current.percent,
                fetchingModel: false,
              });
            }
          } catch {
            if (runIdRef.current !== myRun) return;
            stopPolling();
            setStageState({
              kind: "error",
              filename: "",
              message: "连不上后台服务，转写中断。",
            });
          }
        })();
      }, 2000);
    },
    [loadModels, stopPolling],
  );

  // 启动时恢复上次完成或仍在运行中的任务。
  useEffect(() => {
    const id = storedJobId();
    if (!id) return;
    let alive = true;
    const myRun = ++runIdRef.current;
    void (async () => {
      try {
        const saved = await getJob(id);
        if (!alive || runIdRef.current !== myRun) return;
        const isLive = Boolean(saved.source && saved.source !== "file");
        setMode(isLive ? "live" : "file");
        if (saved.status === "done") {
          setStageState({ kind: "done", job: saved, restored: true });
          return;
        }
        if (saved.status === "error") {
          if (isLive && saved.segments.length > 0) {
            setStageState({
              kind: "done",
              job: { ...saved, status: "done" },
              restored: true,
              notice: saved.error?.message ?? "上次实时转写已结束，已有字幕可导出。",
              noticeDetail: saved.error?.detail,
            });
            return;
          }
          rememberJob(null);
          return;
        }
        setStageState({
          kind: "transcribing",
          job: saved,
          stage: stageOf(saved),
          percent: saved.percent,
          fetchingModel: false,
        });
        pollJob(saved.id, myRun);
      } catch {
        if (alive) rememberJob(null);
      }
    })();
    return () => {
      alive = false;
      stopPolling();
    };
  }, [pollJob, stopPolling]);

  // 任务或收音运行中拦截误关页。
  useEffect(() => {
    if (!isBusy) return;
    const warn = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = "";
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [isBusy]);

  const submitJob = useCallback(
    async (picked: File, myRun: number, modelIdToUse: string, fetchingModel: boolean) => {
      const supportsHotwords = /contextual/.test(modelIdToUse);
      const modelMeta = models.find((m) => m.id === modelIdToUse);
      const diar = prefs.diarization && Boolean(modelMeta?.diarization);
      // onnx 后端 DirectML 实测更慢，前端恒传 false；完整版由后端 torch_device() 自动决策。
      const useGpu = false;

      const placeholderJob: Job = {
        id: "",
        filename: picked.name,
        status: "queued",
        percent: 0,
        options: {
          model_id: modelIdToUse,
          language: prefs.language,
          diarization: diar,
          hotwords: supportsHotwords ? prefs.hotwords.trim() : "",
          use_gpu: useGpu,
          max_chars: prefs.maxChars,
          pause_ms: prefs.pauseMs,
          itn: prefs.itn,
          punctuation: prefs.punctuation,
        },
        segments: [],
        created_at: new Date().toISOString(),
      };

      setStageState({
        kind: "transcribing",
        job: placeholderJob,
        stage: null,
        percent: 0,
        fetchingModel,
      });

      try {
        const { job_id } = await createJob(picked, {
          modelId: modelIdToUse,
          language: prefs.language,
          diarization: diar,
          hotwords: supportsHotwords ? prefs.hotwords.trim() : "",
          useGpu,
          maxChars: prefs.maxChars,
          pauseMs: prefs.pauseMs,
          itn: prefs.itn,
          punctuation: prefs.punctuation,
        });
        if (runIdRef.current !== myRun) {
          void cancelJob(job_id).catch(() => {});
          return;
        }
        rememberJob(job_id);
        const liveJob = { ...placeholderJob, id: job_id };
        setStageState({
          kind: "transcribing",
          job: liveJob,
          stage: null,
          percent: 0,
          fetchingModel,
        });

        wsRef.current?.close();
        let settled = false;
        wsRef.current = subscribeJob(job_id, {
          onEvent: (ev) => {
            if (runIdRef.current !== myRun) return;
            if (ev.type === "progress") {
              setStageState((prev) =>
                prev.kind === "transcribing"
                  ? { ...prev, stage: ev.stage, percent: ev.percent }
                  : prev,
              );
            } else if (ev.type === "done") {
              settled = true;
              rememberJob(ev.job.id);
              setStageState({ kind: "done", job: ev.job, restored: false });
              void loadModels();
              wsRef.current?.close();
              wsRef.current = null;
            } else if (ev.type === "error") {
              settled = true;
              rememberJob(null);
              wsRef.current?.close();
              wsRef.current = null;
              if (ev.code === "cancelled") {
                setStageState({ kind: "ready" });
              } else {
                setStageState({
                  kind: "error",
                  filename: picked.name,
                  message: ev.message || "转写未完成",
                  detail: ev.detail,
                });
              }
            }
          },
          onError: () => {
            if (runIdRef.current !== myRun || settled) return;
            settled = true;
            setStageState({
              kind: "error",
              filename: picked.name,
              message: "连不上后台服务，转写中断。",
            });
          },
          onClose: () => {
            if (runIdRef.current !== myRun || settled) return;
            setStageState({
              kind: "error",
              filename: picked.name,
              message: "与后台连接断开，请点击重试。",
            });
          },
        });
      } catch (e) {
        if (runIdRef.current !== myRun) return;
        rememberJob(null);
        setStageState({
          kind: "error",
          filename: picked.name,
          message: e instanceof SubtitleApiError ? e.message : "任务发送失败，请重试。",
          detail: e instanceof SubtitleApiError ? e.detail : undefined,
        });
      }
    },
    [loadModels, models, prefs],
  );

  // 拖入/选完文件即开始转写；模型未下载时自动串联下载 -> 转写。
  const runFile = useCallback(
    async (picked: File) => {
      if (isBusy) return;
      stopPolling();
      wsRef.current?.close();
      wsRef.current = null;
      const myRun = ++runIdRef.current;

      setMode("file");
      setFile(picked);
      rememberJob(null);

      const targetModelId = activeFileModelId;
      const targetModel = models.find((m) => !m.streaming && m.id === targetModelId);

      if (targetModel && !targetModel.downloaded) {
        setStageState({
          kind: "downloading",
          filename: picked.name,
          modelName: shortModelName(targetModel),
          percent: 0,
          detail: `约 ${formatSize(targetModel.size_mb)}`,
        });

        let settled = false;
        wsRef.current = subscribeModelDownload(targetModel.id, {
          onEvent: (ev) => {
            if (runIdRef.current !== myRun) return;
            if (ev.type === "download") {
              setStageState((prev) =>
                prev.kind === "downloading"
                  ? {
                      ...prev,
                      percent: ev.percent,
                      detail: `${ev.downloaded_mb.toFixed(0)} / ${ev.total_mb.toFixed(0)} MB`,
                    }
                  : prev,
              );
            } else if (ev.type === "done") {
              settled = true;
              wsRef.current?.close();
              wsRef.current = null;
              void loadModels();
              void submitJob(picked, myRun, targetModel.id, false);
            } else if (ev.type === "error") {
              settled = true;
              wsRef.current?.close();
              wsRef.current = null;
              setStageState({
                kind: "error",
                filename: picked.name,
                message: "模型下载失败，首次使用需要联网，请检查网络后重试。",
                detail: ev.detail,
              });
            }
          },
          onError: () => {
            if (runIdRef.current !== myRun || settled) return;
            settled = true;
            setStageState({
              kind: "error",
              filename: picked.name,
              message: "连不上后台，模型下载中断。",
            });
          },
          onClose: () => {
            if (runIdRef.current !== myRun || settled) return;
            setStageState({
              kind: "error",
              filename: picked.name,
              message: "下载连接断开，请点击重试。",
            });
          },
        });

        try {
          await downloadModel(targetModel.id);
        } catch (e) {
          if (runIdRef.current !== myRun) return;
          settled = true;
          wsRef.current?.close();
          wsRef.current = null;
          setStageState({
            kind: "error",
            filename: picked.name,
            message: e instanceof SubtitleApiError ? e.message : "下载请求发送失败。",
            detail: e instanceof SubtitleApiError ? e.detail : undefined,
          });
        }
        return;
      }

      void submitJob(picked, myRun, targetModelId, false);
    },
    [activeFileModelId, isBusy, loadModels, models, stopPolling, submitJob],
  );

  // 全窗拖放监听：页面任意位置拖入音视频即可直接开转。
  useEffect(() => {
    const hasFiles = (e: DragEvent) =>
      Array.from(e.dataTransfer?.types ?? []).includes("Files");

    const onDragEnter = (e: DragEvent) => {
      if (isBusy || !hasFiles(e)) return;
      e.preventDefault();
      dragDepthRef.current += 1;
      setWindowDragging(true);
    };
    const onDragOver = (e: DragEvent) => {
      if (isBusy || !hasFiles(e)) return;
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = "copy";
    };
    const onDragLeave = (e: DragEvent) => {
      if (!hasFiles(e)) return;
      dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
      if (dragDepthRef.current === 0) setWindowDragging(false);
    };
    const onDrop = (e: DragEvent) => {
      dragDepthRef.current = 0;
      setWindowDragging(false);
      if (isBusy || !hasFiles(e)) return;
      e.preventDefault();
      const dropped = e.dataTransfer?.files?.[0];
      if (dropped) void runFile(dropped);
    };

    window.addEventListener("dragenter", onDragEnter);
    window.addEventListener("dragover", onDragOver);
    window.addEventListener("dragleave", onDragLeave);
    window.addEventListener("drop", onDrop);
    return () => {
      window.removeEventListener("dragenter", onDragEnter);
      window.removeEventListener("dragover", onDragOver);
      window.removeEventListener("dragleave", onDragLeave);
      window.removeEventListener("drop", onDrop);
    };
  }, [isBusy, runFile]);

  const openFilePicker = useCallback(() => {
    if (!isBusy) fileInputRef.current?.click();
  }, [isBusy]);

  const cancelActive = useCallback(async () => {
    runIdRef.current += 1;
    stopPolling();
    wsRef.current?.close();
    wsRef.current = null;
    const jobId = stageState.kind === "transcribing" ? stageState.job.id : null;
    rememberJob(null);
    setStageState({ kind: "ready" });
    message.info("已取消");
    if (jobId) {
      try {
        await cancelJob(jobId);
      } catch {
        // 尽力通知后端取消。
      }
    }
  }, [message, stageState, stopPolling]);

  // 实时模型下载（State 3A 未就位时）。
  const startLiveModelDownload = useCallback(async () => {
    if (!liveModel || liveDl.active) return;
    setLiveDl({ active: true, percent: 0, detail: `约 ${formatSize(liveModel.size_mb)}` });
    let settled = false;
    liveDlWsRef.current?.close();
    liveDlWsRef.current = subscribeModelDownload(liveModel.id, {
      onEvent: (ev) => {
        if (ev.type === "download") {
          setLiveDl({
            active: true,
            percent: ev.percent,
            detail: `${ev.downloaded_mb.toFixed(0)} / ${ev.total_mb.toFixed(0)} MB`,
          });
        } else if (ev.type === "done") {
          settled = true;
          liveDlWsRef.current?.close();
          liveDlWsRef.current = null;
          setLiveDl({ active: false, percent: 100, detail: "" });
          message.success("中文实时模型已就绪");
          void loadModels();
        } else if (ev.type === "error") {
          settled = true;
          setLiveDl({
            active: false,
            percent: 0,
            detail: "",
            error: "下载失败，请检查网络后重试。",
            errorDetail: ev.detail,
          });
        }
      },
      onError: () => {
        settled = true;
        setLiveDl({ active: false, percent: 0, detail: "", error: "连不上后台，下载中断。" });
      },
      onClose: () => {
        if (!settled) {
          setLiveDl({ active: false, percent: 0, detail: "", error: "下载连接断开，请重试。" });
        }
      },
    });
    try {
      await downloadModel(liveModel.id);
    } catch (e) {
      settled = true;
      liveDlWsRef.current?.close();
      liveDlWsRef.current = null;
      setLiveDl({
        active: false,
        percent: 0,
        detail: "",
        error: e instanceof SubtitleApiError ? e.message : "下载请求发送失败。",
        errorDetail: e instanceof SubtitleApiError ? e.detail : undefined,
      });
    }
  }, [liveDl.active, liveModel, loadModels, message]);

  // 必须在点击事件同步触发，满足浏览器 getDisplayMedia 用户手势约束。
  const launchLive = (source: LiveSource) => {
    if (isBusy || !liveModel || !liveModel.downloaded) return;
    stopPolling();
    wsRef.current?.close();
    wsRef.current = null;
    setFile(null);
    rememberJob(null);
    setStageState({ kind: "live_active", source, liveStatus: "starting", job: null });

    liveRef.current?.close();
    liveRef.current = startLive(
      source,
      {
        modelId: liveModel.id,
        language: "zh",
        hotwords: "",
        maxChars: prefs.maxChars,
        pauseMs: 0,
        itn: false,
        punctuation: "off",
        useGpu: false,
        diarization: false,
      },
      {
        onCreated: (created) => {
          rememberJob(created.id);
          setStageState((prev) =>
            prev.kind === "live_active" ? { ...prev, job: created } : prev,
          );
        },
        onRecording: () => {
          setStageState((prev) =>
            prev.kind === "live_active" ? { ...prev, liveStatus: "recording" } : prev,
          );
        },
        onStopping: () => {
          setStageState((prev) =>
            prev.kind === "live_active" ? { ...prev, liveStatus: "stopping" } : prev,
          );
        },
        onChunk: (replaceFrom, segments) => {
          setStageState((prev) => {
            if (prev.kind !== "live_active" || !prev.job) return prev;
            return {
              ...prev,
              job: {
                ...prev.job,
                segments: [...prev.job.segments.slice(0, replaceFrom), ...segments],
              },
            };
          });
        },
        onDone: (done) => {
          liveRef.current = null;
          rememberJob(done.id);
          setStageState({ kind: "done", job: done, restored: false });
        },
        onNotice: (notice) => {
          message.warning(notice);
        },
        onError: (errMsg, detail) => {
          liveRef.current = null;
          setStageState((prev) => {
            if (prev.kind === "live_active" && prev.job && prev.job.segments.length > 0) {
              return {
                kind: "done",
                job: { ...prev.job, status: "done" },
                restored: false,
                notice: errMsg,
                noticeDetail: detail,
              };
            }
            return {
              kind: "error",
              filename: source === "microphone" ? "麦克风实时收音" : "电脑声音实时收音",
              message: errMsg,
              detail,
            };
          });
        },
      },
    );
  };

  const switchMode = (nextMode: Mode) => {
    if (isBusy || nextMode === mode) return;
    setMode(nextMode);
    if (stageState.kind !== "ready") {
      setStageState({ kind: "ready" });
      rememberJob(null);
    }
  };

  const onShutdown = useCallback(async () => {
    liveRef.current?.close();
    wsRef.current?.close();
    try {
      await shutdown();
      message.info("服务已停止，可以关闭此页面");
    } catch {
      // 进程可能在响应前退出。
    }
  }, [message]);

  const resetToReady = useCallback(() => {
    rememberJob(null);
    setStageState({ kind: "ready" });
  }, []);

  const doneSummary = useMemo(() => {
    if (stageState.kind !== "done") return paramSummary;
    const { job } = stageState;
    if (job.source && job.source !== "file") {
      return `中文实时字幕 · 每行 ${job.options.max_chars ?? 30} 字`;
    }
    const usedModel = models.find((m) => m.id === job.options.model_id);
    const parts = [
      job.options.language === "auto"
        ? "自动语言"
        : languageLabel(job.options.language as Language),
      shortModelName(usedModel),
      job.options.max_chars === 0 ? "不限行宽" : `每行 ${job.options.max_chars ?? 30} 字`,
    ];
    if (job.options.diarization) parts.push("区分说话人");
    return parts.join(" · ");
  }, [models, paramSummary, stageState]);

  const canRerun =
    mode === "file" &&
    Boolean(file) &&
    (stageState.kind === "done" || stageState.kind === "error");

  const activeStageIndex =
    stageState.kind === "transcribing" && stageState.stage
      ? STAGE_FLOW.indexOf(stageState.stage)
      : -1;

  return (
    <div className="app-shell">
      <input
        ref={fileInputRef}
        type="file"
        accept={ACCEPT_MEDIA}
        style={{ display: "none" }}
        onChange={(e) => {
          const picked = e.currentTarget.files?.[0] ?? null;
          e.currentTarget.value = "";
          if (picked) void runFile(picked);
        }}
      />

      {windowDragging && (
        <div className="window-drag-veil" aria-live="polite">
          <div>松开文件，立即生成字幕</div>
          <span>支持 MP4 · MKV · MOV · MP3 · WAV 等常见音视频</span>
        </div>
      )}

      {/* 全局顶栏：仅 3 个锚点 */}
      <header className="top-rail">
        <span className="brand-mark">
          <span className="brand-badge" aria-hidden="true">
            <svg width="14" height="14" viewBox="0 0 16 16" fill="none">
              <path d="M2.5 6.5v3M5.5 4v8M8.5 2.5v11M11.5 5v6M14 7v2" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
            </svg>
          </span>
          funasr-subtitle
        </span>

        <div className="mode-switch">
          <Segmented
            aria-label="工作模式"
            disabled={isBusy}
            value={mode}
            onChange={(v) => switchMode(v as Mode)}
            options={[
              { label: "转写文件", value: "file" },
              { label: "实时字幕", value: "live" },
            ]}
          />
        </div>

        <div className="rail-actions">
          <Tooltip title="转写参数">
            <button
              type="button"
              className="rail-icon-btn"
              aria-label="转写参数"
              onClick={() => setDrawerOpen(true)}
            >
              <SlidersOutlined />
              {hasCustomPrefs && mode === "file" && <span className="pref-dot" />}
            </button>
          </Tooltip>

          <Popconfirm
            title="停止本地服务？"
            description={
              stageState.kind === "done"
                ? "停止后会清除当前页面字幕，请先导出。"
                : "正在运行的任务会被中断，之后可关闭页面。"
            }
            okText="停止服务"
            cancelText="取消"
            okButtonProps={{ danger: true, variant: "outlined" }}
            onConfirm={onShutdown}
          >
            <Tooltip title="停止本地服务">
              <button
                type="button"
                className="rail-icon-btn is-danger"
                aria-label="停止本地服务"
              >
                <PoweroffOutlined />
              </button>
            </Tooltip>
          </Popconfirm>
        </div>
      </header>

      {/* 独占主舞台 */}
      <main className="stage-main">
        {modelsError && stageState.kind === "ready" ? (
          <div className="stage-centered">
            <div className="focus-panel">
              <Alert
                type="error"
                showIcon
                message={modelsError}
                action={
                  <Button
                    size="small"
                    icon={<ReloadOutlined />}
                    onClick={() => void loadModels()}
                  >
                    重试
                  </Button>
                }
              />
            </div>
          </div>
        ) : stageState.kind === "downloading" ? (
          <div className="stage-centered">
            <section className="focus-panel" aria-live="polite">
              <div className="focus-filename mono" title={stageState.filename}>
                {stageState.filename}
              </div>
              <div className="focus-heading">
                <h2>首次下载模型 · {stageState.modelName}</h2>
                <span className="focus-percent mono">{Math.round(stageState.percent)}%</span>
              </div>
              <Progress
                percent={Math.round(stageState.percent)}
                showInfo={false}
                strokeColor={STUDIO.accent}
                status="active"
              />
              <div className="focus-footer">
                <span className="drawer-hint mono">
                  {stageState.detail} · 下载完成后自动转写
                </span>
                <Button size="small" onClick={() => void cancelActive()}>
                  取消
                </Button>
              </div>
            </section>
          </div>
        ) : stageState.kind === "transcribing" ? (
          <div className="stage-centered">
            <section className="focus-panel" aria-live="polite">
              <div className="focus-filename mono" title={stageState.job.filename}>
                {stageState.job.filename}
              </div>
              <div className="focus-heading">
                <h2>{stageState.stage ? STAGE_LABELS[stageState.stage] : "准备中"}</h2>
                <span className="focus-percent mono">{Math.round(stageState.percent)}%</span>
              </div>
              <Progress
                percent={Math.round(stageState.percent)}
                showInfo={false}
                strokeColor={{ from: STUDIO.accent, to: STUDIO.accentSoft }}
                status="active"
              />
              <div className="pipeline-track" aria-label="转写阶段">
                {STAGE_FLOW.map((step, idx) => {
                  const done = activeStageIndex > idx;
                  const active = activeStageIndex === idx;
                  return (
                    <span
                      key={step}
                      className={`pipeline-step${done ? " is-done" : ""}${active ? " is-active" : ""}`}
                    >
                      <span className="pipeline-dot" />
                      {STAGE_LABELS[step]}
                    </span>
                  );
                })}
              </div>
              <div className="focus-footer">
                <span className="drawer-hint">
                  {stageState.fetchingModel
                    ? "正在准备模型权重，首段耗时稍长…"
                    : "纯本地离线处理"}
                </span>
                <Button size="small" onClick={() => void cancelActive()}>
                  取消
                </Button>
              </div>
            </section>
          </div>
        ) : stageState.kind === "error" ? (
          <div className="stage-centered">
            <section className="focus-panel" role="alert">
              {stageState.filename && (
                <div className="focus-filename mono">{stageState.filename}</div>
              )}
              <div className="focus-heading">
                <h2>转写未能完成</h2>
              </div>
              <span style={{ color: STUDIO.textDim, fontSize: 14, lineHeight: 1.6 }}>
                {stageState.message}
              </span>
              {stageState.detail && (
                <details className="error-details">
                  <summary>查看详情</summary>
                  <pre className="mono">{stageState.detail}</pre>
                </details>
              )}
              <Flex gap={10} wrap>
                {mode === "file" && file && (
                  <Button
                    color="primary"
                    variant="solid"
                    icon={<ReloadOutlined />}
                    onClick={() => void runFile(file)}
                  >
                    重试
                  </Button>
                )}
                {mode === "file" ? (
                  <Button onClick={openFilePicker}>换个文件</Button>
                ) : (
                  <Button onClick={resetToReady}>返回实时字幕</Button>
                )}
              </Flex>
            </section>
          </div>
        ) : stageState.kind === "live_active" ? (
          <LiveCaptions
            segments={stageState.job?.segments ?? []}
            active={stageState.liveStatus === "recording"}
            stopping={stageState.liveStatus === "stopping"}
            status={
              stageState.liveStatus === "starting"
                ? "正在准备收音与加载模型…"
                : stageState.liveStatus === "stopping"
                  ? "正在补完尾字…"
                  : `正在收音 · ${stageState.source === "microphone" ? "麦克风" : "电脑声音"}`
            }
            onStop={() => liveRef.current?.stop()}
          />
        ) : stageState.kind === "done" ? (
          <TranscriptStage
            job={stageState.job}
            restored={stageState.restored}
            file={file}
            notice={stageState.notice}
            noticeDetail={stageState.noticeDetail}
            paramSummary={doneSummary}
            onOpenSettings={() => setDrawerOpen(true)}
            onNewTask={mode === "file" ? openFilePicker : resetToReady}
          />
        ) : mode === "file" ? (
          /* State 0：就绪画布 */
          <div className="stage-centered">
            <div className="drop-shell">
              <button
                type="button"
                className={`drop-canvas${windowDragging ? " is-dragging" : ""}`}
                onClick={openFilePicker}
              >
                <span className="drop-glyph" aria-hidden="true">
                  <svg width="26" height="26" viewBox="0 0 24 24" fill="none">
                    <path d="M4 10v4M8 7v10M12 4v16M16 7v10M20 10v4" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
                  </svg>
                </span>
                <h1 className="drop-title">拖入音视频，立即生成字幕</h1>
                <p className="drop-subtitle">点击选择本地文件，纯离线不上传</p>
                <div className="drop-format-chips" aria-label="支持常见音视频格式">
                  <span className="format-chip">MP4</span>
                  <span className="format-chip">MKV</span>
                  <span className="format-chip">MOV</span>
                  <span className="format-chip">MP3</span>
                  <span className="format-chip">WAV</span>
                </div>
              </button>
            </div>

            <button
              type="button"
              className="param-pill"
              onClick={() => setDrawerOpen(true)}
            >
              <span>{paramSummary}</span>
              <span className="param-pill-action">调整参数 ▾</span>
            </button>

            {activeFileModel && !activeFileModel.downloaded && (
              <p className="first-run-hint">
                首次使用将自动联网下载模型（约 {formatSize(activeFileModel.size_mb)}），之后完全离线
              </p>
            )}
          </div>
        ) : (
          /* State 3A：实时字幕待命 */
          <div className="stage-centered">
            {liveModel && !liveModel.downloaded ? (
              <section className="focus-panel">
                <div className="focus-heading">
                  <h2>先下载中文实时模型</h2>
                  <span className="drawer-hint mono">约 {formatSize(liveModel.size_mb)}</span>
                </div>
                <span className="drawer-hint">
                  实时字幕使用独立的流式中文模型，首次下载后即可离线实时转写。
                </span>
                {liveDl.active && (
                  <div>
                    <Progress
                      percent={Math.round(liveDl.percent)}
                      strokeColor={STUDIO.accent}
                      status="active"
                    />
                    <span className="drawer-hint mono">{liveDl.detail}</span>
                  </div>
                )}
                {liveDl.error && (
                  <Alert
                    type="error"
                    showIcon
                    message={liveDl.error}
                    description={
                      liveDl.errorDetail ? (
                        <details className="error-details">
                          <summary>查看详情</summary>
                          <pre className="mono">{liveDl.errorDetail}</pre>
                        </details>
                      ) : undefined
                    }
                  />
                )}
                <div>
                  <Button
                    color="primary"
                    variant="solid"
                    icon={<CloudDownloadOutlined />}
                    loading={liveDl.active}
                    onClick={() => void startLiveModelDownload()}
                  >
                    {liveDl.active ? "正在下载…" : "下载实时模型"}
                  </Button>
                </div>
              </section>
            ) : (
              <>
                <div className="live-launch-grid">
                  <button
                    type="button"
                    className="live-launch-card"
                    disabled={!liveModel}
                    onClick={() => launchLive("microphone")}
                  >
                    <span className="live-launch-icon" aria-hidden="true">
                      <AudioOutlined />
                    </span>
                    <span className="live-launch-title">麦克风收音</span>
                    <span className="live-launch-desc">
                      收录线下课堂、口述或现场声音，边说边出字
                    </span>
                  </button>

                  <button
                    type="button"
                    className="live-launch-card"
                    disabled={!liveModel}
                    onClick={() => launchLive("system")}
                  >
                    <span className="live-launch-icon" aria-hidden="true">
                      <DesktopOutlined />
                    </span>
                    <span className="live-launch-title">电脑声音收音</span>
                    <span className="live-launch-desc">
                      共享网课标签页或屏幕音频，推荐 Chrome 或 Edge
                    </span>
                  </button>
                </div>
                <span className="drawer-hint">
                  中文实时识别 · 仅本机处理 · 录音不保存 · 停止后可直接导出
                </span>
              </>
            )}
          </div>
        )}
      </main>

      <SettingsDrawer
        open={drawerOpen}
        onClose={() => setDrawerOpen(false)}
        mode={mode}
        models={models}
        defaultFileModelId={defaultFileModelId}
        prefs={prefs}
        onChangePrefs={updatePrefs}
        compute={compute}
        running={isBusy}
        canRerun={canRerun}
        onRerun={() => {
          if (file) void runFile(file);
        }}
        onModelsChanged={() => void loadModels()}
      />
    </div>
  );
}
