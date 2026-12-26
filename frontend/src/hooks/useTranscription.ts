import { t, localize } from "../i18n.ts";
import { useCallback, useEffect, useRef, useState } from "react";
import { App as AntApp } from "antd";
import {
  cancelJob, createJob, downloadModel, getJob, subscribeJob, subscribeModelDownload,
  SubtitleApiError, type WsHandle,
} from "../api";
import { isItemActive, isItemPending, nextWaitingItem, type QueueItem } from "../batch";
import type { ModelDownloadBanner } from "../components/QueueStatusPanel";
import { formatSize, shortModelName } from "../format";
import type { Job, ModelInfo } from "../types";
import { MAX_POLL_FAILURES, stageOf, type Mode } from "./jobs";
import type { ModelState } from "./useModels";

export function useTranscription(mode: Mode, modelState: ModelState) {
  const { models, modelsError, setModels, activeFileModelId, loadModels, prefs } = modelState;
  const { message } = AntApp.useApp();
  // 文件转写队列（1 个时走单文件专注界面，>=2 个时自动进入批量工作台）。
  const [queue, setQueue] = useState<QueueItem[]>([]);
  const [modelDl, setModelDl] = useState<ModelDownloadBanner>({
    active: false,
    modelName: "",
    percent: 0,
    detail: "",
  });
  const wsRef = useRef<WsHandle | null>(null);
  const uploadAbortRef = useRef<AbortController | null>(null);
  const pollRef = useRef<number | null>(null);
  const pollTokenRef = useRef(0);
  const runIdRef = useRef(0);
  const activeUidRef = useRef<string | null>(null);
  const queueRef = useRef<QueueItem[]>([]);
  queueRef.current = queue;
  const stopPolling = useCallback(() => {
    pollTokenRef.current += 1;
    if (pollRef.current !== null) {
      window.clearInterval(pollRef.current);
      pollRef.current = null;
    }
  }, []);

  const closeFileTracking = useCallback(() => {
    stopPolling();
    wsRef.current?.close();
    wsRef.current = null;
  }, [stopPolling]);

  useEffect(() => () => {
    runIdRef.current += 1;
    uploadAbortRef.current?.abort();
    closeFileTracking();
  }, [closeFileTracking]);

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
        detail: t("约 {0}", formatSize(targetModel.size_mb)),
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
          e instanceof SubtitleApiError ? localize(e.message) : t("下载请求发送失败。"),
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
            failWaiting(t("模型下载失败，首次使用需要联网，请检查网络后重试。"), ev.detail);
          }
        },
        onError: () => {
          if (runIdRef.current !== myRun || settled) return;
          settled = true;
          failWaiting(t("连不上后台，模型下载中断。"));
        },
        onClose: () => {
          if (runIdRef.current !== myRun || settled) return;
          settled = true;
          failWaiting(t("下载连接断开，请点击重试。"));
        },
      });
    },
    [loadModels, setModels],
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
            errorMessage: latest.error?.message || t("转写未完成"),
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
                  errorMessage: t("连不上后台服务，转写中断。"),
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
                  errorMessage: ev.message || t("转写未完成"),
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
          errorMessage: e instanceof SubtitleApiError ? localize(e.message) : t("任务发送失败，请重试。"),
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
      message.info(t("已取消"));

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
      message.info(t("已取消"));
    } else {
      setQueue((prev) =>
        prev.map((it) =>
          isItemPending(it) ? { ...it, status: "cancelled", stage: null } : it,
        ),
      );
      message.info(t("已停止剩余任务"));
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

  return {
    queue, setQueue, queueRef, modelDl, pollRef, pollTokenRef, stopPolling,
    closeFileTracking, cancelQueueItem, cancelAllQueue, removeQueueItem, retryQueueItem,
  };
}
