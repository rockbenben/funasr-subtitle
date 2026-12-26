import { t, localize } from "./i18n.ts";
import type { Language, ModelInfo } from "./types";
import { languageOptions } from "./labels.ts";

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
  if (!model) return t("默认模型");
  return localize(model.name.replace(/（.*?）|\(.*?\)/g, "").trim() || model.name);
}

export function languageLabel(lang: Language): string {
  return languageOptions().find((o) => o.value === lang)?.label ?? lang;
}

/** 拆分主文件名与扩展名，用于单行截断时保留后缀可见。 */
export function splitFilename(filename: string): [stem: string, ext: string] {
  const m = /^(.+)(\.[a-zA-Z0-9]{1,8})$/.exec(filename);
  return m ? [m[1], m[2]] : [filename, ""];
}
