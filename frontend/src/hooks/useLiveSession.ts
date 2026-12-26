import { t, localize } from "../i18n.ts";
import { useCallback, useEffect, useRef, useState } from "react";
import { App as AntApp } from "antd";
import { downloadModel, subscribeModelDownload, SubtitleApiError, type WsHandle } from "../api";
import { saveStoredJobIds } from "../batch";
import { formatSize } from "../format";
import { startLive, type LiveHandle, type LiveSource } from "../live";
import type { Job } from "../types";
import { safeStorage } from "./jobs";
import type { ModelState } from "./useModels";

export type LiveStageState =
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

export function useLiveSession({ liveModel, loadModels, prefs }: ModelState) {
  const { message } = AntApp.useApp();
  // 实时字幕独立状态与前置模型下载状态。
  const [liveState, setLiveState] = useState<LiveStageState>({ kind: "ready" });
  const [liveDl, setLiveDl] = useState<{
    active: boolean;
    percent: number;
    detail: string;
    error?: string;
    errorDetail?: string;
  }>({ active: false, percent: 0, detail: "" });

  const liveDlWsRef = useRef<WsHandle | null>(null);
  const liveRef = useRef<LiveHandle | null>(null);
  const mountedRef = useRef(true);
  const isLiveBusy = liveState.kind === "live_active" || liveDl.active;
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      liveDlWsRef.current?.close();
      liveRef.current?.close();
    };
  }, []);

  // 实时模型下载（State 3A 未就位时）。
  const startLiveModelDownload = useCallback(async () => {
    if (!liveModel || liveDl.active) return;
    setLiveDl({ active: true, percent: 0, detail: t("约 {0}", formatSize(liveModel.size_mb)) });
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
        error: e instanceof SubtitleApiError ? localize(e.message) : t("下载请求发送失败。"),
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
          message.success(t("中文实时模型已就绪"));
          void loadModels();
        } else if (ev.type === "error") {
          settled = true;
          setLiveDl({
            active: false,
            percent: 0,
            detail: "",
            error: t("下载失败，请检查网络后重试。"),
            errorDetail: ev.detail,
          });
        }
      },
      onError: () => {
        settled = true;
        setLiveDl({ active: false, percent: 0, detail: "", error: t("连不上后台，下载中断。") });
      },
      onClose: () => {
        if (!settled) {
          setLiveDl({ active: false, percent: 0, detail: "", error: t("下载连接断开，请重试。") });
        }
      },
    });
  }, [liveDl.active, liveModel, loadModels, message]);

  // 必须在点击事件同步触发，满足浏览器 getDisplayMedia 用户手势约束。
  const launchLive = (source: LiveSource, closeFileTracking: () => void) => {
    if (isLiveBusy || !liveModel || !liveModel.downloaded) return;
    closeFileTracking();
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
              filename: source === "microphone" ? t("麦克风实时收音") : t("电脑声音实时收音"),
              message: errMsg,
              detail,
            };
          });
        },
      },
    );
  };

  const resetLiveToReady = useCallback(() => {
    saveStoredJobIds(safeStorage(), []);
    setLiveState({ kind: "ready" });
  }, []);

  const closeLive = useCallback(() => liveRef.current?.close(), []);
  const stopLive = () => liveRef.current?.stop();
  return {
    liveState, setLiveState, isLiveBusy, liveDl, startLiveModelDownload,
    launchLive, closeLive, stopLive, resetLiveToReady,
  };
}
