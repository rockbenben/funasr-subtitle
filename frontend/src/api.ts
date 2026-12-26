import { t } from "./i18n.ts";
// Centralized REST + WebSocket access for the funasr-subtitle backend.
//
// All URLs are relative so the app works both behind the Vite dev proxy
// and when served by FastAPI StaticFiles in production (single origin).

import type {
  ExportFormat,
  Job,
  JobEvent,
  Language,
  ModelEvent,
  ModelInfo,
} from "./types";

export interface ApiError {
  code: string;
  message: string;
  /** 原始技术细节（ffmpeg / Python 异常等）：界面折叠进「查看详情」，不当主干。 */
  detail?: string;
}

export class SubtitleApiError extends Error {
  code: string;
  detail?: string;
  constructor(err: ApiError) {
    super(err.message);
    this.name = "SubtitleApiError";
    this.code = err.code;
    this.detail = err.detail;
  }
}

async function parseError(res: Response): Promise<never> {
  let code = `http_${res.status}`;
  let message = res.statusText || t("请求失败");
  let detail: string | undefined;
  try {
    const body = await res.json();
    if (body && body.error) {
      code = body.error.code ?? code;
      message = body.error.message ?? message;
      detail = body.error.detail;
    }
  } catch {
    // body was not JSON; keep defaults
  }
  throw new SubtitleApiError({ code, message, detail });
}

async function getJson<T>(url: string): Promise<T> {
  const res = await fetch(url);
  if (!res.ok) return parseError(res);
  return res.json() as Promise<T>;
}

function writeRequest(url: string, options: RequestInit) {
  const headers = new Headers(options.headers);
  headers.set("X-FunASR-Subtitle", "1");
  return fetch(url, { ...options, headers });
}

async function postJson<T>(url: string): Promise<T> {
  const res = await writeRequest(url, { method: "POST" });
  if (!res.ok) return parseError(res);
  return res.json() as Promise<T>;
}

// ---- REST ----

export interface HealthResponse {
  status: string;
  version: string;
}

export function getHealth(): Promise<HealthResponse> {
  return getJson<HealthResponse>("/api/health");
}

export interface ModelsResponse {
  models: ModelInfo[];
  default_id: string;
  compute?: string; // "GPU · CUDA" | "CPU"
}

export function getModels(): Promise<ModelsResponse> {
  return getJson<ModelsResponse>("/api/models");
}

export function downloadModel(id: string): Promise<{ ok: boolean }> {
  return postJson<{ ok: boolean }>(`/api/models/${encodeURIComponent(id)}/download`);
}

export interface CreateJobOptions {
  modelId: string;
  language: Language;
  diarization: boolean;
  hotwords: string;
  useGpu: boolean;
  maxChars: number;
  pauseMs: number;
  itn: boolean;
  punctuation: "auto" | "on" | "off";
}

export async function createJob(
  file: File,
  opts: CreateJobOptions,
  signal?: AbortSignal,
): Promise<{ job_id: string }> {
  const form = new FormData();
  form.append("file", file);
  if (opts.modelId) form.append("model_id", opts.modelId);
  form.append("language", opts.language);
  form.append("diarization", opts.diarization ? "true" : "false");
  form.append("hotwords", opts.hotwords);
  form.append("use_gpu", opts.useGpu ? "true" : "false");
  form.append("max_chars", String(opts.maxChars));
  form.append("pause_ms", String(opts.pauseMs));
  form.append("itn", opts.itn ? "true" : "false");
  form.append("punctuation", opts.punctuation);

  const res = await writeRequest("/api/jobs", { method: "POST", body: form, signal });
  if (!res.ok) return parseError(res);
  return res.json() as Promise<{ job_id: string }>;
}

export function getJob(jobId: string): Promise<Job> {
  return getJson<Job>(`/api/jobs/${encodeURIComponent(jobId)}`);
}

export interface SegmentPatch {
  index: number;
  text?: string;
  speaker?: string;
}

export interface UpdateSegmentsPayload {
  edits?: SegmentPatch[];
  speaker_renames?: Record<string, string>;
}

