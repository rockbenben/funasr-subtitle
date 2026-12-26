import { t, getLocale, localize } from "./i18n.ts";
import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal, flushSync } from "react-dom";
import type { Segment } from "./types";
import { formatTimestamp } from "./format";
import { openCaptionWindow, prepareCaptionWindow, type CaptionWindow } from "./caption-window";
import captionWindowStyles from "./studio.css?inline";

interface Props {
  segments: Segment[];
  status: string;
  active: boolean;
  stopping: boolean;
  onStop?: () => void;
}

function CaptionText({ segments, announce }: { segments: Segment[]; announce: boolean }) {
  const stage = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = stage.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [segments]);

  const current = segments[segments.length - 1];
  return (
    <div
      className="live-caption-stage"
      ref={stage}
      role="log"
      aria-label={t("当前实时字幕")}
      aria-live={announce ? "polite" : "off"}
      aria-relevant="additions text"
    >
      <div className="live-caption-lines">
        {segments.slice(-3, -1).map((segment, index) => (
          <p className="live-caption-previous" key={`${segment.start_ms}-${index}`}>
            {segment.text}
          </p>
        ))}
        <p className={`live-caption-current${current ? "" : " live-caption-empty"}`}>
          {current?.text || t("请开始说话，字幕会实时出现在这里")}
        </p>
      </div>
    </div>
  );
}

