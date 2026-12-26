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
  exportBatch,
  getJob,
  getModels,
  shutdown,
  subscribeJob,
  subscribeModelDownload,
  SubtitleApiError,
  triggerBlobDownload,
  type WsHandle,
} from "./api";
import {
  exportableJobIds,
  isItemActive,
  isItemPending,
  loadStoredJobIds,
  makeQueueItems,
  nextWaitingItem,
  resolveSelectedUid,
  saveStoredJobIds,
  type QueueItem,
} from "./batch";
import BatchStage from "./components/BatchStage";
import QueueStatusPanel, { type ModelDownloadBanner } from "./components/QueueStatusPanel";
import SettingsDrawer, {
  DEFAULT_PREFS,
  loadStoredPrefs,
  saveStoredPrefs,
  type UserPrefs,
} from "./components/SettingsDrawer";
import TranscriptStage from "./components/TranscriptStage";
import { formatSize, languageLabel, shortModelName } from "./format";
import { startLive, type LiveHandle, type LiveSource } from "./live";
import LiveCaptions from "./LiveCaptions";
import { STUDIO } from "./theme";
import type { ExportFormat, Job, Language, ModelInfo, Stage } from "./types";

const ACCEPT_MEDIA = [
  "audio/*",
  "video/*",
  ".mp3", ".m4a", ".aac", ".wav", ".flac", ".ogg", ".oga", ".opus", ".wma",
  ".aiff", ".aif", ".alac", ".ape", ".wv", ".amr", ".ac3", ".mka", ".caf", ".dts",
  ".mp4", ".m4v", ".mkv", ".mov", ".avi", ".wmv", ".flv", ".webm", ".ts", ".m2ts",
  ".mts", ".vob", ".mpg", ".mpeg", ".3gp", ".3g2", ".ogv", ".rmvb", ".asf", ".f4v",
].join(",");

const MAX_POLL_FAILURES = 3;

type Mode = "file" | "live";

type LiveStageState =
  | { kind: "ready" }
  | {
      kind: "live_active";
      source: LiveSource;
      liveStatus: "starting" | "recording" | "stopping";
      job: Job | null;
      notice?: string;
    }
  | { kind: "done"; job: Job; restored: boolean; notice?: string; noticeDetail?: string }
  | { kind: "error"; filename: string; message: string; detail?: string };

function stageOf(job: Job): Stage | null {
  return job.status === "queued" || job.status === "done" || job.status === "error"
    ? null
    : job.status;
}

