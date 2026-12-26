import { t, getLocale, localize } from "../i18n.ts";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import {
  Alert,
  App as AntApp,
  Button,
  Drawer,
  Flex,
  Input,
  InputNumber,
  Progress,
  Radio,
  Segmented,
  Switch,
  Tag,
} from "antd";
import { CheckOutlined, CloudDownloadOutlined, RightOutlined } from "@ant-design/icons";
import { downloadModel, subscribeModelDownload, SubtitleApiError, type WsHandle } from "../api";
import { formatSize } from "../format";
import { languageOptions } from "../labels";
import { STUDIO } from "../theme";
import type { Language, ModelInfo } from "../types";

export interface UserPrefs {
  language: Language;
  fileModelId: string;
  diarization: boolean;
  hotwords: string;
  maxChars: number;
  pauseMs: number;
  itn: boolean;
  punctuation: "auto" | "on" | "off";
}

export const DEFAULT_PREFS: UserPrefs = {
  language: "auto",
  fileModelId: "",
  diarization: false,
  hotwords: "",
  maxChars: 30,
  pauseMs: 0,
  itn: true,
  punctuation: "auto",
};

const PREFS_KEY = "funasr-subtitle.prefs.v1";

export function loadStoredPrefs(): UserPrefs {
  try {
    const raw = window.localStorage.getItem(PREFS_KEY);
    if (!raw) return DEFAULT_PREFS;
    const parsed = JSON.parse(raw) as Partial<UserPrefs>;
    return {
      language: parsed.language ?? DEFAULT_PREFS.language,
      fileModelId: typeof parsed.fileModelId === "string" ? parsed.fileModelId : "",
      diarization: Boolean(parsed.diarization),
      hotwords: typeof parsed.hotwords === "string" ? parsed.hotwords : "",
      maxChars: typeof parsed.maxChars === "number" ? parsed.maxChars : DEFAULT_PREFS.maxChars,
      pauseMs: typeof parsed.pauseMs === "number" ? parsed.pauseMs : DEFAULT_PREFS.pauseMs,
      itn: typeof parsed.itn === "boolean" ? parsed.itn : DEFAULT_PREFS.itn,
      punctuation:
        parsed.punctuation === "on" || parsed.punctuation === "off"
          ? parsed.punctuation
          : "auto",
    };
  } catch {
    return DEFAULT_PREFS;
  }
}

export function saveStoredPrefs(prefs: UserPrefs) {
  try {
    window.localStorage.setItem(PREFS_KEY, JSON.stringify(prefs));
  } catch {
    // 隐私模式禁用存储时忽略持久化失败。
  }
}

interface Props {
  open: boolean;
  onClose: () => void;
  mode: "file" | "live";
  models: ModelInfo[];
  defaultFileModelId: string;
  prefs: UserPrefs;
  onChangePrefs: (patch: Partial<UserPrefs>) => void;
  compute: string;
  running: boolean;
  canRerun: boolean;
  onRerun: () => void;
  onModelsChanged: () => void;
}

const pausePresets = () => [
  { label: t("关闭"), value: 0 },
  { label: "300ms", value: 300 },
  { label: "500ms", value: 500 },
];

