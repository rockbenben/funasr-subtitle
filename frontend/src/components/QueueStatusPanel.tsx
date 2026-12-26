import { t, localize } from "../i18n.ts";
import { Button, Flex, Progress } from "antd";
import { ReloadOutlined } from "@ant-design/icons";
import { waitingAheadCount, type QueueItem } from "../batch";
import { splitFilename } from "../format";
import { stageLabels } from "../labels";
import { STUDIO } from "../theme";
import type { Stage } from "../types";

export const STAGE_FLOW: Stage[] = ["decoding", "vad", "asr", "punc", "assembling"];

export interface ModelDownloadBanner {
  active: boolean;
  modelName: string;
  percent: number;
  detail: string;
}

interface Props {
  item: QueueItem;
  queue: QueueItem[];
  modelDl: ModelDownloadBanner;
  flat?: boolean;
  onCancelItem: (uid: string) => void;
  onCancelDownload: () => void;
  onRetryItem: (uid: string) => void;
  onRemoveItem?: (uid: string) => void;
  onPickNewFile?: () => void;
}

export default function QueueStatusPanel({
  item,
  queue,
  modelDl,
  flat = false,
  onCancelItem,
  onCancelDownload,
  onRetryItem,
  onRemoveItem,
  onPickNewFile,
}: Props) {
  const panelClass = `focus-panel${flat ? " is-flat" : ""}`;
  const isBatch = flat;
  const Heading = isBatch ? "h2" : "h1";
  const [fileStem, fileExt] = splitFilename(item.filename);

  if (modelDl.active && item.status === "waiting") {
    return (
      <section className={panelClass}>
        <div className="focus-filename filename-truncate mono" title={item.filename}>
          <span>{fileStem}</span>{fileExt}
        </div>
        <div className="focus-heading">
          <Heading aria-live="polite" aria-atomic="true">
            {t("首次下载模型 ·")} {localize(modelDl.modelName)}
          </Heading>
          <span className="focus-percent mono">{Math.round(modelDl.percent)}%</span>
        </div>
        <Progress
          percent={Math.round(modelDl.percent)}
          showInfo={false}
          strokeColor={STUDIO.accent}
          status="active"
          aria-label={t("模型下载进度：{0}", localize(modelDl.modelName))}
        />
        <div className="focus-footer">
          <span className="drawer-hint mono">
            {modelDl.detail} · {isBatch ? t("下载完成后自动按顺序转写") : t("下载完成后自动转写")}
          </span>
          <Button size="small" onClick={onCancelDownload}>
            {t("取消")}
          </Button>
        </div>
      </section>
    );
  }

  if (item.status === "error" || item.status === "cancelled") {
    const isCancelled = item.status === "cancelled";
    return (
      <section className={panelClass} role="alert">
        {item.filename && (
          <div className="focus-filename filename-truncate mono" title={item.filename}>
            <span>{fileStem}</span>{fileExt}
          </div>
        )}
        <div className="focus-heading">
          <Heading>{isCancelled ? t("已取消转写") : t("转写未能完成")}</Heading>
        </div>
        <span style={{ color: STUDIO.textDim, fontSize: "0.875rem", lineHeight: 1.6 }}>
          {isCancelled
            ? isBatch
              ? t("该文件已取消，可以重新加入队列或移出列表。")
              : t("该文件已取消，可点击重试或换个文件。")
            : (item.errorMessage && localize(item.errorMessage)) || t("转写未能完成，请重试。")}
        </span>
        {item.errorDetail && (
          <details className="error-details">
            <summary>{t("查看详情")}</summary>
            <pre className="mono" tabIndex={0}>{item.errorDetail}</pre>
          </details>
        )}
        <Flex gap={10} wrap>
          {item.file && (
            <Button
              color="primary"
              variant="solid"
              icon={<ReloadOutlined />}
              onClick={() => onRetryItem(item.uid)}
            >
              {isBatch ? t("重新转写") : t("重试")}
            </Button>
          )}
          {isBatch && onRemoveItem ? (
            <Button onClick={() => onRemoveItem(item.uid)}>{t("移出列表")}</Button>
          ) : onPickNewFile ? (
            <Button onClick={onPickNewFile}>{t("换个文件")}</Button>
          ) : null}
        </Flex>
      </section>
    );
  }

  if (item.status === "waiting" && isBatch) {
    const ahead = waitingAheadCount(queue, item.uid);
    return (
      <section className={panelClass}>
        <div className="focus-filename filename-truncate mono" title={item.filename}>
          <span>{fileStem}</span>{fileExt}
        </div>
        <div className="focus-heading">
          <Heading>{t("排队等待中")}</Heading>
        </div>
        <span className="drawer-hint">
          {ahead > 0
            ? t("前方还有 {0} 个文件，完成后将自动开始转写。", ahead)
            : t("即将开始转写…")}
        </span>
        {onRemoveItem && (
          <div>
            <Button size="small" onClick={() => onRemoveItem(item.uid)}>
              {t("移出队列")}
            </Button>
          </div>
        )}
      </section>
    );
  }

  const activeStageIndex =
    item.status === "transcribing" && item.stage
      ? STAGE_FLOW.indexOf(item.stage)
      : -1;

  return (
    <section className={panelClass}>
      <div className="focus-filename filename-truncate mono" title={item.filename}>
        <span>{fileStem}</span>{fileExt}
      </div>
      <div className="focus-heading">
        <Heading aria-live="polite" aria-atomic="true">
          {item.status === "uploading"
            ? t("准备文件")
            : item.stage
              ? stageLabels()[item.stage]
              : t("准备中")}
        </Heading>
        <span className="focus-percent mono">{Math.round(item.percent)}%</span>
      </div>
      <Progress
        percent={Math.round(item.percent)}
        showInfo={false}
        strokeColor={{ from: STUDIO.accent, to: STUDIO.accentSoft }}
        status="active"
        aria-label={t("转写进度：{0}", item.filename)}
      />
      <ol className="pipeline-track" role="list" aria-label={t("转写阶段")}>
        {STAGE_FLOW.map((step, idx) => {
          const done = activeStageIndex > idx;
          const active = activeStageIndex === idx;
          return (
            <li
              key={step}
              className={`pipeline-step${done ? " is-done" : ""}${active ? " is-active" : ""}`}
              aria-current={active ? "step" : undefined}
            >
              <span className="pipeline-dot" aria-hidden="true" />
              {stageLabels()[step]}
            </li>
          );
        })}
      </ol>
      <div className="focus-footer">
        <span className="drawer-hint">
          {isBatch
            ? t("纯本地离线处理 · 完成后自动开始下一个文件")
            : t("纯本地离线处理 · 可继续拖入更多文件排队")}
        </span>
        <Button size="small" onClick={() => onCancelItem(item.uid)}>
          {isBatch ? t("取消此文件") : t("取消")}
        </Button>
      </div>
    </section>
  );
}