export async function updateJobSegments(
  jobId: string,
  payload: UpdateSegmentsPayload,
): Promise<Job> {
  const res = await writeRequest(`/api/jobs/${encodeURIComponent(jobId)}/segments`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  if (!res.ok) return parseError(res);
  return res.json() as Promise<Job>;
}

export function cancelJob(jobId: string): Promise<{ ok: boolean }> {
  return postJson<{ ok: boolean }>(`/api/jobs/${encodeURIComponent(jobId)}/cancel`);
}

export function exportUrl(jobId: string, format: ExportFormat): string {
  return `/api/jobs/${encodeURIComponent(jobId)}/export?format=${format}`;
}

export function triggerBlobDownload(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

export function parseDownloadFilename(
  disposition: string | null,
  fallback: string,
): string {
  if (!disposition) return fallback;
  const star = /filename\*\s*=\s*UTF-8''([^;]+)/i.exec(disposition);
  if (star?.[1]) {
    try {
      const decoded = decodeURIComponent(star[1].trim()).trim();
      if (decoded) return decoded;
    } catch {
      // 回退到普通 filename 或调用方默认值。
    }
  }
  const plain = /filename\s*=\s*"([^"]+)"|filename\s*=\s*([^;\s]+)/i.exec(disposition);
  return (plain?.[1] || plain?.[2] || fallback).trim() || fallback;
}

export async function exportJobFile(
  jobId: string,
  format: ExportFormat,
  sourceFilename: string,
): Promise<{ blob: Blob; filename: string }> {
  const res = await fetch(exportUrl(jobId, format));
  if (!res.ok) return parseError(res);
  const blob = await res.blob();
  const stem = sourceFilename.replace(/\.[^.]+$/, "").trim() || "subtitle";
  const filename = parseDownloadFilename(
    res.headers.get("Content-Disposition"),
    `${stem}.${format}`,
  );
  return { blob, filename };
}

export interface BatchExportResult {
  blob: Blob;
  filename: string;
  exportedCount: number;
  missingCount: number;
}

export async function exportBatch(
  jobIds: string[],
  format: ExportFormat,
): Promise<BatchExportResult> {
  const res = await writeRequest("/api/jobs/export-batch", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ job_ids: jobIds, format }),
  });
  if (!res.ok) return parseError(res);
  const blob = await res.blob();
  const exportedRaw = Number(res.headers.get("X-Exported-Count") ?? "");
  const missingRaw = Number(res.headers.get("X-Missing-Count") ?? "");
  return {
    blob,
    filename: parseDownloadFilename(
      res.headers.get("Content-Disposition"),
      `subtitles-${format}.zip`,
    ),
    exportedCount: Number.isFinite(exportedRaw) && exportedRaw > 0 ? exportedRaw : jobIds.length,
    missingCount: Number.isFinite(missingRaw) && missingRaw > 0 ? missingRaw : 0,
  };
}

export function shutdown(): Promise<{ ok: boolean }> {
  return postJson<{ ok: boolean }>("/api/shutdown");
}

// ---- WebSocket helpers ----

function wsUrl(path: string): string {
  const scheme = location.protocol === "https:" ? "wss:" : "ws:";
  return `${scheme}//${location.host}${path}`;
}

export interface WsHandle {
  close: () => void;
}

interface WsCallbacks<E> {
  onEvent: (ev: E) => void;
  onError?: (err: Error) => void;
  onClose?: () => void;
}

function openTypedSocket<E>(path: string, cb: WsCallbacks<E>): WsHandle {
  const ws = new WebSocket(wsUrl(path));
  let closedByUs = false;

  ws.onmessage = (msg) => {
    try {
      const data = JSON.parse(msg.data) as E;
      cb.onEvent(data);
    } catch {
      // 面向用户的措辞由调用方决定，这里只报「发生了什么」，不留第二套文案。
      cb.onError?.(new Error("ws_parse"));
    }
  };
  ws.onerror = () => {
    if (!closedByUs) cb.onError?.(new Error("ws_error"));
  };
  ws.onclose = () => {
    if (!closedByUs) cb.onClose?.();
  };

  return {
    close: () => {
      closedByUs = true;
      if (
        ws.readyState === WebSocket.OPEN ||
        ws.readyState === WebSocket.CONNECTING
      ) {
        ws.close();
      }
    },
  };
}

export function subscribeJob(
  jobId: string,
  cb: WsCallbacks<JobEvent>,
): WsHandle {
  return openTypedSocket<JobEvent>(
    `/ws/jobs/${encodeURIComponent(jobId)}`,
    cb,
  );
}

export function subscribeModelDownload(
  id: string,
  cb: WsCallbacks<ModelEvent>,
): WsHandle {
  return openTypedSocket<ModelEvent>(
    `/ws/models/${encodeURIComponent(id)}`,
    cb,
  );
}
