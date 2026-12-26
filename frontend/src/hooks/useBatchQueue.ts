import { t, localize } from "../i18n.ts";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { App as AntApp } from "antd";
import { exportBatch, SubtitleApiError, triggerBlobDownload } from "../api";
import { exportableJobIds, isItemPending, makeQueueItems, resolveSelectedUid, saveStoredJobIds } from "../batch";
import type { ExportFormat } from "../types";
import { safeStorage, type Mode } from "./jobs";
import type { useLiveSession } from "./useLiveSession";
import type { ModelState } from "./useModels";
import { useQueueRecovery } from "./useQueueRecovery";
import { useTranscription } from "./useTranscription";

export function useBatchQueue(
  mode: Mode,
  setMode: (mode: Mode) => void,
  modelState: ModelState,
  { isLiveBusy, setLiveState }: ReturnType<typeof useLiveSession>,
) {
  const tracking = useTranscription(mode, modelState);
  const { queue, setQueue, queueRef, modelDl, stopPolling } = tracking;
  const { message } = AntApp.useApp();
  const [selectedUid, setSelectedUid] = useState<string | null>(null);
  const [batchExporting, setBatchExporting] = useState(false);
  const [windowDragging, setWindowDragging] = useState(false);

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const pickerModeRef = useRef<"replace" | "append">("replace");
  const uidCounterRef = useRef(0);
  const dragDepthRef = useRef(0);
  const nextUid = useCallback(() => {
    uidCounterRef.current += 1;
    return `q-${Date.now()}-${uidCounterRef.current}`;
  }, []);

  const isFileBusy = useMemo(
    () => modelDl.active || queue.some((item) => isItemPending(item)),
    [modelDl.active, queue],
  );
  const effectiveSelectedUid = useMemo(
    () => resolveSelectedUid(queue, selectedUid),
    [queue, selectedUid],
  );
  const selectedItem = useMemo(
    () => queue.find((item) => item.uid === effectiveSelectedUid) ?? null,
    [queue, effectiveSelectedUid],
  );

  useQueueRecovery(tracking, nextUid, setSelectedUid, setMode, setLiveState, modelState.loadModels);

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
              ? t("已加入队列：{0}", added[0].filename)
              : t("已加入队列：{0} 个文件", added.length),
          );
        }
      }
    },
    [isFileBusy, isLiveBusy, message, nextUid, stopPolling, queueRef, setMode, setQueue],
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

  const clearQueue = useCallback(() => {
    stopPolling();
    setQueue([]);
    setSelectedUid(null);
    saveStoredJobIds(safeStorage(), []);
  }, [stopPolling, setQueue]);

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
            t("已打包导出 {0} 个 .{1}，另有 {2} 个较早任务已过期。", res.exportedCount, fmt, res.missingCount),
          );
        } else {
          message.success(t("已打包导出 {0} 个 .{1}（ZIP）", res.exportedCount, fmt));
        }
      } catch (e) {
        message.error(
          e instanceof SubtitleApiError ? localize(e.message) : t("批量导出失败，请重试。"),
        );
      } finally {
        setBatchExporting(false);
      }
    },
    [batchExporting, message, queueRef],
  );

  return {
    queue, setQueue, modelDl, selectedItem, effectiveSelectedUid, setSelectedUid, isFileBusy,
    windowDragging, fileInputRef, pickerModeRef, enqueueFiles, openFilePicker, clearQueue,
    handleBatchExport, batchExporting, closeFileTracking: tracking.closeFileTracking,
    cancelQueueItem: tracking.cancelQueueItem, cancelAllQueue: tracking.cancelAllQueue,
    retryQueueItem: tracking.retryQueueItem, removeQueueItem: tracking.removeQueueItem,
  };
}
