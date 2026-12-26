import { t } from "./i18n.ts";

import type { Language, Stage } from "./types";

export function languageOptions(): { value: Language; label: string }[] {
  return [
    { value: "auto", label: t("自动") },
    { value: "zh", label: t("中文") },
    { value: "yue", label: t("粤语") },
    { value: "en", label: t("英语") },
    { value: "ja", label: t("日语") },
    { value: "ko", label: t("韩语") },
  ];
}

// 阶段名给人看，不写流水线内部词（解码/组装）。
export function stageLabels(): Record<Stage, string> {
  return {
    decoding: t("读音频"),
    vad: t("找语音"),
    asr: t("转文字"),
    punc: t("加标点"),
    diar: t("分说话人"),
    assembling: t("写字幕"),
  };
}
