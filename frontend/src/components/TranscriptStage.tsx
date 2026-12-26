import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Alert, App as AntApp, Button, Dropdown, Tag, type MenuProps } from "antd";
import {
  CaretRightOutlined,
  CheckOutlined,
  CopyOutlined,
  DownOutlined,
  DownloadOutlined,
  PauseOutlined,
  PlusOutlined,
} from "@ant-design/icons";
import {
  exportJobFile,
  SubtitleApiError,
  triggerBlobDownload,
} from "../api";
import { formatTimestamp } from "../format";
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
  onOpenSettings,
  onNewTask,
}: Props) {
  const { message } = AntApp.useApp();
  const [copied, setCopied] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [showFade, setShowFade] = useState(false);
  const [playingIdx, setPlayingIdx] = useState<number | null>(null);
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
    if (listRef.current) listRef.current.scrollTop = 0;
    return () => {
      stopAudio();
      clearCopyTimer();
    };
  }, [clearCopyTimer, job.id, stopAudio]);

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
        message.error("这段音频无法播放，请换个文件试试");
      });
      setPlayingIdx(idx);
      stopTimer.current = window.setTimeout(
        stopAudio,
        Math.max(0, seg.end_ms - seg.start_ms),
      );
    },
    [audioUrl, job.segments, message, playingIdx, stopAudio],
  );

  useEffect(() => {
    const el = listRef.current;
    if (!el) return;
    const update = () => {
      setShowFade(
        el.scrollHeight > el.clientHeight + 1 &&
          el.scrollTop + el.clientHeight < el.scrollHeight - 1,
      );
    };
    update();
    el.addEventListener("scroll", update, { passive: true });
    const observer = new ResizeObserver(update);
    observer.observe(el);
    return () => {
      el.removeEventListener("scroll", update);
      observer.disconnect();
    };
  }, [job.id, job.segments.length]);

  const triggerDownload = useCallback(
    async (fmt: ExportFormat) => {
      if (exporting) return;
      setExporting(true);
      try {
        const { blob, filename } = await exportJobFile(job.id, fmt, job.filename);
        triggerBlobDownload(blob, filename);
        message.info(`已开始下载 .${fmt}`);
      } catch (e) {
        message.error(
          e instanceof SubtitleApiError ? e.message : "导出失败，请重试。",
        );
      } finally {
        setExporting(false);
      }
    },
    [exporting, job.filename, job.id, message],
  );

  const copyAll = useCallback(async () => {
    try {
      await navigator.clipboard.writeText(fullText);
      clearCopyTimer();
      setCopied(true);
      copyTimer.current = window.setTimeout(() => {
        copyTimer.current = null;
        setCopied(false);
      }, 2000);
      message.success(`已复制 ${job.segments.length} 句`);
    } catch {
      message.error("复制失败，请重试");
    }
  }, [clearCopyTimer, fullText, job.segments.length, message]);

  const moreFormats: MenuProps["items"] = [
    { key: "vtt", label: "导出 .vtt（WebVTT 字幕）" },
    { key: "txt", label: "导出 .txt（纯文本）" },
    { key: "json", label: "导出 .json（含时间戳）" },
  ];

  const onMenuClick: MenuProps["onClick"] = ({ key }) => {
    if (key === "vtt" || key === "txt" || key === "json") {
      void triggerDownload(key);
    }
  };

  return (
    <section
      className={`transcript-stage${embedded ? " is-embedded" : ""}`}
      aria-label="字幕结果"
    >
      <header className="transcript-toolbar">
        <div className="transcript-meta">
          {embedded ? (
            <h2 className="transcript-filename" title={job.filename}>
              {job.filename}
            </h2>
          ) : (
            <h1 className="transcript-filename" title={job.filename}>
              {job.filename}
            </h1>
          )}
          <span className="transcript-count">
            {job.segments.length} 句{restored ? " · 已恢复" : ""}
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
              disabled={job.segments.length === 0}
              onClick={() => void triggerDownload("srt")}
            >
              导出 .srt
            </Button>
            <Dropdown
              menu={{ items: moreFormats, onClick: onMenuClick }}
              trigger={["click"]}
              disabled={job.segments.length === 0 || exporting}
            >
              <Button
                className="split-export-more"
                color="primary"
                variant="solid"
                aria-label="更多导出格式"
                icon={<DownOutlined style={{ fontSize: 11 }} />}
              />
            </Dropdown>
          </div>

          <Button
            icon={copied ? <CheckOutlined /> : <CopyOutlined />}
            disabled={job.segments.length === 0}
            onClick={copyAll}
          >
            {copied ? "已复制" : "复制"}
          </Button>

          {!embedded && (
            <Button icon={<PlusOutlined />} onClick={onNewTask}>
              {isLiveResult ? "重新收音" : "新文件"}
            </Button>
          )}
        </div>
      </header>

      {notice && (
        <div className="transcript-banner">
          <Alert
            type="warning"
            showIcon
            title={notice}
            description={
              noticeDetail ? (
                <details className="error-details">
                  <summary>查看详情</summary>
                  <pre className="mono">{noticeDetail}</pre>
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

      <div
        ref={listRef}
        className={`transcript-list${showFade ? " scroll-fade" : ""}`}
      >
        {job.segments.length === 0 ? (
          <div className="transcript-empty">
            <span>
              {isLiveResult
                ? "本次未识别到人声，请检查声音来源后重试。"
                : "未检测到人声。可能是静音、纯音乐或文件缺少音轨。"}
            </span>
            {!embedded && (
              <Button size="small" onClick={onNewTask}>
                {isLiveResult ? "返回实时字幕" : "换个文件"}
              </Button>
            )}
          </div>
        ) : (
          job.segments.map((seg: Segment, idx) => {
            const playing = playingIdx === idx;
            return (
              <div
                key={`${seg.start_ms}-${idx}`}
                className={`cue-row${audioUrl ? " clickable" : ""}${playing ? " playing" : ""}`}
                onClick={audioUrl ? () => playCue(idx) : undefined}
                onKeyDown={
                  audioUrl
                    ? (e) => {
                        if (e.key === "Enter" || e.key === " ") {
                          e.preventDefault();
                          playCue(idx);
                        }
                      }
                    : undefined
                }
                role={audioUrl ? "button" : undefined}
                tabIndex={audioUrl ? 0 : undefined}
                aria-label={audioUrl ? `试听第 ${idx + 1} 句：${seg.text}` : undefined}
              >
                <span
                  className="ts cue-time"
                  title={`${formatTimestamp(seg.start_ms)} - ${formatTimestamp(seg.end_ms)}`}
                >
                  {formatTimestamp(seg.start_ms)}
                </span>
                <span className="cue-text">
                  {seg.speaker && (
                    <Tag color="blue" style={{ marginRight: 8 }}>
                      {seg.speaker}
                    </Tag>
                  )}
                  {seg.text}
                </span>
                <span className="cue-play-hint" aria-hidden="true">
                  {audioUrl ? (playing ? <PauseOutlined /> : <CaretRightOutlined />) : null}
                </span>
              </div>
            );
          })
        )}
      </div>

      <footer className="transcript-footer">
        <div>
          <span>{paramSummary}</span>
          {!isLiveResult && file ? (
            <>
              <span> · </span>
              <button type="button" className="footer-link-btn" onClick={onOpenSettings}>
                改参数重转
              </button>
            </>
          ) : restored ? (
            <span> · 刷新后原文件未保留，拖入新文件即可转写</span>
          ) : null}
        </div>
        <div className="ant-typography">
          <span>需要双语字幕？</span>
          <a href={TRANSLATOR_URL} target="_blank" rel="noreferrer">
            打开字幕翻译器 ↗
          </a>
        </div>
      </footer>
    </section>
  );
}
