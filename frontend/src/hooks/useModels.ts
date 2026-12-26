import { t, getLocale, localize } from "../i18n.ts";
import { useCallback, useEffect, useMemo, useState } from "react";
import { getModels, SubtitleApiError } from "../api";
import { DEFAULT_PREFS, loadStoredPrefs, saveStoredPrefs, type UserPrefs } from "../components/SettingsDrawer";
import { languageLabel, shortModelName } from "../format";
import type { Job, Language, ModelInfo } from "../types";

export type ModelState = ReturnType<typeof useModels>;

export function useModels() {
  const [models, setModels] = useState<ModelInfo[]>([]);
  const [defaultFileModelId, setDefaultFileModelId] = useState("");
  const [modelsError, setModelsError] = useState<string | null>(null);
  const [compute, setCompute] = useState("CPU");
  const [prefs, setPrefs] = useState<UserPrefs>(loadStoredPrefs);

  const loadModels = useCallback(async () => {
    setModelsError(null);
    try {
      const res = await getModels();
      setModels(res.models);
      setDefaultFileModelId(res.default_id);
      if (res.compute) setCompute(res.compute);
      setPrefs((prev) => {
        const validFileModel = res.models.some((m) => !m.streaming && m.id === prev.fileModelId);
        const nextModelId = validFileModel ? prev.fileModelId : res.default_id;
        const selected = res.models.find((m) => m.id === nextModelId);
        const nextDiar = prev.diarization && Boolean(selected?.diarization);
        if (nextModelId === prev.fileModelId && nextDiar === prev.diarization) return prev;
        const next = { ...prev, fileModelId: nextModelId, diarization: nextDiar };
        saveStoredPrefs(next);
        return next;
      });
    } catch (e) {
      setModelsError(
        e instanceof SubtitleApiError ? localize(e.message) : t("连不上本地服务，后台可能尚未启动。"),
      );
    }
  }, []);

  useEffect(() => void loadModels(), [loadModels]);

  const updatePrefs = useCallback((patch: Partial<UserPrefs>) => {
    setPrefs((prev) => {
      const next = { ...prev, ...patch };
      saveStoredPrefs(next);
      return next;
    });
  }, []);

  const activeFileModelId = prefs.fileModelId || defaultFileModelId;
  const activeFileModel = useMemo(
    () => models.find((m) => !m.streaming && m.id === activeFileModelId),
    [models, activeFileModelId],
  );
  const liveModel = useMemo(() => models.find((m) => m.streaming), [models]);

  const hasCustomPrefs = useMemo(() => {
    const modelChanged = Boolean(
      defaultFileModelId && activeFileModelId && activeFileModelId !== defaultFileModelId,
    );
    return (
      prefs.language !== DEFAULT_PREFS.language ||
      modelChanged ||
      prefs.diarization !== DEFAULT_PREFS.diarization ||
      prefs.hotwords.trim() !== "" ||
      prefs.maxChars !== DEFAULT_PREFS.maxChars ||
      prefs.pauseMs !== DEFAULT_PREFS.pauseMs ||
      prefs.itn !== DEFAULT_PREFS.itn ||
      prefs.punctuation !== DEFAULT_PREFS.punctuation
    );
  }, [activeFileModelId, defaultFileModelId, prefs]);

  const locale = getLocale();
  const paramSummary = useMemo(() => {
    const parts: string[] = [
      prefs.language === "auto" ? t("自动语言") : languageLabel(prefs.language),
      shortModelName(activeFileModel),
    ];
    if (prefs.diarization && activeFileModel?.diarization) parts.push(t("区分说话人"));
    if (prefs.maxChars !== DEFAULT_PREFS.maxChars) {
      parts.push(prefs.maxChars === 0 ? t("不限行宽") : t("每行 {0} 字", prefs.maxChars));
    }
    if (prefs.pauseMs > 0) parts.push(t("停顿 {0}ms", prefs.pauseMs));
    if (prefs.punctuation !== "auto") {
      parts.push(prefs.punctuation === "on" ? t("强加标点") : t("无标点"));
    }
    if (!prefs.itn) parts.push(t("保留中文数字"));
    return parts.join(" · ");
  }, [locale, activeFileModel, prefs]);

  const paramSummaryForJob = useCallback(
    (job: Job) => {
      if (job.source && job.source !== "file") {
        return t("中文实时字幕 · 每行 {0} 字", job.options.max_chars ?? 30);
      }
      const usedModel = models.find((m) => m.id === job.options.model_id);
      const parts = [
        job.options.language === "auto"
          ? t("自动语言")
          : languageLabel(job.options.language as Language),
        shortModelName(usedModel),
        job.options.max_chars === 0 ? t("不限行宽") : t("每行 {0} 字", job.options.max_chars ?? 30),
      ];
      if (job.options.diarization) parts.push(t("区分说话人"));
      return parts.join(" · ");
    },
    [models],
  );

  return {
    models, setModels, modelsError, compute, defaultFileModelId, prefs, updatePrefs,
    activeFileModelId, activeFileModel, liveModel, loadModels, hasCustomPrefs,
    paramSummary, paramSummaryForJob,
  };
}