export default function SettingsDrawer({
  open,
  onClose,
  mode,
  models,
  defaultFileModelId,
  prefs,
  onChangePrefs,
  compute,
  running,
  canRerun,
  onRerun,
  onModelsChanged,
}: Props) {
  const { message } = AntApp.useApp();
  const idPrefix = useId();
  const langLabelId = `${idPrefix}-lang`;
  const modelRadioName = `${idPrefix}-model`;
  const hotwordsId = `${idPrefix}-hotwords`;
  const diarId = `${idPrefix}-diar`;
  const diarHintId = `${idPrefix}-diar-hint`;
  const maxCharsId = `${idPrefix}-max-chars`;
  const maxCharsHintId = `${idPrefix}-max-chars-hint`;
  const puncLabelId = `${idPrefix}-punc`;
  const pauseMsId = `${idPrefix}-pause-ms`;
  const pauseHintId = `${idPrefix}-pause-hint`;
  const itnId = `${idPrefix}-itn`;
  const itnHintId = `${idPrefix}-itn-hint`;
  const [downloadingId, setDownloadingId] = useState<string | null>(null);
  const [dlPercent, setDlPercent] = useState(0);
  const [dlDetail, setDlDetail] = useState("");
  const [dlError, setDlError] = useState<{ msg: string; detail?: string } | null>(null);
  const [diarNotice, setDiarNotice] = useState<string | null>(null);
  const wsRef = useRef<WsHandle | null>(null);
  const settledRef = useRef(false);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      wsRef.current?.close();
    };
  }, []);

  const fileModels = models.filter((m) => !m.streaming);
  const liveModels = models.filter((m) => m.streaming);
  const activeFileModelId = prefs.fileModelId || defaultFileModelId;
  const activeFileModel = fileModels.find((m) => m.id === activeFileModelId);
  const hasDiarizationBackend = fileModels.some((m) => m.diarization);
  const diarModel = fileModels.find((m) => m.diarization);

  const hasAdvancedChanges =
    prefs.maxChars !== DEFAULT_PREFS.maxChars ||
    prefs.pauseMs !== DEFAULT_PREFS.pauseMs ||
    prefs.punctuation !== DEFAULT_PREFS.punctuation ||
    prefs.itn !== DEFAULT_PREFS.itn;

  const startDownload = useCallback(
    async (modelId: string) => {
      if (downloadingId) return;
      setDownloadingId(modelId);
      setDlPercent(0);
      setDlDetail("");
      setDlError(null);
      settledRef.current = false;
      wsRef.current?.close();
      wsRef.current = null;
      try {
        await downloadModel(modelId);
      } catch (e) {
        if (!mountedRef.current) return;
        setDownloadingId(null);
        setDlError({
          msg: e instanceof SubtitleApiError ? localize(e.message) : t("下载请求发送失败。"),
          detail: e instanceof SubtitleApiError ? e.detail : undefined,
        });
        return;
      }
      if (!mountedRef.current) return;
      wsRef.current = subscribeModelDownload(modelId, {
        onEvent: (ev) => {
          if (ev.type === "download") {
            setDlPercent(ev.percent);
            setDlDetail(`${ev.downloaded_mb.toFixed(0)} / ${ev.total_mb.toFixed(0)} MB`);
          } else if (ev.type === "done") {
            settledRef.current = true;
            setDownloadingId(null);
            setDlPercent(100);
            wsRef.current?.close();
            wsRef.current = null;
            message.success(t("模型已就绪"));
            onModelsChanged();
          } else if (ev.type === "error") {
            settledRef.current = true;
            setDownloadingId(null);
            setDlError({
              msg: t("下载失败，请检查网络后重试。"),
              detail: ev.detail ?? undefined,
            });
          }
        },
        onError: () => {
          settledRef.current = true;
          setDownloadingId(null);
          setDlError({ msg: t("连不上后台，下载中断。") });
        },
        onClose: () => {
          if (!settledRef.current) {
            setDownloadingId(null);
            setDlError({ msg: t("下载连接断开，请重试。") });
          }
        },
      });
    },
    [downloadingId, message, onModelsChanged],
  );

  const selectFileModel = (model: ModelInfo) => {
    if (running) return;
    setDiarNotice(null);
    if (prefs.diarization && !model.diarization) {
      onChangePrefs({ fileModelId: model.id, diarization: false });
      setDiarNotice(t("该模型不支持区分说话人，已自动关闭。"));
    } else {
      onChangePrefs({ fileModelId: model.id });
    }
  };

  const toggleDiarization = (checked: boolean) => {
    if (running) return;
    setDiarNotice(null);
    if (checked && !activeFileModel?.diarization && diarModel) {
      onChangePrefs({ diarization: true, fileModelId: diarModel.id });
      setDiarNotice(t("说话人分离需使用 Paraformer，已自动切换模型。"));
      return;
    }
    onChangePrefs({ diarization: checked });
  };

  const visibleModels = mode === "file" ? fileModels : liveModels;
  const pausePresetValue =
    prefs.pauseMs === 0 || prefs.pauseMs === 300 || prefs.pauseMs === 500
      ? prefs.pauseMs
      : -1;

  return (
    <Drawer
      title={mode === "file" ? t("转写参数") : t("实时转写参数")}
      open={open}
      onClose={onClose}
      width={372}
      destroyOnHidden={false}
      footer={
        <Flex vertical gap={12}>
          {mode === "file" && canRerun && !running && (
            <Button
              color="primary"
              variant="solid"
              block
              onClick={() => {
                onClose();
                onRerun();
              }}
            >
              {t("应用参数并重新转写")}
            </Button>
          )}
          <div className="drawer-footer-meta">
            <span>
              {t("运行环境 ·")} {compute.startsWith("GPU") ? t("GPU 加速") : t("CPU 离线")}
            </span>
            <a
              href="https://github.com/rockbenben/funasr-subtitle"
              target="_blank"
              rel="noreferrer"
            >
              GitHub ↗
            </a>
          </div>
        </Flex>
      }
    >
      {mode === "file" && (
        <div className="drawer-section">
          <span id={langLabelId} className="drawer-label">{t("语言")}</span>
          {getLocale() === "en" ? (
            <Radio.Group
              className="audio-language-options"
              aria-labelledby={langLabelId}
              disabled={running}
              value={prefs.language}
              onChange={(e) => onChangePrefs({ language: e.target.value })}
              options={languageOptions()}
            />
          ) : (
            <Segmented
              block
              size="small"
              aria-labelledby={langLabelId}
              disabled={running}
              value={prefs.language}
              onChange={(v) => onChangePrefs({ language: v as Language })}
              options={languageOptions()}
            />
          )}
        </div>
      )}

      <div className="drawer-section">
        {mode === "file" ? (
          <fieldset className="drawer-fieldset">
            <legend className="drawer-label">{t("识别模型")}</legend>
            <div className="model-list">
              {visibleModels.map((model, idx) => {
                const selected = model.id === activeFileModelId;
                const supportsHotwords = /contextual/.test(model.id);
                const isDownloading = downloadingId === model.id;
                const radioId = `${idPrefix}-model-${idx}`;
                return (
                  <div
                    key={model.id}
                    className={`model-option is-selectable${selected ? " is-selected" : ""}`}
                  >
                    <input
                      id={radioId}
                      type="radio"
                      name={modelRadioName}
                      className="model-option-radio"
                      checked={selected}
                      disabled={running}
                      onChange={() => selectFileModel(model)}
                    />
                    <div className="model-option-head">
                      <label htmlFor={radioId} className="model-option-label">
                        <span className="model-option-name">{localize(model.name)}</span>
                        {selected && (
                          <CheckOutlined
                            aria-hidden="true"
                            style={{ color: STUDIO.accent, fontSize: 13 }}
                          />
                        )}
                      </label>
                    </div>
                    <div className="model-option-meta">
                      <span>{t("约 {0}", formatSize(model.size_mb))}</span>
                      {model.downloaded ? (
                        <Tag color="default" style={{ margin: 0, fontSize: 11 }}>
                          {t("已就绪")}
                        </Tag>
                      ) : (
                        <span className="model-option-action">
                          <Button
                            size="small"
                            type="text"
                            icon={<CloudDownloadOutlined />}
                            loading={isDownloading}
                            disabled={Boolean(downloadingId) && !isDownloading}
                            onClick={() => void startDownload(model.id)}
                            style={{ color: STUDIO.accent, paddingInline: 6 }}
                          >
                            {isDownloading ? t("下载中") : t("提前下载")}
                          </Button>
                        </span>
                      )}
                    </div>

                    {isDownloading && (
                      <div style={{ marginTop: 8 }}>
                        <Progress
                          percent={Math.round(dlPercent)}
                          strokeColor={STUDIO.accent}
                          size="small"
                          aria-label={t("下载进度：{0}", localize(model.name))}
                        />
                        {dlDetail && (
                          <span className="mono drawer-hint" style={{ fontSize: 11 }}>
                            {dlDetail}
                          </span>
                        )}
                      </div>
                    )}

                    {selected && supportsHotwords && (
                      <div className="model-hotword-box">
                        <Flex vertical gap={6}>
                          <label htmlFor={hotwordsId} className="drawer-label">
                            {t("热词（空格分隔，可不填）")}
                          </label>
                          <Input
                            id={hotwordsId}
                            value={prefs.hotwords}
                            disabled={running}
                            placeholder={t("如：专有名词 人名 产品名")}
                            onChange={(e) => onChangePrefs({ hotwords: e.target.value })}
                          />
                        </Flex>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          </fieldset>
        ) : (
          <>
            <span className="drawer-label">{t("中文实时模型")}</span>
            <div className="model-list">
              {visibleModels.map((model) => {
                const isDownloading = downloadingId === model.id;
                return (
                  <div key={model.id} className="model-option is-selected">
                    <div className="model-option-head">
                      <span className="model-option-name">{localize(model.name)}</span>
                      <CheckOutlined
                        aria-hidden="true"
                        style={{ color: STUDIO.accent, fontSize: 13 }}
                      />
                    </div>
                    <div className="model-option-meta">
                      <span>{t("约 {0}", formatSize(model.size_mb))}</span>
                      {model.downloaded ? (
                        <Tag color="default" style={{ margin: 0, fontSize: 11 }}>
                          {t("已就绪")}
                        </Tag>
                      ) : (
                        <Button
                          size="small"
                          type="text"
                          icon={<CloudDownloadOutlined />}
                          loading={isDownloading}
                          disabled={Boolean(downloadingId) && !isDownloading}
                          onClick={() => void startDownload(model.id)}
                          style={{ color: STUDIO.accent, paddingInline: 6 }}
                        >
                          {isDownloading ? t("下载中") : t("提前下载")}
                        </Button>
                      )}
                    </div>

                    {isDownloading && (
                      <div style={{ marginTop: 8 }}>
                        <Progress
                          percent={Math.round(dlPercent)}
                          strokeColor={STUDIO.accent}
                          size="small"
                          aria-label={t("下载进度：{0}", localize(model.name))}
                        />
                        {dlDetail && (
                          <span className="mono drawer-hint" style={{ fontSize: 11 }}>
                            {dlDetail}
                          </span>
                        )}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          </>
        )}

        {dlError && (
          <Alert
            type="error"
            showIcon
            title={localize(dlError.msg)}
            description={
              dlError.detail ? (
                <details className="error-details">
                  <summary>{t("查看详情")}</summary>
                  <pre className="mono" tabIndex={0}>{dlError.detail}</pre>
                </details>
              ) : undefined
            }
          />
        )}
      </div>

      {mode === "file" && hasDiarizationBackend && (
        <div className="drawer-section">
          <div className="drawer-toggle-row">
            <Flex vertical gap={2}>
              <label htmlFor={diarId} style={{ fontSize: 13.5, fontWeight: 500, cursor: "pointer" }}>
                {t("区分说话人")}
              </label>
              <span id={diarHintId} className="drawer-hint">
                {t("在字幕中标注 [spk0]、[spk1]")}
              </span>
            </Flex>
            <Switch
              id={diarId}
              aria-describedby={diarHintId}
              checked={prefs.diarization}
              disabled={running}
              onChange={toggleDiarization}
            />
          </div>
          {diarNotice && (
            <span className="drawer-hint" role="status" style={{ color: STUDIO.accent }}>
              {diarNotice}
            </span>
          )}
        </div>
      )}

      {mode === "file" ? (
        <div className="drawer-section">
          <details className="drawer-accordion" open={hasAdvancedChanges}>
            <summary>
              <span>{t("字幕断句与格式")}{hasAdvancedChanges ? t(" · 已自定义") : ""}</span>
              <RightOutlined className="accordion-chevron" aria-hidden="true" />
            </summary>
            <div className="drawer-accordion-body">
              <Flex vertical gap={6}>
                <Flex justify="space-between" align="center">
                  <label htmlFor={maxCharsId} className="drawer-label">{t("每行最多字数")}</label>
                  <span id={maxCharsHintId} className="drawer-hint">{t("0 = 不限")}</span>
                </Flex>
                <InputNumber
                  id={maxCharsId}
                  aria-describedby={maxCharsHintId}
                  disabled={running}
                  min={0}
                  max={100}
                  value={prefs.maxChars}
                  onChange={(v) => onChangePrefs({ maxChars: v == null ? prefs.maxChars : v })}
                  style={{ width: "100%" }}
                />
              </Flex>

              <Flex vertical gap={6}>
                <span id={puncLabelId} className="drawer-label">{t("标点模式")}</span>
                <Segmented
                  block
                  size="small"
                  aria-labelledby={puncLabelId}
                  disabled={running}
                  value={prefs.punctuation}
                  onChange={(v) => onChangePrefs({ punctuation: v as "auto" | "on" | "off" })}
                  options={[
                    { label: t("自动"), value: "auto" },
                    { label: t("加标点"), value: "on" },
                    { label: t("不加标点"), value: "off" },
                  ]}
                />
                <span className="drawer-hint">{t("自动模式对中文加标点，对英文按停顿切句。")}</span>
              </Flex>

              <Flex vertical gap={6}>
                <label htmlFor={pauseMsId} className="drawer-label">{t("按停顿断句（毫秒）")}</label>
                <span id={pauseHintId} className="drawer-hint">
                  {t("说话停顿超过该时长优先断行；最小有效值约 150ms，0 表示关闭。")}
                </span>
                <Segmented
                  block
                  size="small"
                  aria-label={t("按停顿断句预设")}
                  disabled={running}
                  value={pausePresetValue}
                  onChange={(v) => {
                    const num = Number(v);
                    if (num >= 0) onChangePrefs({ pauseMs: num });
                  }}
                  options={[
                    ...pausePresets(),
                    ...(pausePresetValue === -1 ? [{ label: t("自定义"), value: -1 }] : []),
                  ]}
                />
                <InputNumber
                  id={pauseMsId}
                  aria-describedby={pauseHintId}
                  disabled={running}
                  min={0}
                  max={5000}
                  step={50}
                  value={prefs.pauseMs}
                  onChange={(v) => onChangePrefs({ pauseMs: v == null ? prefs.pauseMs : v })}
                  style={{ width: "100%" }}
                />
              </Flex>

              <div className="drawer-toggle-row">
                <Flex vertical gap={2}>
                  <label htmlFor={itnId} style={{ fontSize: 13, cursor: "pointer" }}>
                    {t("数字转阿拉伯数字")}
                  </label>
                  <span id={itnHintId} className="drawer-hint">
                    {t("「二零二五年」写为 2025年")}
                  </span>
                </Flex>
                <Switch
                  id={itnId}
                  aria-describedby={itnHintId}
                  checked={prefs.itn}
                  disabled={running}
                  onChange={(v) => onChangePrefs({ itn: v })}
                />
              </div>
            </div>
          </details>
        </div>
      ) : (
        <div className="drawer-section">
          <Flex vertical gap={6}>
            <Flex justify="space-between" align="center">
              <label htmlFor={maxCharsId} className="drawer-label">{t("每行最多字数")}</label>
              <span id={maxCharsHintId} className="drawer-hint">{t("0 = 不限")}</span>
            </Flex>
            <InputNumber
              id={maxCharsId}
              aria-describedby={maxCharsHintId}
              disabled={running}
              min={0}
              max={100}
              value={prefs.maxChars}
              onChange={(v) => onChangePrefs({ maxChars: v == null ? prefs.maxChars : v })}
              style={{ width: "100%" }}
            />
          </Flex>
          <span className="drawer-hint">
            {t("实时模式仅支持中文，暂不加标点与区分说话人；时间按收音块估算，精确对轴请用文件转写。")}
          </span>
        </div>
      )}
    </Drawer>
  );
}
