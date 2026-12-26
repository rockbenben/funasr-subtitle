import { t, locales, type Locale, localize } from "./i18n.ts";
import { useCallback, useEffect, useState } from "react";
import {
  Alert,
  App as AntApp,
  Button,
  Dropdown,
  Flex,
  Popconfirm,
  Progress,
  Segmented,
  Tooltip,
} from "antd";
import {
  AudioOutlined,
  CloudDownloadOutlined,
  DesktopOutlined,
  GlobalOutlined,
  PoweroffOutlined,
  ReloadOutlined,
  SlidersOutlined,
} from "@ant-design/icons";
import { shutdown } from "./api";
import BatchStage from "./components/BatchStage";
import QueueStatusPanel from "./components/QueueStatusPanel";
import SettingsDrawer from "./components/SettingsDrawer";
import TranscriptStage from "./components/TranscriptStage";
import { formatSize } from "./format";
import { useBatchQueue } from "./hooks/useBatchQueue";
import { useLiveSession } from "./hooks/useLiveSession";
import { useModels } from "./hooks/useModels";
import type { Mode } from "./hooks/jobs";
import type { Job } from "./types";
import LiveCaptions from "./LiveCaptions";
import { STUDIO } from "./theme";

const ACCEPT_MEDIA = [
  "audio/*",
  "video/*",
  ".mp3", ".m4a", ".aac", ".wav", ".flac", ".ogg", ".oga", ".opus", ".wma",
  ".aiff", ".aif", ".alac", ".ape", ".wv", ".amr", ".ac3", ".mka", ".caf", ".dts",
  ".mp4", ".m4v", ".mkv", ".mov", ".avi", ".wmv", ".flv", ".webm", ".ts", ".m2ts",
  ".mts", ".vob", ".mpg", ".mpeg", ".3gp", ".3g2", ".ogv", ".rmvb", ".asf", ".f4v",
].join(",");

