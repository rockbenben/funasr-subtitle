import { t, localize } from "../i18n.ts";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Alert, App as AntApp, Button, Dropdown, Tooltip, type MenuProps } from "antd";
import {
  CaretRightOutlined,
  CheckOutlined,
  CopyOutlined,
  DownOutlined,
  DownloadOutlined,
  EditOutlined,
  PauseOutlined,
  PlusOutlined,
} from "@ant-design/icons";
import {
  exportJobFile,
  SubtitleApiError,
  triggerBlobDownload,
  updateJobSegments,
} from "../api";
import { formatTimestamp, splitFilename } from "../format";
import type { ExportFormat, Job, Segment } from "../types";

const TRANSLATOR_URL = "https://tools.newzone.top/zh/subtitle-translator";

interface Props {
  job: Job;
  restored: boolean;
  file: File | null;
  notice?: string | null;
  noticeDetail?: string | null;
  paramSummary: string;
  embedded?: boolean;
  onJobUpdated: (job: Job) => void;
  onOpenSettings: () => void;
  onNewTask: () => void;
}

export default function TranscriptStage({
  job,
  restored,
  file,
  notice,
  noticeDetail,
  paramSummary,
  embedded = false,
  onJobUpdated,
  onOpenSettings,
  onNewTask,
}: Props) {
  const { message } = AntApp.useApp();
  const [copied, setCopied] = useState(false);
  const [copyAnnouncement, setCopyAnnouncement] = useState("");
  const lastCopyAnnounceRef = useRef("");
  const [exporting, setExporting] = useState(false);
  const [playingIdx, setPlayingIdx] = useState<number | null>(null);
  const [editingIdx, setEditingIdx] = useState<number | null>(null);
  const [editingText, setEditingText] = useState("");
  const [renamingSpeaker, setRenamingSpeaker] = useState<{ idx: number; from: string } | null>(null);
  const [speakerDraft, setSpeakerDraft] = useState("");
  const [savingEdit, setSavingEdit] = useState(false);
  const savingRef = useRef(false);
  const cancelEditRef = useRef(false);
  const cancelSpeakerRef = useRef(false);
  const listRef = useRef<HTMLDivElement | null>(null);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const stopTimer = useRef<number | null>(null);
  const copyTimer = useRef<number | null>(null);

  const isLiveResult = Boolean(job.source && job.source !== "file");
  const fullText = useMemo(() => job.segments.map((s) => s.text).join("\n"), [job.segments]);
  const audioUrl = useMemo(() => (file && !isLiveResult ? URL.createObjectURL(file) : null), [file, isLiveResult]);

  useEffect(() => {
    return () => {
      if (audioUrl) URL.revokeObjectURL(audioUrl);
    };
  }, [audioUrl]);

  const stopAudio = useCallback(() => {
    if (stopTimer.current !== null) {
      window.clearTimeout(stopTimer.current);
      stopTimer.current = null;
    }
    audioRef.current?.pause();
    setPlayingIdx(null);
  }, []);

  const clearCopyTimer = useCallback(() => {
    if (copyTimer.current !== null) {
      window.clearTimeout(copyTimer.current);
      copyTimer.current = null;
    }
  }, []);

  useEffect(() => {
    stopAudio();
    clearCopyTimer();
    setCopied(false);
    setCopyAnnouncement("");
    setEditingIdx(null);
    setRenamingSpeaker(null);
    if (listRef.current) listRef.current.scrollTop = 0;
    return () => {
      stopAudio();
      clearCopyTimer();
    };
  }, [clearCopyTimer, job.id, stopAudio]);

  const startEditCue = useCallback((idx: number, currentText: string) => {
    cancelEditRef.current = false;
    setRenamingSpeaker(null);
    setEditingIdx(idx);
    setEditingText(currentText);
  }, []);

  const cancelEditCue = useCallback(() => {
    cancelEditRef.current = true;
    setEditingIdx(null);
    setEditingText("");
  }, []);

  const commitEditCue = useCallback(
    async (idx: number) => {
      if (cancelEditRef.current) {
        cancelEditRef.current = false;
        return;
      }
      if (savingRef.current) return;
      const seg = job.segments[idx];
      const cleaned = editingText.trim();
      setEditingIdx(null);
      setEditingText("");
      if (!seg || !cleaned || cleaned === seg.text) return;
      savingRef.current = true;
      setSavingEdit(true);
      try {
        const updated = await updateJobSegments(job.id, {
          edits: [{ index: idx, text: cleaned }],
        });
        onJobUpdated(updated);
      } catch (e) {
        message.error(
          e instanceof SubtitleApiError ? localize(e.message) : t("保存修改失败，请重试。"),
        );
      } finally {
        savingRef.current = false;
        setSavingEdit(false);
      }
    },
    [editingText, job.id, job.segments, message, onJobUpdated],
  );

  const startRenameSpeaker = useCallback((idx: number, speaker: string) => {
    cancelSpeakerRef.current = false;
    setEditingIdx(null);
    setRenamingSpeaker({ idx, from: speaker });
    setSpeakerDraft(speaker);
  }, []);

  const cancelRenameSpeaker = useCallback(() => {
    cancelSpeakerRef.current = true;
    setRenamingSpeaker(null);
    setSpeakerDraft("");
  }, []);

  const commitRenameSpeaker = useCallback(async () => {
    if (cancelSpeakerRef.current) {
      cancelSpeakerRef.current = false;
      return;
    }
    if (savingRef.current || !renamingSpeaker) return;
    const { from } = renamingSpeaker;
    const nextName = speakerDraft.trim();
    setRenamingSpeaker(null);
    setSpeakerDraft("");
    if (!nextName || nextName === from) return;
    savingRef.current = true;
    setSavingEdit(true);
    try {
      const updated = await updateJobSegments(job.id, {
        speaker_renames: { [from]: nextName },
      });
      onJobUpdated(updated);
      message.success(t("已将 {0} 替换为 {1}", from, nextName));
    } catch (e) {
      message.error(
        e instanceof SubtitleApiError ? localize(e.message) : t("重命名说话人失败，请重试。"),
      );
    } finally {
      savingRef.current = false;
      setSavingEdit(false);
    }
  }, [job.id, message, onJobUpdated, renamingSpeaker, speakerDraft]);

  const playCue = useCallback(
    (idx: number) => {
      const seg = job.segments[idx];
      const audio = audioRef.current;
      if (!seg || !audio || !audioUrl) return;
      if (playingIdx === idx) {
        stopAudio();
        return;
      }
      stopAudio();
      audio.currentTime = seg.start_ms / 1000;
      void audio.play().catch(() => {
        message.error(t("这段音频无法播放，请换个文件试试"));
      });
      setPlayingIdx(idx);
      stopTimer.current = window.setTimeout(
        stopAudio,
        Math.max(0, seg.end_ms - seg.start_ms),
      );
    },
    [audioUrl, job.segments, message, playingIdx, stopAudio],
  );

  const onCueRowClick = useCallback(
    (idx: number) => {
      if (editingIdx === idx || renamingSpeaker?.idx === idx) return;
      if (window.getSelection()?.toString()) return;
      playCue(idx);
    },
    [editingIdx, playCue, renamingSpeaker?.idx],
  );

  const triggerDownload = useCallback(
    async (fmt: ExportFormat) => {
      if (exporting) return;
      setExporting(true);
      try {
        const { blob, filename } = await exportJobFile(job.id, fmt, job.filename);
        triggerBlobDownload(blob, filename);
        message.info(t("已开始下载 .{0}", fmt));
      } catch (e) {
        message.error(
          e instanceof SubtitleApiError ? localize(e.message) : t("导出失败，请重试。"),
        );
      } finally {
        setExporting(false);
      }
    },
    [exporting, job.filename, job.id, message],
  );

  const announceCopy = useCallback((text: string) => {
    // 连续重复播报同一文案时追加不可见空格，避免 VoiceOver 忽略重复状态。
    const next = text === lastCopyAnnounceRef.current ? `${text}\u00A0` : text;
    lastCopyAnnounceRef.current = next;
    setCopyAnnouncement(next);
  }, []);

  const copyAll = useCallback(async () => {
    try {
      await navigator.clipboard.writeText(fullText);
      clearCopyTimer();
      setCopied(true);
      announceCopy(t("已复制 {0} 句", job.segments.length));
      copyTimer.current = window.setTimeout(() => {
        copyTimer.current = null;
        setCopied(false);
        setCopyAnnouncement("");
      }, 2000);
      message.success(t("已复制 {0} 句", job.segments.length));
    } catch {
      announceCopy(t("复制失败，请重试"));
      message.error(t("复制失败，请重试"));
    }
  }, [announceCopy, clearCopyTimer, fullText, job.segments.length, message]);

  const displayName = isLiveResult ? localize(job.filename) : job.filename;
  const [fileStem, fileExt] = splitFilename(displayName);

  const moreFormats: MenuProps["items"] = [
    { key: "vtt", label: t("导出 .vtt（WebVTT 字幕）") },
    { key: "txt", label: t("导出 .txt（纯文本）") },
    { key: "json", label: t("导出 .json（含时间戳）") },
  ];

  const onMenuClick: MenuProps["onClick"] = ({ key }) => {
    if (key === "vtt" || key === "txt" || key === "json") {
      void triggerDownload(key);
    }
  };

  return (
    <section
      className={`transcript-stage${embedded ? " is-embedded" : ""}`}
      aria-label={t("字幕结果")}
    >
      <header className="transcript-toolbar">
        <div className="transcript-meta">
          {embedded ? (
            <h2 className="transcript-filename filename-truncate" title={displayName}>
              <span>{fileStem}</span>{fileExt}
            </h2>
          ) : (
            <h1 className="transcript-filename filename-truncate" title={displayName}>
              <span>{fileStem}</span>{fileExt}
            </h1>
          )}
          <span className="transcript-count">
            {t("{0} 句{1}", job.segments.length, restored ? t(" · 已恢复") : "")}
          </span>
        </div>

        <div className="transcript-actions">
          <div className="split-export">
            <Button
              className="split-export-main"
              color="primary"
              variant="solid"
              icon={<DownloadOutlined />}
              loading={exporting}
              disabled={job.segments.length === 0 || savingEdit}
              onClick={() => void triggerDownload("srt")}
            >
              {t("导出 .srt")}
            </Button>
            <Dropdown
              menu={{ items: moreFormats, onClick: onMenuClick }}
              trigger={["click"]}
              disabled={job.segments.length === 0 || exporting || savingEdit}
            >
              <Button
                className="split-export-more"
                color="primary"
                variant="solid"
                aria-label={t("更多导出格式")}
                icon={<DownOutlined style={{ fontSize: 11 }} />}
              />
            </Dropdown>
          </div>

          <Button
            icon={copied ? <CheckOutlined /> : <CopyOutlined />}
            disabled={job.segments.length === 0}
            onClick={copyAll}
          >
            {copied ? t("已复制") : t("复制")}
          </Button>
          <span className="visually-hidden" role="status">
            {copyAnnouncement}
          </span>

          {!embedded && (
            <Button icon={<PlusOutlined />} onClick={onNewTask}>
              {isLiveResult ? t("重新收音") : t("新文件")}
            </Button>
          )}
        </div>
      </header>

      {notice && (
        <div className="transcript-banner">
          <Alert
            type="warning"
            showIcon
            title={localize(notice)}
            description={
              noticeDetail ? (
                <details className="error-details">
                  <summary>{t("查看详情")}</summary>
                  <pre className="mono" tabIndex={0}>{noticeDetail}</pre>
                </details>
              ) : undefined
            }
          />
        </div>
      )}

      <audio
        ref={audioRef}
        src={audioUrl ?? undefined}
        preload="metadata"
        style={{ display: "none" }}
      />

      <div ref={listRef} className="transcript-list">
        {job.segments.length === 0 ? (
          <div className="transcript-empty">
            <span>
              {isLiveResult
                ? t("本次未识别到人声，请检查声音来源后重试。")
                : t("未检测到人声。可能是静音、纯音乐或文件缺少音轨。")}
            </span>
            {!embedded && (
              <Button size="small" onClick={onNewTask}>
                {isLiveResult ? t("返回实时字幕") : t("换个文件")}
              </Button>
            )}
          </div>
        ) : (
          <div className="transcript-items">
            {job.segments.map((seg: Segment, idx) => {
              const playing = playingIdx === idx;
              const isEditing = editingIdx === idx;
              const isRenamingSpk = renamingSpeaker?.idx === idx;
              return (
                <div
                  key={`${seg.start_ms}-${idx}`}
                  className={`cue-row${audioUrl ? " clickable" : ""}${playing ? " playing" : ""}${isEditing ? " is-editing" : ""}`}
                  onClick={audioUrl ? () => onCueRowClick(idx) : undefined}
                >
                  <span
                    className="ts cue-time"
                    title={`${formatTimestamp(seg.start_ms)} - ${formatTimestamp(seg.end_ms)}`}
                  >
                    {formatTimestamp(seg.start_ms)}
                  </span>
                  <span className="cue-text">
                    {seg.speaker &&
                      (isRenamingSpk ? (
                        <input
                          type="text"
                          className="cue-speaker-input"
                          aria-label={t("重命名说话人 {0}", seg.speaker)}
                          value={speakerDraft}
                          autoFocus
                          maxLength={32}
                          onClick={(e) => e.stopPropagation()}
                          onChange={(e) => setSpeakerDraft(e.target.value)}
                          onBlur={() => void commitRenameSpeaker()}
                          onKeyDown={(e) => {
                            // 兼容 Safari IME 确认回车（WebKit bug 165004）：同时检测 isComposing 与 keyCode === 229。
                            if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
                            if (e.key === "Enter") {
                              e.preventDefault();
                              void commitRenameSpeaker();
                            } else if (e.key === "Escape") {
                              e.preventDefault();
                              cancelRenameSpeaker();
                            }
                          }}
                        />
                      ) : (
                        <Tooltip title={t("点击全局重命名该说话人")}>
                          <button
                            type="button"
                            className="cue-speaker-btn"
                            aria-label={t("重命名说话人 {0}", seg.speaker)}
                            onClick={(e) => {
                              e.stopPropagation();
                              startRenameSpeaker(idx, seg.speaker!);
                            }}
                          >
                            {seg.speaker}
                          </button>
                        </Tooltip>
                      ))}
                    {isEditing ? (
                      <input
                        type="text"
                        className="cue-edit-input"
                        aria-label={t("编辑第 {0} 句字幕", idx + 1)}
                        value={editingText}
                        autoFocus
                        onClick={(e) => e.stopPropagation()}
                        onChange={(e) => setEditingText(e.target.value)}
                        onBlur={() => void commitEditCue(idx)}
                        onKeyDown={(e) => {
                          if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
                          if (e.key === "Enter") {
                            e.preventDefault();
                            void commitEditCue(idx);
                          } else if (e.key === "Escape") {
                            e.preventDefault();
                            cancelEditCue();
                          }
                        }}
                      />
                    ) : (
                      <span
                        className="cue-text-body"
                        title={t("双击修改文字")}
                        onDoubleClick={(e) => {
                          e.stopPropagation();
                          startEditCue(idx, seg.text);
                        }}
                      >
                        {seg.text}
                      </span>
                    )}
                  </span>
                  <div className="cue-row-actions">
                    <Tooltip title={t("编辑文字")}>
                      <button
                        type="button"
                        className="cue-action-btn"
                        aria-label={t("编辑第 {0} 句", idx + 1)}
                        onMouseDown={(e) => {
                          if (isEditing) e.preventDefault();
                        }}
                        onClick={(e) => {
                          e.stopPropagation();
                          if (isEditing) {
                            void commitEditCue(idx);
                          } else {
                            startEditCue(idx, seg.text);
                          }
                        }}
                      >
                        {isEditing ? (
                          <CheckOutlined aria-hidden="true" />
                        ) : (
                          <EditOutlined aria-hidden="true" />
                        )}
                      </button>
                    </Tooltip>
                    {audioUrl ? (
                      <button
                        type="button"
                        className="cue-play-btn"
                        aria-label={
                          playing
                            ? t("暂停第 {0} 句：{1}", idx + 1, seg.text)
                            : t("试听第 {0} 句：{1}", idx + 1, seg.text)
                        }
                        onClick={(e) => {
                          e.stopPropagation();
                          playCue(idx);
                        }}
                      >
                        {playing ? (
                          <PauseOutlined aria-hidden="true" />
                        ) : (
                          <CaretRightOutlined aria-hidden="true" />
                        )}
                      </button>
                    ) : null}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      <footer className="transcript-footer">
        <div>
          <span>{paramSummary}</span>
          {!isLiveResult && file ? (
            <>
              <span> · </span>
              <button type="button" className="footer-link-btn" onClick={onOpenSettings}>
                {t("改参数重转")}
              </button>
            </>
          ) : restored ? (
            <span> {t("· 刷新后原文件未保留，拖入新文件即可转写")}</span>
          ) : null}
        </div>
        <div className="ant-typography">
          <span>{t("需要双语字幕？")}</span>
          <a href={TRANSLATOR_URL} target="_blank" rel="noreferrer">
            {t("打开字幕翻译器 ↗")}
          </a>
        </div>
      </footer>
    </section>
  );
}
