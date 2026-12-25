import type { Language, ModelInfo } from "./types";
import { LANGUAGE_OPTIONS } from "./labels";

export function formatSize(mb: number): string {
  return mb >= 1024 ? `${(mb / 1024).toFixed(1)} GB` : `${Math.round(mb)} MB`;
}

export function formatTimestamp(ms: number): string {
  const totalMs = Math.max(0, Math.round(ms));
  const h = Math.floor(totalMs / 3_600_000);
  const m = Math.floor((totalMs % 3_600_000) / 60_000);
  const s = Math.floor((totalMs % 60_000) / 1000);
  const ms3 = totalMs % 1000;
  const pad = (n: number, w = 2) => String(n).padStart(w, "0");
  return h > 0
    ? `${pad(h)}:${pad(m)}:${pad(s)}.${pad(ms3, 3)}`
    : `${pad(m)}:${pad(s)}.${pad(ms3, 3)}`;
}

/** 去掉模型名里的括号副注，用于首屏胶囊与底栏摘要。 */
export function shortModelName(model: ModelInfo | undefined): string {
  if (!model) return "默认模型";
  return model.name.replace(/（.*?）|\(.*?\)/g, "").trim() || model.name;
}

export function languageLabel(lang: Language): string {
  return LANGUAGE_OPTIONS.find((o) => o.value === lang)?.label ?? lang;
}