function safeStorage(): Storage | null {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

export default function App() {
  const { message } = AntApp.useApp();
  const [mode, setMode] = useState<Mode>("file");
  const [drawerOpen, setDrawerOpen] = useState(false);

  const [models, setModels] = useState<ModelInfo[]>([]);
  const [defaultFileModelId, setDefaultFileModelId] = useState("");
  const [modelsError, setModelsError] = useState<string | null>(null);
  const [compute, setCompute] = useState("CPU");
  const [prefs, setPrefs] = useState<UserPrefs>(loadStoredPrefs);

  // 文件转写队列（1 个时走单文件专注界面，>=2 个时自动进入批量工作台）。
  const [queue, setQueue] = useState<QueueItem[]>([]);
  const [selectedUid, setSelectedUid] = useState<string | null>(null);
  const [modelDl, setModelDl] = useState<ModelDownloadBanner>({
    active: false,
    modelName: "",
    percent: 0,
    detail: "",
  });
  const [batchExporting, setBatchExporting] = useState(false);

  // 实时字幕独立状态与前置模型下载状态。
  const [liveState, setLiveState] = useState<LiveStageState>({ kind: "ready" });
  const [liveDl, setLiveDl] = useState<{
    active: boolean;
    percent: number;
    detail: string;
    error?: string;
    errorDetail?: string;
  }>({ active: false, percent: 0, detail: "" });

  const [windowDragging, setWindowDragging] = useState(false);

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const pickerModeRef = useRef<"replace" | "append">("replace");
  const wsRef = useRef<WsHandle | null>(null);
  const liveDlWsRef = useRef<WsHandle | null>(null);
  const liveRef = useRef<LiveHandle | null>(null);
  const uploadAbortRef = useRef<AbortController | null>(null);
  const pollRef = useRef<number | null>(null);
  const pollTokenRef = useRef(0);
  const runIdRef = useRef(0);
  const activeUidRef = useRef<string | null>(null);
  const queueRef = useRef<QueueItem[]>([]);
  const prevQueueLenRef = useRef(0);
  const uidCounterRef = useRef(0);
  const dragDepthRef = useRef(0);
  const restoredReadyRef = useRef(false);
  const mountedRef = useRef(true);

  queueRef.current = queue;

  const nextUid = useCallback(() => {
    uidCounterRef.current += 1;
    return `q-${Date.now()}-${uidCounterRef.current}`;
  }, []);

  const isFileBusy = useMemo(
    () => modelDl.active || queue.some((item) => isItemPending(item)),
    [modelDl.active, queue],
  );
  const isLiveBusy = liveState.kind === "live_active" || liveDl.active;
  const isBusy = isFileBusy || isLiveBusy;

  const effectiveSelectedUid = useMemo(
    () => resolveSelectedUid(queue, selectedUid),
    [queue, selectedUid],
  );
  const selectedItem = useMemo(
    () => queue.find((item) => item.uid === effectiveSelectedUid) ?? null,
    [queue, effectiveSelectedUid],
  );

  const stopPolling = useCallback(() => {
    pollTokenRef.current += 1;
    if (pollRef.current !== null) {
      window.clearInterval(pollRef.current);
      pollRef.current = null;
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      uploadAbortRef.current?.abort();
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

  const paramSummaryForJob = useCallback(
    (job: Job) => {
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
    },
    [models],
  );

  // 持久化当前批次中已提交到后端的任务 ID，刷新后可恢复结果与在途进度。
  // 仅当文件队列非空或刚从非空被清空时才写存储，避免切到空文件页时误抹掉实时字幕的恢复记录。
  useEffect(() => {
    if (!restoredReadyRef.current) return;
    const prevLen = prevQueueLenRef.current;
    prevQueueLenRef.current = queue.length;
    if (queue.length === 0 && prevLen === 0) return;
    const ids = queue
      .filter((it) => it.jobId && (it.status === "done" || it.status === "transcribing"))
      .map((it) => it.jobId as string);
    saveStoredJobIds(safeStorage(), ids);
  }, [queue]);

  // 刷新后轮询恢复中的后台任务（带 pollToken 守卫，防止已取消项被在途响应覆盖）。
  const pollRestoredJobs = useCallback(
    (jobIds: string[]) => {
      stopPolling();
      if (jobIds.length === 0) return;
      const myPoll = ++pollTokenRef.current;
      const pending = new Set(jobIds);
      const failureCounts = new Map<string, number>();
      pollRef.current = window.setInterval(() => {
        void (async () => {
          if (pollTokenRef.current !== myPoll) return;
          const snapshot = Array.from(pending);
          for (const jid of snapshot) {
            if (pollTokenRef.current !== myPoll) return;
            try {
              const current = await getJob(jid);
              if (pollTokenRef.current !== myPoll) return;
              failureCounts.delete(jid);
              if (current.status === "done") {
                pending.delete(jid);
                setQueue((prev) =>
                  prev.map((it) =>
                    it.jobId === jid && it.status === "transcribing"
                      ? {
                          ...it,
                          status: "done",
                          job: current,
                          stage: null,
                          percent: 100,
                          restored: true,
                        }
                      : it,
                  ),
                );
                void loadModels();
              } else if (current.status === "error") {
                pending.delete(jid);
                if (current.error?.code === "cancelled") {
                  setQueue((prev) =>
                    prev.length <= 1
                      ? []
                      : prev.map((it) =>
                          it.jobId === jid && it.status === "transcribing"
                            ? { ...it, status: "cancelled", stage: null }
                            : it,
                        ),
                  );
                } else {
                  setQueue((prev) =>
                    prev.map((it) =>
                      it.jobId === jid && it.status === "transcribing"
                        ? {
                            ...it,
                            status: "error",
                            stage: null,
                            errorMessage: current.error?.message || "转写未完成",
                            errorDetail: current.error?.detail,
                          }
                        : it,
                    ),
                  );
                }
              } else {
                setQueue((prev) =>
                  prev.map((it) =>
                    it.jobId === jid && it.status === "transcribing"
                      ? {
                          ...it,
                          status: "transcribing",
                          job: current,
                          stage: stageOf(current),
                          percent: current.percent,
                        }
                      : it,
                  ),
                );
              }
            } catch {
              if (pollTokenRef.current !== myPoll) return;
              const failures = (failureCounts.get(jid) ?? 0) + 1;
              failureCounts.set(jid, failures);
              if (failures < MAX_POLL_FAILURES) continue;
              pending.delete(jid);
              setQueue((prev) =>
                prev.map((it) =>
                  it.jobId === jid && it.status === "transcribing"
                    ? {
                        ...it,
                        status: "error",
                        stage: null,
                        errorMessage: "连不上后台服务，转写中断。",
                      }
                    : it,
                ),
              );
            }
          }
          if (pending.size === 0 && pollTokenRef.current === myPoll) stopPolling();
        })();
      }, 2000);
    },
    [loadModels, stopPolling],
  );

  // 启动时恢复上次完成或仍在运行中的任务（兼容单任务与批量任务）。
  useEffect(() => {
    const ids = loadStoredJobIds(safeStorage());
    if (ids.length === 0) {
      restoredReadyRef.current = true;
      return;
    }
    let alive = true;
    void (async () => {
      const results = await Promise.allSettled(ids.map((id) => getJob(id)));
      if (!alive) return;
      // 恢复接口返回前用户已拖入新文件时，不覆盖用户当前队列，也不让 activeUidRef 悬空。
      if (queueRef.current.length > 0) {
        restoredReadyRef.current = true;
        return;
      }
      const loaded: Job[] = [];
      for (const r of results) {
        if (r.status === "fulfilled") loaded.push(r.value);
      }
      if (loaded.length === 0) {
        saveStoredJobIds(safeStorage(), []);
        restoredReadyRef.current = true;
        return;
      }

      if (loaded.length === 1 && loaded[0].source && loaded[0].source !== "file") {
        const saved = loaded[0];
        setMode("live");
        if (saved.status === "done") {
          setLiveState({ kind: "done", job: saved, restored: true });
        } else if (saved.status === "error" && saved.segments.length > 0) {
          setLiveState({
            kind: "done",
            job: { ...saved, status: "done" },
            restored: true,
            notice: saved.error?.message ?? "上次实时转写已结束，已有字幕可导出。",
            noticeDetail: saved.error?.detail,
          });
        } else {
          saveStoredJobIds(safeStorage(), []);
        }
        restoredReadyRef.current = true;
        return;
      }

      const restoredItems: QueueItem[] = [];
      const inflightIds: string[] = [];
      for (const saved of loaded) {
        if (saved.source && saved.source !== "file") continue;
        if (saved.status === "done") {
          restoredItems.push({
            uid: nextUid(),
            file: null,
            filename: saved.filename,
            status: "done",
            jobId: saved.id,
            job: saved,
            stage: null,
            percent: 100,
            restored: true,
          });
        } else if (saved.status === "error") {
          if (saved.error?.code === "cancelled") continue;
          restoredItems.push({
            uid: nextUid(),
            file: null,
            filename: saved.filename,
            status: "error",
            jobId: saved.id,
            job: saved,
            stage: null,
            percent: saved.percent,
            errorMessage: saved.error?.message || "转写未完成",
            errorDetail: saved.error?.detail,
            restored: true,
          });
        } else {
          inflightIds.push(saved.id);
          restoredItems.push({
            uid: nextUid(),
            file: null,
            filename: saved.filename,
            status: "transcribing",
            jobId: saved.id,
            job: saved,
            stage: stageOf(saved),
            percent: saved.percent,
            restored: true,
          });
        }
      }

      if (restoredItems.length > 0) {
        setMode("file");
        setQueue(restoredItems);
        setSelectedUid(restoredItems[0].uid);
        if (inflightIds.length > 0) {
          pollRestoredJobs(inflightIds);
        }
      } else {
        saveStoredJobIds(safeStorage(), []);
      }
      restoredReadyRef.current = true;
    })();
    return () => {
      alive = false;
      stopPolling();
    };
  }, [nextUid, pollRestoredJobs, stopPolling]);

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

  const updateItem = useCallback((uid: string, patch: Partial<QueueItem>) => {
    setQueue((prev) => prev.map((it) => (it.uid === uid ? { ...it, ...patch } : it)));
  }, []);

  // 启动一次模型前置下载（整个批次只下载一次）。
  const startModelDownloadForQueue = useCallback(
    async (targetModel: ModelInfo) => {
      const myRun = ++runIdRef.current;
      wsRef.current?.close();
      wsRef.current = null;

      setModelDl({
        active: true,
        modelName: shortModelName(targetModel),
        percent: 0,
        detail: `约 ${formatSize(targetModel.size_mb)}`,
      });

      const failWaiting = (errMsg: string, detail?: string) => {
        setModelDl({ active: false, modelName: "", percent: 0, detail: "" });
        setQueue((prev) =>
          prev.map((it) =>
            it.status === "waiting"
              ? { ...it, status: "error", errorMessage: errMsg, errorDetail: detail }
              : it,
          ),
        );
      };

      try {
        // 先 POST 重置后端 model_status，再连 WS，避免重试时先收到上次失败的残留 error。
        await downloadModel(targetModel.id);
      } catch (e) {
        if (runIdRef.current !== myRun) return;
        failWaiting(
          e instanceof SubtitleApiError ? e.message : "下载请求发送失败。",
          e instanceof SubtitleApiError ? e.detail : undefined,
        );
        return;
      }
      if (runIdRef.current !== myRun) return;

      let settled = false;
      wsRef.current = subscribeModelDownload(targetModel.id, {
        onEvent: (ev) => {
          if (runIdRef.current !== myRun) return;
          if (ev.type === "download") {
            setModelDl((prev) =>
              prev.active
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
            setModels((prev) =>
              prev.map((m) => (m.id === targetModel.id ? { ...m, downloaded: true } : m)),
            );
            setModelDl({ active: false, modelName: "", percent: 100, detail: "" });
            void loadModels();
          } else if (ev.type === "error") {
            settled = true;
            wsRef.current?.close();
            wsRef.current = null;
            failWaiting("模型下载失败，首次使用需要联网，请检查网络后重试。", ev.detail);
          }
        },
        onError: () => {
          if (runIdRef.current !== myRun || settled) return;
          settled = true;
          failWaiting("连不上后台，模型下载中断。");
        },
        onClose: () => {
          if (runIdRef.current !== myRun || settled) return;
          settled = true;
          failWaiting("下载连接断开，请点击重试。");
        },
      });
    },
    [loadModels],
  );

  // 逐个向后端提交并跟踪单个文件任务（避免多视频同时写入本地临时目录撑爆磁盘）。
  const runQueueItem = useCallback(
    async (item: QueueItem, modelIdToUse: string) => {
      if (!item.file) return;
      activeUidRef.current = item.uid;
      const myRun = ++runIdRef.current;

      const supportsHotwords = /contextual/.test(modelIdToUse);
      const modelMeta = models.find((m) => m.id === modelIdToUse);
      const diar = prefs.diarization && Boolean(modelMeta?.diarization);
      // onnx 后端 DirectML 实测更慢，前端恒传 false；完整版由后端 torch_device() 自动决策。
      const useGpu = false;

      const placeholderJob: Job = {
        id: "",
        filename: item.filename,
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

      updateItem(item.uid, {
        status: "uploading",
        stage: null,
        percent: 0,
        jobId: null,
        job: placeholderJob,
        errorMessage: undefined,
        errorDetail: undefined,
      });

      const abortController = new AbortController();
      uploadAbortRef.current = abortController;

      try {
        const { job_id } = await createJob(
          item.file,
          {
            modelId: modelIdToUse,
            language: prefs.language,
            diarization: diar,
            hotwords: supportsHotwords ? prefs.hotwords.trim() : "",
            useGpu,
            maxChars: prefs.maxChars,
            pauseMs: prefs.pauseMs,
            itn: prefs.itn,
            punctuation: prefs.punctuation,
          },
          abortController.signal,
        );
        if (uploadAbortRef.current === abortController) {
          uploadAbortRef.current = null;
        }

        if (runIdRef.current !== myRun) {
          void cancelJob(job_id).catch(() => {});
          return;
        }

        const liveJob = { ...placeholderJob, id: job_id };
        updateItem(item.uid, {
          status: "transcribing",
          jobId: job_id,
          job: liveJob,
          stage: null,
          percent: 0,
        });

        wsRef.current?.close();
        let settled = false;

        const finishAndRelease = () => {
          settled = true;
          stopPolling();
          wsRef.current?.close();
          wsRef.current = null;
          if (activeUidRef.current === item.uid) {
            activeUidRef.current = null;
          }
        };

        const applyTerminalJob = (latest: Job) => {
          finishAndRelease();
          if (latest.status === "done") {
            updateItem(item.uid, {
              status: "done",
              job: latest,
              stage: null,
              percent: 100,
              restored: false,
            });
            void loadModels();
            return;
          }
          if (latest.error?.code === "cancelled") {
            if (queueRef.current.length <= 1) {
              setQueue([]);
            } else {
              updateItem(item.uid, { status: "cancelled", stage: null });
            }
            return;
          }
          updateItem(item.uid, {
            status: "error",
            stage: null,
            errorMessage: latest.error?.message || "转写未完成",
            errorDetail: latest.error?.detail,
          });
        };

        const pollUntilDone = (initialFailures = 0) => {
          stopPolling();
          const myPoll = ++pollTokenRef.current;
          let consecutiveFailures = initialFailures;
          pollRef.current = window.setInterval(() => {
            void (async () => {
              if (pollTokenRef.current !== myPoll || runIdRef.current !== myRun) return;
              try {
                const latest = await getJob(job_id);
                if (pollTokenRef.current !== myPoll || runIdRef.current !== myRun) return;
                consecutiveFailures = 0;
                if (latest.status === "done" || latest.status === "error") {
                  applyTerminalJob(latest);
                } else {
                  updateItem(item.uid, {
                    stage: stageOf(latest),
                    percent: latest.percent,
                  });
                }
              } catch {
                if (pollTokenRef.current !== myPoll || runIdRef.current !== myRun) return;
                consecutiveFailures += 1;
                if (consecutiveFailures < MAX_POLL_FAILURES) return;
                finishAndRelease();
                updateItem(item.uid, {
                  status: "error",
                  stage: null,
                  errorMessage: "连不上后台服务，转写中断。",
                });
              }
            })();
          }, 1500);
        };

        const recoverAfterDrop = async () => {
          wsRef.current = null;
          try {
            const latest = await getJob(job_id);
            if (runIdRef.current !== myRun) return;
            if (latest.status === "done" || latest.status === "error") {
              applyTerminalJob(latest);
              return;
            }
            // 后台仍在转写：保留占用锁并切到轮询，避免误判失败或提前启动下一个文件。
            updateItem(item.uid, {
              stage: stageOf(latest),
              percent: latest.percent,
            });
            pollUntilDone(0);
            return;
          } catch {
            // 偶发断连先计一次失败并转轮询重试，连续失败达到上限再判中断，避免级联打爆队列。
          }
          if (runIdRef.current !== myRun) return;
          pollUntilDone(1);
        };

        wsRef.current = subscribeJob(job_id, {
          onEvent: (ev) => {
            if (runIdRef.current !== myRun) return;
            if (ev.type === "progress") {
              updateItem(item.uid, { stage: ev.stage, percent: ev.percent });
            } else if (ev.type === "done") {
              finishAndRelease();
              updateItem(item.uid, {
                status: "done",
                job: ev.job,
                stage: null,
                percent: 100,
                restored: false,
              });
              void loadModels();
            } else if (ev.type === "error") {
              finishAndRelease();
              if (ev.code === "cancelled") {
                if (queueRef.current.length <= 1) {
                  setQueue([]);
                } else {
                  updateItem(item.uid, { status: "cancelled", stage: null });
                }
              } else {
                updateItem(item.uid, {
                  status: "error",
                  stage: null,
                  errorMessage: ev.message || "转写未完成",
                  errorDetail: ev.detail,
                });
              }
            }
          },
          // 浏览器在异常断连时会先触发 onerror 再触发 onclose，统一交由 onClose 做状态回查恢复。
          onError: () => {},
          onClose: () => {
            if (runIdRef.current !== myRun || settled) return;
            void recoverAfterDrop();
          },
        });
      } catch (e) {
        if (uploadAbortRef.current === abortController) {
          uploadAbortRef.current = null;
        }
        if (runIdRef.current !== myRun) return;
        if (activeUidRef.current === item.uid) {
          activeUidRef.current = null;
        }
        updateItem(item.uid, {
          status: "error",
          stage: null,
          errorMessage: e instanceof SubtitleApiError ? e.message : "任务发送失败，请重试。",
          errorDetail: e instanceof SubtitleApiError ? e.detail : undefined,
        });
      }
    },
    [loadModels, models, prefs, stopPolling, updateItem],
  );

  // 队列调度器：串行启动下一个等待中的文件（模型未就绪时先统一完成一次下载）。
  useEffect(() => {
    if (mode !== "file" || modelDl.active) return;
    if (models.length === 0 && !modelsError) return;
    if (activeUidRef.current !== null) return;
    if (queue.some((it) => isItemActive(it))) return;

    const next = nextWaitingItem(queue);
    if (!next) return;

    const targetModelId = activeFileModelId;
    const targetModel = models.find((m) => !m.streaming && m.id === targetModelId);
    if (targetModel && !targetModel.downloaded) {
      void startModelDownloadForQueue(targetModel);
      return;
    }

    void runQueueItem(next, targetModelId);
  }, [
    activeFileModelId,
    mode,
    modelDl.active,
    models,
    modelsError,
    queue,
    runQueueItem,
    startModelDownloadForQueue,
  ]);

  const enqueueFiles = useCallback(
    (files: File[], replaceWhenSingleIdle: boolean) => {
      if (files.length === 0 || isLiveBusy) return;
      setMode("file");
      const added = makeQueueItems(files, nextUid);
      const current = queueRef.current;
      const shouldReplace =
        replaceWhenSingleIdle && current.length <= 1 && !isFileBusy;

      if (shouldReplace) {
        stopPolling();
        setQueue(added);
        setSelectedUid(added[0].uid);
      } else {
        setQueue((prev) => [...prev, ...added]);
        if (current.length === 0) {
          setSelectedUid(added[0].uid);
        } else {
          message.info(
            added.length === 1
              ? `已加入队列：${added[0].filename}`
              : `已加入队列：${added.length} 个文件`,
          );
        }
      }
    },
    [isFileBusy, isLiveBusy, message, nextUid, stopPolling],
  );

  // 全窗拖放监听：支持一次拖入多个文件；转写进行中也可继续追加到队列。
  useEffect(() => {
    const hasFiles = (e: DragEvent) =>
      Array.from(e.dataTransfer?.types ?? []).includes("Files");

    const onDragEnter = (e: DragEvent) => {
      if (isLiveBusy || !hasFiles(e)) return;
      e.preventDefault();
      dragDepthRef.current += 1;
      setWindowDragging(true);
    };
    const onDragOver = (e: DragEvent) => {
      if (isLiveBusy || !hasFiles(e)) return;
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
      if (isLiveBusy || !hasFiles(e)) return;
      e.preventDefault();
      const dropped = Array.from(e.dataTransfer?.files ?? []);
      if (dropped.length > 0) enqueueFiles(dropped, true);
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
  }, [enqueueFiles, isLiveBusy]);

  const openFilePicker = useCallback(
    (pickerMode: "replace" | "append" = "replace") => {
      if (isLiveBusy) return;
      pickerModeRef.current = pickerMode;
      fileInputRef.current?.click();
    },
    [isLiveBusy],
  );

  const cancelQueueItem = useCallback(
    async (uid: string) => {
      const target = queueRef.current.find((it) => it.uid === uid);
      if (!target) return;

      const isSingle = queueRef.current.length <= 1;
      const isCurrentActive = activeUidRef.current === uid;

      if (isCurrentActive) {
        runIdRef.current += 1;
        stopPolling();
        uploadAbortRef.current?.abort();
        uploadAbortRef.current = null;
        wsRef.current?.close();
        wsRef.current = null;
        activeUidRef.current = null;
      }

      const otherRestoredRunning = queueRef.current.some(
        (it) => it.uid !== uid && it.restored && it.status === "transcribing",
      );
      if (target.restored && target.status === "transcribing" && !otherRestoredRunning) {
        stopPolling();
      }

      if (isSingle) {
        setQueue([]);
      } else {
        updateItem(uid, { status: "cancelled", stage: null });
      }
      message.info("已取消");

      if (target.jobId) {
        try {
          await cancelJob(target.jobId);
        } catch {
          // 尽力通知后端取消。
        }
      }
    },
    [message, stopPolling, updateItem],
  );

  const cancelAllQueue = useCallback(async () => {
    runIdRef.current += 1;
    stopPolling();
    uploadAbortRef.current?.abort();
    uploadAbortRef.current = null;
    wsRef.current?.close();
    wsRef.current = null;
    activeUidRef.current = null;

    if (modelDl.active) {
      setModelDl({ active: false, modelName: "", percent: 0, detail: "" });
    }

    const activeJobIds = queueRef.current
      .filter((it) => it.jobId && isItemActive(it))
      .map((it) => it.jobId as string);

    if (queueRef.current.length <= 1) {
      setQueue([]);
      message.info("已取消");
    } else {
      setQueue((prev) =>
        prev.map((it) =>
          isItemPending(it) ? { ...it, status: "cancelled", stage: null } : it,
        ),
      );
      message.info("已停止剩余任务");
    }

    await Promise.allSettled(activeJobIds.map((jid) => cancelJob(jid)));
  }, [message, modelDl.active, stopPolling]);

  const removeQueueItem = useCallback(
    (uid: string) => {
      const remaining = queueRef.current.filter((it) => it.uid !== uid);
      if (modelDl.active && !remaining.some((it) => it.status === "waiting")) {
        runIdRef.current += 1;
        wsRef.current?.close();
        wsRef.current = null;
        setModelDl({ active: false, modelName: "", percent: 0, detail: "" });
      }
      setQueue((prev) => prev.filter((it) => it.uid !== uid));
    },
    [modelDl.active],
  );

  const retryQueueItem = useCallback(
    (uid: string) => {
      updateItem(uid, {
        status: "waiting",
        jobId: null,
        job: null,
        stage: null,
        percent: 0,
        errorMessage: undefined,
        errorDetail: undefined,
        restored: false,
      });
    },
    [updateItem],
  );

  const clearQueue = useCallback(() => {
    stopPolling();
    setQueue([]);
    setSelectedUid(null);
    saveStoredJobIds(safeStorage(), []);
  }, [stopPolling]);

  const handleBatchExport = useCallback(
    async (fmt: ExportFormat) => {
      const ids = exportableJobIds(queueRef.current);
      if (ids.length === 0 || batchExporting) return;
      setBatchExporting(true);
      try {
        const res = await exportBatch(ids, fmt);
        triggerBlobDownload(res.blob, res.filename);
        if (res.missingCount > 0) {
          message.warning(
            `已打包导出 ${res.exportedCount} 个 .${fmt}，另有 ${res.missingCount} 个较早任务已过期。`,
          );
        } else {
          message.success(`已打包导出 ${res.exportedCount} 个 .${fmt}（ZIP）`);
        }
      } catch (e) {
        message.error(
          e instanceof SubtitleApiError ? e.message : "批量导出失败，请重试。",
        );
      } finally {
        setBatchExporting(false);
      }
    },
    [batchExporting, message],
  );

  // 实时模型下载（State 3A 未就位时）。
  const startLiveModelDownload = useCallback(async () => {
    if (!liveModel || liveDl.active) return;
    setLiveDl({ active: true, percent: 0, detail: `约 ${formatSize(liveModel.size_mb)}` });
    liveDlWsRef.current?.close();
    liveDlWsRef.current = null;
    try {
      await downloadModel(liveModel.id);
    } catch (e) {
      if (!mountedRef.current) return;
      setLiveDl({
        active: false,
        percent: 0,
        detail: "",
        error: e instanceof SubtitleApiError ? e.message : "下载请求发送失败。",
        errorDetail: e instanceof SubtitleApiError ? e.detail : undefined,
      });
      return;
    }
    if (!mountedRef.current) return;
    let settled = false;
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
  }, [liveDl.active, liveModel, loadModels, message]);

  // 必须在点击事件同步触发，满足浏览器 getDisplayMedia 用户手势约束。
  const launchLive = (source: LiveSource) => {
    if (isBusy || !liveModel || !liveModel.downloaded) return;
    stopPolling();
    wsRef.current?.close();
    wsRef.current = null;
    saveStoredJobIds(safeStorage(), []);
    setLiveState({ kind: "live_active", source, liveStatus: "starting", job: null });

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
          saveStoredJobIds(safeStorage(), [created.id]);
          setLiveState((prev) =>
            prev.kind === "live_active" ? { ...prev, job: created } : prev,
          );
        },
        onRecording: () => {
          setLiveState((prev) =>
            prev.kind === "live_active" ? { ...prev, liveStatus: "recording" } : prev,
          );
        },
        onStopping: () => {
          setLiveState((prev) =>
            prev.kind === "live_active" ? { ...prev, liveStatus: "stopping" } : prev,
          );
        },
        onChunk: (replaceFrom, segments) => {
          setLiveState((prev) => {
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
          saveStoredJobIds(safeStorage(), [done.id]);
          setLiveState({ kind: "done", job: done, restored: false });
        },
        onNotice: (notice) => {
          message.warning(notice);
        },
        onError: (errMsg, detail) => {
          liveRef.current = null;
          setLiveState((prev) => {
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

  const resetLiveToReady = useCallback(() => {
    saveStoredJobIds(safeStorage(), []);
    setLiveState({ kind: "ready" });
  }, []);

  const handleJobUpdated = useCallback((updated: Job) => {
    setQueue((prev) =>
      prev.some((it) => it.jobId === updated.id)
        ? prev.map((it) => (it.jobId === updated.id ? { ...it, job: updated } : it))
        : prev,
    );
    setLiveState((prev) =>
      prev.kind === "done" && prev.job.id === updated.id
        ? { ...prev, job: updated }
        : prev,
    );
  }, []);

  const hasDoneResult =
    queue.some((it) => it.status === "done") || liveState.kind === "done";

  const canRerun =
    mode === "file" &&
    !isFileBusy &&
    Boolean(selectedItem?.file) &&
    (selectedItem?.status === "done" ||
      selectedItem?.status === "error" ||
      selectedItem?.status === "cancelled");

  const singleItem = queue.length === 1 ? queue[0] : null;
  const isAppendDrag = isFileBusy || queue.length >= 2;

  return (
    <div className="app-shell">
      <input
        ref={fileInputRef}
        type="file"
        multiple
        accept={ACCEPT_MEDIA}
        style={{ display: "none" }}
        onChange={(e) => {
          const picked = Array.from(e.currentTarget.files ?? []);
          e.currentTarget.value = "";
          if (picked.length > 0) {
            enqueueFiles(picked, pickerModeRef.current === "replace");
          }
        }}
      />

      {windowDragging && (
        <div className="window-drag-veil" aria-live="polite">
          <div>{isAppendDrag ? "松开文件，加入转写队列" : "松开文件，立即生成字幕"}</div>
          <span>
            {isAppendDrag
              ? "可一次拖入多个音视频，按顺序自动转写"
              : "支持一次拖入多个 MP4 · MKV · MOV · MP3 · WAV 等常见音视频"}
          </span>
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
              hasDoneResult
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
        {mode === "file" ? (
          modelsError && queue.length === 0 ? (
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
          ) : queue.length >= 2 ? (
            <BatchStage
              queue={queue}
              selectedUid={effectiveSelectedUid}
              onSelect={setSelectedUid}
              modelDl={modelDl}
              exporting={batchExporting}
              onExportBatch={(fmt) => void handleBatchExport(fmt)}
              onAddFiles={() => openFilePicker("append")}
              onCancelItem={(uid) => void cancelQueueItem(uid)}
              onRemoveItem={removeQueueItem}
              onRetryItem={retryQueueItem}
              onCancelAll={() => void cancelAllQueue()}
              onClearAll={clearQueue}
              onOpenSettings={() => setDrawerOpen(true)}
              onJobUpdated={handleJobUpdated}
              paramSummaryForJob={paramSummaryForJob}
            />
          ) : singleItem ? (
            singleItem.status === "done" && singleItem.job ? (
              <TranscriptStage
                key={singleItem.job.id}
                job={singleItem.job}
                restored={Boolean(singleItem.restored)}
                file={singleItem.file}
                notice={singleItem.notice}
                noticeDetail={singleItem.noticeDetail}
                paramSummary={paramSummaryForJob(singleItem.job)}
                onJobUpdated={handleJobUpdated}
                onOpenSettings={() => setDrawerOpen(true)}
                onNewTask={() => openFilePicker("replace")}
              />
            ) : (
              <div className="stage-centered">
                <QueueStatusPanel
                  item={singleItem}
                  queue={queue}
                  modelDl={modelDl}
                  onCancelItem={(uid) => void cancelQueueItem(uid)}
                  onCancelDownload={() => void cancelAllQueue()}
                  onRetryItem={retryQueueItem}
                  onPickNewFile={() => openFilePicker("replace")}
                />
              </div>
            )
          ) : (
            /* State 0：就绪画布 */
            <div className="stage-centered">
              <div className="drop-shell">
                <div className={`drop-canvas${windowDragging ? " is-dragging" : ""}`}>
                  <span className="drop-glyph" aria-hidden="true">
                    <svg width="26" height="26" viewBox="0 0 24 24" fill="none">
                      <path d="M4 10v4M8 7v10M12 4v16M16 7v10M20 10v4" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
                    </svg>
                  </span>
                  <h1 className="drop-title">
                    <button
                      type="button"
                      className="drop-canvas-btn"
                      aria-describedby="drop-canvas-desc"
                      onClick={() => openFilePicker("replace")}
                    >
                      拖入音视频，立即生成字幕
                    </button>
                  </h1>
                  <p className="drop-subtitle" id="drop-canvas-desc">
                    支持单个或多个本地文件排队转写，纯离线不上传
                  </p>
                  <ul className="drop-format-chips" role="list" aria-label="支持常见音视频格式">
                    <li className="format-chip">MP4</li>
                    <li className="format-chip">MKV</li>
                    <li className="format-chip">MOV</li>
                    <li className="format-chip">MP3</li>
                    <li className="format-chip">WAV</li>
                  </ul>
                </div>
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
          )
        ) : liveState.kind === "live_active" ? (
          <LiveCaptions
            segments={liveState.job?.segments ?? []}
            active={liveState.liveStatus === "recording"}
            stopping={liveState.liveStatus === "stopping"}
            status={
              liveState.liveStatus === "starting"
                ? "正在准备收音与加载模型…"
                : liveState.liveStatus === "stopping"
                  ? "正在补完尾字…"
                  : `正在收音 · ${liveState.source === "microphone" ? "麦克风" : "电脑声音"}`
            }
            onStop={() => liveRef.current?.stop()}
          />
        ) : liveState.kind === "done" ? (
          <TranscriptStage
            job={liveState.job}
            restored={liveState.restored}
            file={null}
            notice={liveState.notice}
            noticeDetail={liveState.noticeDetail}
            paramSummary={paramSummaryForJob(liveState.job)}
            onJobUpdated={handleJobUpdated}
            onOpenSettings={() => setDrawerOpen(true)}
            onNewTask={resetLiveToReady}
          />
        ) : liveState.kind === "error" ? (
          <div className="stage-centered">
            <section className="focus-panel" role="alert">
              {liveState.filename && (
                <div className="focus-filename mono">{liveState.filename}</div>
              )}
              <div className="focus-heading">
                <h2>转写未能完成</h2>
              </div>
              <span style={{ color: STUDIO.textDim, fontSize: 14, lineHeight: 1.6 }}>
                {liveState.message}
              </span>
              {liveState.detail && (
                <details className="error-details">
                  <summary>查看详情</summary>
                  <pre className="mono">{liveState.detail}</pre>
                </details>
              )}
              <Flex gap={10} wrap>
                <Button onClick={resetLiveToReady}>返回实时字幕</Button>
              </Flex>
            </section>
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
          if (selectedItem) retryQueueItem(selectedItem.uid);
        }}
        onModelsChanged={() => void loadModels()}
      />
    </div>
  );
}