export default function LiveCaptions({ segments, status, active, stopping, onStop }: Props) {
  const [floating, setFloating] = useState<(CaptionWindow & { root: HTMLElement }) | null>(null);
  const [opening, setOpening] = useState(false);
  const [inlineOpen, setInlineOpen] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [error, setError] = useState<{ message: string; detail: string } | null>(null);
  const requested = useRef(false);
  const titleId = useId();
  const locale = getLocale();
  useEffect(() => {
    if (floating && !floating.window.closed) {
      floating.window.document.documentElement.lang = locale;
      floating.window.document.title = t("实时字幕 · funasr-subtitle");
    }
  }, [floating, locale]);
  const historyId = useId();
  const windowRef = useRef<CaptionWindow | null>(null);
  const mounted = useRef(true);
  const openingRef = useRef(false);
  const openButton = useRef<HTMLButtonElement>(null);
  const historyRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      windowRef.current?.window.close();
      windowRef.current = null;
    };
  }, []);

  useEffect(() => {
    if (!floating) return;
    const onClose = () => {
      requested.current = false;
      windowRef.current = null;
      if (mounted.current) {
        setFloating(null);
        openButton.current?.focus();
      }
    };
    const closeWithPage = () => floating.window.close();
    floating.window.addEventListener("pagehide", onClose);
    window.addEventListener("pagehide", closeWithPage);
    return () => {
      floating.window.removeEventListener("pagehide", onClose);
      window.removeEventListener("pagehide", closeWithPage);
    };
  }, [floating]);

  useEffect(() => {
    if (historyOpen && historyRef.current) {
      historyRef.current.scrollTop = historyRef.current.scrollHeight;
    }
  }, [historyOpen, segments.length]);

  const open = async () => {
    requested.current = true;
    if (windowRef.current && !windowRef.current.window.closed) {
      windowRef.current.window.focus();
      return;
    }
    if (openingRef.current) return;
    openingRef.current = true;
    flushSync(() => setOpening(true));
    setError(null);
    let target: CaptionWindow | null = null;
    try {
      target = await openCaptionWindow();
      if (!mounted.current || !requested.current) {
        target.window.close();
        return;
      }
      const root = prepareCaptionWindow(target.window, document, captionWindowStyles);
      windowRef.current = target;
      setFloating({ ...target, root });
      setInlineOpen(false);
    } catch (cause) {
      target?.window.close();
      if (mounted.current && requested.current) {
        setInlineOpen(true);
        setError({
          message: t("当前浏览器使用页面内小窗。需要跨应用置顶时，请用 Chrome 或 Edge 打开本页。"),
          detail: cause instanceof Error ? cause.message : String(cause),
        });
      }
    } finally {
      openingRef.current = false;
      if (mounted.current) setOpening(false);
    }
  };

  const returnToPage = () => {
    requested.current = false;
    setInlineOpen(false);
    window.focus();
    floating?.window.close();
  };

  return (
    <>
      <div className="live-theater-wrap">
        <section className="live-captions" aria-labelledby={titleId}>
          <header className="live-caption-header">
            <h1 id={titleId} className={`caption-status${active ? " is-recording" : ""}`}>
              {status}
            </h1>
            <div className="caption-actions">
              <button
                type="button"
                className="caption-button"
                ref={openButton}
                disabled={opening}
                onClick={open}
              >
                {opening ? t("正在打开…") : floating || inlineOpen ? t("查看小窗") : t("悬浮小窗")}
              </button>
              {onStop && (
                <button
                  type="button"
                  className="caption-button is-primary"
                  disabled={stopping}
                  onClick={onStop}
                >
                  {stopping ? t("正在补完…") : t("停止并完成")}
                </button>
              )}
            </div>
          </header>

          <CaptionText segments={segments} announce={!floating && !inlineOpen} />

          <footer className="live-caption-footer">
            <span>{t("保持本页打开，停止后可导出 SRT / VTT / TXT / JSON")}</span>
            {segments.length > 0 && (
              <button
                type="button"
                className="footer-link-btn"
                aria-expanded={historyOpen}
                aria-controls={historyId}
                onClick={() => setHistoryOpen((v) => !v)}
              >
                {historyOpen ? t("收起完整记录") : t("展开完整记录 ({0} 句)", segments.length)}
              </button>
            )}
          </footer>

          {historyOpen && segments.length > 0 && (
            <div id={historyId} className="live-history-panel" ref={historyRef}>
              {segments.map((seg, idx) => (
                <div className="live-history-item" key={`${seg.start_ms}-${idx}`}>
                  <span className="ts">{formatTimestamp(seg.start_ms)}</span>
                  <span>{seg.text}</span>
                </div>
              ))}
            </div>
          )}

          {error && (
            <div className="caption-window-error">
              <p>{localize(error.message)}</p>
              <details>
                <summary>{t("查看详情")}</summary>
                <pre tabIndex={0}>{error.detail}</pre>
              </details>
            </div>
          )}
        </section>
      </div>

      {(floating || inlineOpen) &&
        createPortal(
          <section
            className={`live-captions live-captions-detached${floating ? "" : " caption-inline-window"}`}
            aria-label={t("实时字幕小窗")}
          >
            <header className="live-caption-header">
              <span className={`caption-status${active ? " is-recording" : ""}`}>{status}</span>
              <div className="caption-actions">
                {!floating && (
                  <button
                    type="button"
                    className="caption-button"
                    disabled={opening}
                    onClick={open}
                  >
                    {opening ? t("正在打开…") : t("重试独立窗口")}
                  </button>
                )}
                {onStop && (
                  <button
                    type="button"
                    className="caption-button is-primary"
                    disabled={stopping}
                    onClick={onStop}
                  >
                    {stopping ? t("正在补完…") : t("停止收音")}
                  </button>
                )}
                <button type="button" className="caption-button" onClick={returnToPage}>
                  {floating ? t("返回主页") : t("收起小窗")}
                </button>
              </div>
            </header>
            <CaptionText segments={segments} announce />
            <footer className="live-caption-footer">
              <span>{t("请保持主页面打开 · 关闭小窗不影响收音")}</span>
              {!floating && <span>{t("页面内小窗 · 可拖动右下角调大小")}</span>}
              {floating?.kind === "popup" && <span>{t("普通窗口不会自动置顶")}</span>}
            </footer>
          </section>,
          floating?.root ?? document.body,
        )}
    </>
  );
}
