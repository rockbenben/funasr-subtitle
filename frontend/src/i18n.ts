import { messages } from "./messages.ts";

export const locales = { "zh-Hans": "简体中文", "zh-Hant": "繁體中文", en: "English" };
export type Locale = keyof typeof locales;
type Message = keyof typeof messages;
const storageKey = "funasr-subtitle.locale";

export function resolveLocale(saved: string | null, browser: string): Locale {
  if (saved === "zh-Hans" || saved === "zh-Hant" || saved === "en") return saved;
  if (/^zh-(hant|tw|hk|mo)(-|$)/i.test(browser)) return "zh-Hant";
  return /^en(-|$)/i.test(browser) ? "en" : "zh-Hans";
}

function initialLocale(): Locale {
  if (typeof window === "undefined") return "zh-Hans";
  let saved = null;
  try {
    saved = window.localStorage.getItem(storageKey);
  } catch {
    // Storage may be disabled in private windows.
  }
  return resolveLocale(saved, window.navigator.language);
}

let current = initialLocale();
export const getLocale = () => current;

export function setLocale(locale: Locale) {
  current = locale;
  try {
    if (typeof window !== "undefined") window.localStorage.setItem(storageKey, locale);
  } catch {
    // The choice still applies for this session.
  }
}

export function t(key: Message, ...args: (string | number)[]): string {
  const text = current === "zh-Hans" ? key : messages[key][current === "en" ? 1 : 0];
  return text.replace(/\{(\d+)\}/g, (token, index) => String(args[Number(index)] ?? token));
}

// Only for service labels and stored UI notices. Never translate user content.
const known = new Map<string, Message>();
for (const key of Object.keys(messages) as Message[]) {
  if (key.includes("{0}")) continue;
  known.set(key, key);
  for (const text of messages[key]) known.set(text, key);
}

export function localize(text: string): string {
  const key = known.get(text);
  if (key) return t(key);
  const limit = /^文件太大（上限 (\d+) MB），先切成小段再试$/.exec(text);
  return limit ? t("文件太大（上限 {0} MB），先切成小段再试", limit[1]) : text;
}
