import type { Job, Stage } from "./types";

export const BATCH_JOBS_KEY = "funasr-subtitle.batch-jobs";
export const LEGACY_LAST_JOB_KEY = "funasr-subtitle.last-job";

export type QueueItemStatus =
  | "waiting"
  | "uploading"
  | "transcribing"
  | "done"
  | "error"
  | "cancelled";

export interface QueueItem {
  uid: string;
  file: File | null;
  filename: string;
  status: QueueItemStatus;
  jobId: string | null;
  job: Job | null;
  stage: Stage | null;
  percent: number;
  errorMessage?: string;
  errorDetail?: string;
  restored?: boolean;
  notice?: string;
  noticeDetail?: string;
}

export interface QueueSummary {
  total: number;
  done: number;
  exportable: number;
  failed: number;
  cancelled: number;
  waiting: number;
  activeIndex: number;
  activeItem: QueueItem | null;
  allSettled: boolean;
  overallPercent: number;
}

export function isItemActive(item: QueueItem): boolean {
  return item.status === "uploading" || item.status === "transcribing";
}

export function isItemPending(item: QueueItem): boolean {
  return item.status === "waiting" || isItemActive(item);
}

export function makeQueueItems(
  files: File[],
  nextUid: () => string,
): QueueItem[] {
  return files.map((file) => ({
    uid: nextUid(),
    file,
    filename: file.name,
    status: "waiting",
    jobId: null,
    job: null,
    stage: null,
    percent: 0,
  }));
}

export function nextWaitingItem(queue: QueueItem[]): QueueItem | undefined {
  return queue.find((item) => item.status === "waiting" && item.file !== null);
}

export function exportableJobIds(queue: QueueItem[]): string[] {
  const ids: string[] = [];
  for (const item of queue) {
    if (item.status === "done" && item.job && item.job.segments.length > 0) {
      ids.push(item.job.id);
    }
  }
  return ids;
}

export function summarizeQueue(queue: QueueItem[]): QueueSummary {
  const total = queue.length;
  let done = 0;
  let exportable = 0;
  let failed = 0;
  let cancelled = 0;
  let waiting = 0;
  let activeIndex = -1;
  let activeItem: QueueItem | null = null;

  for (let i = 0; i < total; i += 1) {
    const item = queue[i];
    if (item.status === "done") {
      done += 1;
      if (item.job && item.job.segments.length > 0) exportable += 1;
    } else if (item.status === "error") {
      failed += 1;
    } else if (item.status === "cancelled") {
      cancelled += 1;
    } else if (item.status === "waiting") {
      waiting += 1;
    } else if (isItemActive(item)) {
      activeIndex = i;
      activeItem = item;
    }
  }

  const settled = done + failed + cancelled;
  const activeFraction = activeItem
    ? Math.max(0, Math.min(1, activeItem.percent / 100))
    : 0;
  const overallPercent =
    total === 0 ? 0 : Math.min(100, Math.round(((settled + activeFraction) / total) * 100));

  return {
    total,
    done,
    exportable,
    failed,
    cancelled,
    waiting,
    activeIndex,
    activeItem,
    allSettled: total > 0 && activeItem === null && waiting === 0,
    overallPercent,
  };
}

export function resolveSelectedUid(
  queue: QueueItem[],
  currentUid: string | null,
): string | null {
  if (currentUid && queue.some((item) => item.uid === currentUid)) {
    return currentUid;
  }
  return queue[0]?.uid ?? null;
}

export function waitingAheadCount(queue: QueueItem[], targetUid: string): number {
  let ahead = queue.some((item) => item.uid !== targetUid && isItemActive(item)) ? 1 : 0;
  for (const item of queue) {
    if (item.uid === targetUid) break;
    if (item.status === "waiting") ahead += 1;
  }
  return ahead;
}

export interface SimpleStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export function loadStoredJobIds(storage: SimpleStorage | null): string[] {
  if (!storage) return [];
  try {
    const raw = storage.getItem(BATCH_JOBS_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        const cleaned = parsed.filter(
          (id): id is string => typeof id === "string" && id.trim().length > 0,
        );
        if (cleaned.length > 0) return Array.from(new Set(cleaned));
      }
    }
    const legacy = storage.getItem(LEGACY_LAST_JOB_KEY);
    if (legacy && legacy.trim().length > 0) return [legacy.trim()];
  } catch {
    // 隐私模式或损坏数据直接忽略。
  }
  return [];
}

export function saveStoredJobIds(
  storage: SimpleStorage | null,
  ids: string[],
): void {
  if (!storage) return;
  try {
    const cleaned = Array.from(
      new Set(ids.filter((id) => typeof id === "string" && id.trim().length > 0)),
    );
    if (cleaned.length === 0) {
      storage.removeItem(BATCH_JOBS_KEY);
      storage.removeItem(LEGACY_LAST_JOB_KEY);
    } else {
      storage.setItem(BATCH_JOBS_KEY, JSON.stringify(cleaned));
      storage.setItem(LEGACY_LAST_JOB_KEY, cleaned[cleaned.length - 1]);
    }
  } catch {
    // 隐私模式禁用存储时忽略。
  }
}