export default function App({ locale, onLocaleChange }: { locale: Locale; onLocaleChange: (value: Locale) => void }) {
  const { message } = AntApp.useApp();
  const [mode, setMode] = useState<Mode>("file");
  const [drawerOpen, setDrawerOpen] = useState(false);

  const modelState = useModels();
  const {
    models, modelsError, compute, defaultFileModelId, prefs, updatePrefs, activeFileModel,
    liveModel, loadModels, hasCustomPrefs, paramSummary, paramSummaryForJob,
  } = modelState;
  const live = useLiveSession(modelState);
  const {
    liveState, setLiveState, isLiveBusy, liveDl, startLiveModelDownload,
    launchLive, closeLive, stopLive, resetLiveToReady,
  } = live;
  const {
    queue, setQueue, modelDl, selectedItem, effectiveSelectedUid, setSelectedUid, isFileBusy,
    windowDragging, fileInputRef, pickerModeRef, enqueueFiles, openFilePicker, clearQueue,
    handleBatchExport, batchExporting, closeFileTracking,
    cancelQueueItem, cancelAllQueue, retryQueueItem, removeQueueItem,
  } = useBatchQueue(mode, setMode, modelState, live);
  const isBusy = isFileBusy || isLiveBusy;

  // 任务或收音运行中拦截误关页。
  useEffect(() => {
    if (!isBusy) return;
    const warn = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = "";
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [isBusy]);

  const switchMode = (nextMode: Mode) => {
    if (isBusy || nextMode === mode) return;
    setMode(nextMode);
  };

  const onShutdown = useCallback(async () => {
    closeLive();
    closeFileTracking();
    try {
      await shutdown();
      message.info(t("服务已停止，可以关闭此页面"));
    } catch {
      // 进程可能在响应前退出。
    }
  }, [closeFileTracking, closeLive, message]);

  const handleJobUpdated = useCallback((updated: Job) => {
    setQueue((prev) =>
      prev.some((it) => it.jobId === updated.id)
        ? prev.map((it) => (it.jobId === updated.id ? { ...it, job: updated } : it))
        : prev,
    );
    setLiveState((prev) =>
      prev.kind === "done" && prev.job.id === updated.id
        ? { ...prev, job: updated }
        : prev,
    );
  }, [setQueue, setLiveState]);

  const hasDoneResult =
    queue.some((it) => it.status === "done") || liveState.kind === "done";

  const canRerun =
    mode === "file" &&
    !isFileBusy &&
    Boolean(selectedItem?.file) &&
    (selectedItem?.status === "done" ||
      selectedItem?.status === "error" ||
      selectedItem?.status === "cancelled");

  const singleItem = queue.length === 1 ? queue[0] : null;
  const isAppendDrag = isFileBusy || queue.length >= 2;

  useEffect(() => {
    const base = "funasr-subtitle";
    if (mode === "live") {
      if (liveState.kind === "live_active") {
        document.title =
          liveState.liveStatus === "recording"
            ? t("正在收音 · {0}", base)
            : t("实时字幕 · {0}", base);
      } else if (liveState.kind === "done") {
        document.title = t("实时字幕结果 · {0}", base);
      } else {
        document.title = t("实时字幕 · {0}", base);
      }
      return;
    }
    if (queue.length >= 2) {
      const doneCount = queue.filter((it) => it.status === "done").length;
      document.title = t("批量转写 ({0}/{1}) · {2}", doneCount, queue.length, base);
      return;
    }
    if (singleItem) {
      document.title = `${singleItem.filename} · ${base}`;
      return;
    }
    document.title = t("{0} · 本地转写，离线出字幕", base);
  }, [locale, liveState, mode, queue, singleItem]);

  return (
    <div className="app-shell">
      <input
        ref={fileInputRef}
        type="file"
        multiple
        accept={ACCEPT_MEDIA}
        style={{ display: "none" }}
        onChange={(e) => {
          const picked = Array.from(e.currentTarget.files ?? []);
          e.currentTarget.value = "";
          if (picked.length > 0) {
            enqueueFiles(picked, pickerModeRef.current === "replace");
          }
        }}
      />

      {windowDragging && (
        <div className="window-drag-veil">
          <div>{isAppendDrag ? t("松开文件，加入转写队列") : t("松开文件，立即生成字幕")}</div>
          <span>
            {isAppendDrag
              ? t("可一次拖入多个音视频，按顺序自动转写")
              : t("支持一次拖入多个 MP4 · MKV · MOV · MP3 · WAV 等常见音视频")}
          </span>
        </div>
      )}

      {/* 全局顶栏：仅 3 个锚点 */}
      <header className="top-rail">
        <span className="brand-mark">
          <span className="brand-badge" aria-hidden="true">
            <svg width="14" height="14" viewBox="0 0 16 16" fill="none">
              <path d="M2.5 6.5v3M5.5 4v8M8.5 2.5v11M11.5 5v6M14 7v2" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
            </svg>
          </span>
          funasr-subtitle
        </span>

        <div className="mode-switch">
          <Segmented
            aria-label={t("工作模式")}
            disabled={isBusy}
            value={mode}
            onChange={(v) => switchMode(v as Mode)}
            options={[
              { label: t("转写文件"), value: "file" },
              { label: t("实时字幕"), value: "live" },
            ]}
          />
        </div>

        <div className="rail-actions">
          <Dropdown
            trigger={["click"]}
            menu={{
              selectable: true,
              selectedKeys: [locale],
              items: Object.entries(locales).map(([key, label]) => ({ key, label })),
              onClick: ({ key }) => onLocaleChange(key as Locale),
            }}
          >
            <button type="button" className="rail-icon-btn" aria-label={t("界面语言")} title={t("界面语言")}>
              <GlobalOutlined />
            </button>
          </Dropdown>
          <Tooltip title={t("转写参数")}>
            <button
              type="button"
              className="rail-icon-btn"
              aria-label={t("转写参数")}
              onClick={() => setDrawerOpen(true)}
            >
              <SlidersOutlined />
              {hasCustomPrefs && mode === "file" && <span className="pref-dot" />}
            </button>
          </Tooltip>

          <Popconfirm
            title={t("停止本地服务？")}
            description={
              hasDoneResult
                ? t("停止后会清除当前页面字幕，请先导出。")
                : t("正在运行的任务会被中断，之后可关闭页面。")
            }
            okText={t("停止服务")}
            cancelText={t("取消")}
            okButtonProps={{ danger: true, variant: "outlined" }}
            onConfirm={onShutdown}
          >
            <Tooltip title={t("停止本地服务")}>
              <button
                type="button"
                className="rail-icon-btn is-danger"
                aria-label={t("停止本地服务")}
              >
                <PoweroffOutlined />
              </button>
            </Tooltip>
          </Popconfirm>
        </div>
      </header>

      {/* 独占主舞台 */}
      <main className="stage-main">
        {mode === "file" ? (
          modelsError && queue.length === 0 ? (
            <div className="stage-centered">
              <div className="focus-panel">
                <Alert
                  type="error"
                  showIcon
                  title={localize(modelsError)}
                  action={
                    <Button
                      size="small"
                      icon={<ReloadOutlined />}
                      onClick={() => void loadModels()}
                    >
                      {t("重试")}
                    </Button>
                  }
                />
              </div>
            </div>
          ) : queue.length >= 2 ? (
            <BatchStage
              queue={queue}
              selectedUid={effectiveSelectedUid}
              onSelect={setSelectedUid}
              modelDl={modelDl}
              exporting={batchExporting}
              onExportBatch={(fmt) => void handleBatchExport(fmt)}
              onAddFiles={() => openFilePicker("append")}
              onCancelItem={(uid) => void cancelQueueItem(uid)}
              onRemoveItem={removeQueueItem}
              onRetryItem={retryQueueItem}
              onCancelAll={() => void cancelAllQueue()}
              onClearAll={clearQueue}
              onOpenSettings={() => setDrawerOpen(true)}
              onJobUpdated={handleJobUpdated}
              paramSummaryForJob={paramSummaryForJob}
            />
          ) : singleItem ? (
            singleItem.status === "done" && singleItem.job ? (
              <TranscriptStage
                key={singleItem.job.id}
                job={singleItem.job}
                restored={Boolean(singleItem.restored)}
                file={singleItem.file}
                notice={singleItem.notice}
                noticeDetail={singleItem.noticeDetail}
                paramSummary={paramSummaryForJob(singleItem.job)}
                onJobUpdated={handleJobUpdated}
                onOpenSettings={() => setDrawerOpen(true)}
                onNewTask={() => openFilePicker("replace")}
              />
            ) : (
              <div className="stage-centered">
                <QueueStatusPanel
                  item={singleItem}
                  queue={queue}
                  modelDl={modelDl}
                  onCancelItem={(uid) => void cancelQueueItem(uid)}
                  onCancelDownload={() => void cancelAllQueue()}
                  onRetryItem={retryQueueItem}
                  onPickNewFile={() => openFilePicker("replace")}
                />
              </div>
            )
          ) : (
            /* State 0：就绪画布 */
            <div className="stage-centered">
              <div className="drop-shell">
                <div className={`drop-canvas${windowDragging ? " is-dragging" : ""}`}>
                  <span className="drop-glyph" aria-hidden="true">
                    <svg width="26" height="26" viewBox="0 0 24 24" fill="none">
                      <path d="M4 10v4M8 7v10M12 4v16M16 7v10M20 10v4" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
                    </svg>
                  </span>
                  <h1 className="drop-title">
                    <button
                      type="button"
                      className="drop-canvas-btn"
                      aria-describedby="drop-canvas-desc"
                      onClick={() => openFilePicker("replace")}
                    >
                      {t("拖入音视频，立即生成字幕")}
                    </button>
                  </h1>
                  <p className="drop-subtitle" id="drop-canvas-desc">
                    {t("支持单个或多个本地文件排队转写，纯离线不上传")}
                  </p>
                  <ul className="drop-format-chips" role="list" aria-label={t("支持常见音视频格式")}>
                    <li className="format-chip">MP4</li>
                    <li className="format-chip">MKV</li>
                    <li className="format-chip">MOV</li>
                    <li className="format-chip">MP3</li>
                    <li className="format-chip">WAV</li>
                  </ul>
                </div>
              </div>

              <button
                type="button"
                className="param-pill"
                onClick={() => setDrawerOpen(true)}
              >
                <span>{paramSummary}</span>
                <span className="param-pill-action">{t("调整参数 ▾")}</span>
              </button>

              {activeFileModel && !activeFileModel.downloaded && (
                <p className="first-run-hint">
                  {t("首次使用将自动联网下载模型（约 {0}），之后完全离线", formatSize(activeFileModel.size_mb))}
                </p>
              )}
            </div>
          )
        ) : liveState.kind === "live_active" ? (
          <LiveCaptions
            segments={liveState.job?.segments ?? []}
            active={liveState.liveStatus === "recording"}
            stopping={liveState.liveStatus === "stopping"}
            status={
              liveState.liveStatus === "starting"
                ? t("正在准备收音与加载模型…")
                : liveState.liveStatus === "stopping"
                  ? t("正在补完尾字…")
                  : t("正在收音 · {0}", liveState.source === "microphone" ? t("麦克风") : t("电脑声音"))
            }
            onStop={stopLive}
          />
        ) : liveState.kind === "done" ? (
          <TranscriptStage
            job={liveState.job}
            restored={liveState.restored}
            file={null}
            notice={liveState.notice}
            noticeDetail={liveState.noticeDetail}
            paramSummary={paramSummaryForJob(liveState.job)}
            onJobUpdated={handleJobUpdated}
            onOpenSettings={() => setDrawerOpen(true)}
            onNewTask={resetLiveToReady}
          />
        ) : liveState.kind === "error" ? (
          <div className="stage-centered">
            <section className="focus-panel" role="alert">
              {liveState.filename && (
                <div className="focus-filename mono">{localize(liveState.filename)}</div>
              )}
              <div className="focus-heading">
                <h1>{t("转写未能完成")}</h1>
              </div>
              <span style={{ color: STUDIO.textDim, fontSize: "0.875rem", lineHeight: 1.6 }}>
                {localize(liveState.message)}
              </span>
              {liveState.detail && (
                <details className="error-details">
                  <summary>{t("查看详情")}</summary>
                  <pre className="mono" tabIndex={0}>{liveState.detail}</pre>
                </details>
              )}
              <Flex gap={10} wrap>
                <Button onClick={resetLiveToReady}>{t("返回实时字幕")}</Button>
              </Flex>
            </section>
          </div>
        ) : (
          /* State 3A：实时字幕待命 */
          <div className="stage-centered">
            {liveModel && !liveModel.downloaded ? (
              <section className="focus-panel">
                <div className="focus-heading">
                  <h1>{t("先下载中文实时模型")}</h1>
                  <span className="drawer-hint mono">{t("约 {0}", formatSize(liveModel.size_mb))}</span>
                </div>
                <span className="drawer-hint">
                  {t("实时字幕使用独立的流式中文模型，首次下载后即可离线实时转写。")}
                </span>
                {liveDl.active && (
                  <div>
                    <Progress
                      percent={Math.round(liveDl.percent)}
                      strokeColor={STUDIO.accent}
                      status="active"
                    />
                    <span className="drawer-hint mono">{liveDl.detail}</span>
                  </div>
                )}
                {liveDl.error && (
                  <Alert
                    type="error"
                    showIcon
                    title={localize(liveDl.error)}
                    description={
                      liveDl.errorDetail ? (
                        <details className="error-details">
                          <summary>{t("查看详情")}</summary>
                          <pre className="mono" tabIndex={0}>{liveDl.errorDetail}</pre>
                        </details>
                      ) : undefined
                    }
                  />
                )}
                <div>
                  <Button
                    color="primary"
                    variant="solid"
                    icon={<CloudDownloadOutlined />}
                    loading={liveDl.active}
                    onClick={() => void startLiveModelDownload()}
                  >
                    {liveDl.active ? t("正在下载…") : t("下载实时模型")}
                  </Button>
                </div>
              </section>
            ) : (
              <>
                <h1 className="visually-hidden">{t("实时字幕")}</h1>
                <div className="live-launch-grid">
                  <button
                    type="button"
                    className="live-launch-card"
                    disabled={!liveModel}
                    onClick={() => !isFileBusy && launchLive("microphone", closeFileTracking)}
                  >
                    <span className="live-launch-icon" aria-hidden="true">
                      <AudioOutlined />
                    </span>
                    <span className="live-launch-title">{t("麦克风收音")}</span>
                    <span className="live-launch-desc">
                      {t("收录线下课堂、口述或现场声音，边说边出字")}
                    </span>
                  </button>

                  <button
                    type="button"
                    className="live-launch-card"
                    disabled={!liveModel}
                    onClick={() => !isFileBusy && launchLive("system", closeFileTracking)}
                  >
                    <span className="live-launch-icon" aria-hidden="true">
                      <DesktopOutlined />
                    </span>
                    <span className="live-launch-title">{t("电脑声音收音")}</span>
                    <span className="live-launch-desc">
                      {t("共享网课标签页或屏幕音频，推荐 Chrome 或 Edge")}
                    </span>
                  </button>
                </div>
                <span className="drawer-hint">
                  {t("中文实时识别 · 仅本机处理 · 录音不保存 · 停止后可直接导出")}
                </span>
              </>
            )}
          </div>
        )}
      </main>

      <SettingsDrawer
        open={drawerOpen}
        onClose={() => setDrawerOpen(false)}
        mode={mode}
        models={models}
        defaultFileModelId={defaultFileModelId}
        prefs={prefs}
        onChangePrefs={updatePrefs}
        compute={compute}
        running={isBusy}
        canRerun={canRerun}
        onRerun={() => {
          if (selectedItem) retryQueueItem(selectedItem.uid);
        }}
        onModelsChanged={() => void loadModels()}
      />
    </div>
  );
}
