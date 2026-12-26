import type { Job, Stage } from "../types";

export const MAX_POLL_FAILURES = 3;
export type Mode = "file" | "live";

export function stageOf(job: Job): Stage | null {
  return job.status === "queued" || job.status === "done" || job.status === "error"
    ? null
    : job.status;
}

export function safeStorage(): Storage | null {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}
