import { t } from "../i18n.ts";
import { useCallback, useEffect, useRef } from "react";
import { getJob } from "../api";
import { loadStoredJobIds, saveStoredJobIds, type QueueItem } from "../batch";
import type { Job } from "../types";
import { MAX_POLL_FAILURES, safeStorage, stageOf, type Mode } from "./jobs";
import type { LiveStageState } from "./useLiveSession";
import type { useTranscription } from "./useTranscription";

export function useQueueRecovery(
  tracking: ReturnType<typeof useTranscription>,
  nextUid: () => string,
  setSelectedUid: (uid: string) => void,
  setMode: (mode: Mode) => void,
  setLiveState: (state: LiveStageState) => void,
  loadModels: () => Promise<void>,
) {
  const { queue, setQueue, queueRef, pollRef, pollTokenRef, stopPolling } = tracking;
  const prevQueueLenRef = useRef(0);
  const restoredReadyRef = useRef(false);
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
                            errorMessage: current.error?.message || t("转写未完成"),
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
                        errorMessage: t("连不上后台服务，转写中断。"),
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
    [loadModels, pollRef, pollTokenRef, setQueue, stopPolling],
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
            notice: saved.error?.message ?? t("上次实时转写已结束，已有字幕可导出。"),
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
            errorMessage: saved.error?.message || t("转写未完成"),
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
  }, [nextUid, pollRestoredJobs, stopPolling, queueRef, setMode, setLiveState, setQueue, setSelectedUid]);

}
