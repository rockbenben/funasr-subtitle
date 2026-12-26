import { useMemo, type CSSProperties } from "react";
import {
  Button,
  Dropdown,
  Popconfirm,
  Tooltip,
  type MenuProps,
} from "antd";
import {
  CheckCircleFilled,
  ClockCircleOutlined,
  CloseOutlined,
  DeleteOutlined,
  DownOutlined,
  DownloadOutlined,
  ExclamationCircleFilled,
  LoadingOutlined,
  MinusCircleOutlined,
  PlusOutlined,
  ReloadOutlined,
  StopOutlined,
} from "@ant-design/icons";
import {
  isItemActive,
  summarizeQueue,
  type QueueItem,
} from "../batch";
import { splitFilename } from "../format";
import { STAGE_LABELS } from "../labels";
import type { ExportFormat, Job } from "../types";
import QueueStatusPanel, { type ModelDownloadBanner } from "./QueueStatusPanel";
import TranscriptStage from "./TranscriptStage";

export type { ModelDownloadBanner };

interface Props {
  queue: QueueItem[];
  selectedUid: string | null;
  onSelect: (uid: string) => void;
  modelDl: ModelDownloadBanner;
  exporting: boolean;
  onExportBatch: (format: ExportFormat) => void;
  onAddFiles: () => void;
  onCancelItem: (uid: string) => void;
  onRemoveItem: (uid: string) => void;
  onRetryItem: (uid: string) => void;
  onCancelAll: () => void;
  onClearAll: () => void;
  onOpenSettings: () => void;
  onJobUpdated: (job: Job) => void;
  paramSummaryForJob: (job: Job) => string;
}

function itemSubStatus(item: QueueItem, modelDownloading: boolean): string {
  if (item.status === "waiting") {
    return modelDownloading ? "等待模型下载" : "排队中";
  }
  if (item.status === "uploading") return "正在准备…";
  if (item.status === "transcribing") {
    const label = item.stage ? STAGE_LABELS[item.stage] : "准备中";
    return `${label} · ${Math.round(item.percent)}%`;
  }
  if (item.status === "done") {
    const count = item.job?.segments.length ?? 0;
    const suffix = item.restored ? " · 已恢复" : "";
    return count > 0 ? `${count} 句${suffix}` : `无人声${suffix}`;
  }
  if (item.status === "cancelled") return "已取消";
  return "转写失败";
}

function renderStatusIcon(item: QueueItem) {
  if (item.status === "done") {
    const hasSegments = (item.job?.segments.length ?? 0) > 0;
    return (
      <CheckCircleFilled
        className={`queue-status-icon ${hasSegments ? "is-done" : "is-muted"}`}
      />
    );
  }
  if (item.status === "uploading" || item.status === "transcribing") {
    return <LoadingOutlined className="queue-status-icon is-active" />;
  }
  if (item.status === "error") {
    return <ExclamationCircleFilled className="queue-status-icon is-error" />;
  }
  if (item.status === "cancelled") {
    return <MinusCircleOutlined className="queue-status-icon is-muted" />;
  }
  return <ClockCircleOutlined className="queue-status-icon is-muted" />;
}

export default function BatchStage({
  queue,
  selectedUid,
  onSelect,
  modelDl,
  exporting,
  onExportBatch,
  onAddFiles,
  onCancelItem,
  onRemoveItem,
  onRetryItem,
  onCancelAll,
  onClearAll,
  onOpenSettings,
  onJobUpdated,
  paramSummaryForJob,
}: Props) {
  const summary = useMemo(() => summarizeQueue(queue), [queue]);
  const isBusy = modelDl.active || !summary.allSettled;

  const selected = useMemo(
    () => queue.find((item) => item.uid === selectedUid) ?? queue[0] ?? null,
    [queue, selectedUid],
  );

  const statusHeadline = useMemo(() => {
    if (modelDl.active) {
      return `首次下载模型 · ${modelDl.modelName} ${Math.round(modelDl.percent)}%`;
    }
    if (summary.activeItem) {
      return `已完成 ${summary.done} / ${summary.total} · 正在转写第 ${summary.activeIndex + 1} 个`;
    }
    if (summary.waiting > 0) {
      return `排队中 · 已完成 ${summary.done} / ${summary.total}`;
    }
    const extras: string[] = [];
    if (summary.failed > 0) extras.push(`${summary.failed} 个失败`);
    if (summary.cancelled > 0) extras.push(`${summary.cancelled} 个已取消`);
    if (extras.length > 0) {
      return `已完成 ${summary.done} / ${summary.total} · ${extras.join(" · ")}`;
    }
    return `全部完成 · 共 ${summary.done} 个文件`;
  }, [modelDl.active, modelDl.modelName, modelDl.percent, summary]);

  const batchFormats: MenuProps["items"] = [
    { key: "vtt", label: "批量导出 .vtt（ZIP）" },
    { key: "txt", label: "批量导出 .txt（ZIP）" },
    { key: "json", label: "批量导出 .json（ZIP）" },
  ];

  const onFormatMenuClick: MenuProps["onClick"] = ({ key }) => {
    if (key === "vtt" || key === "txt" || key === "json") {
      onExportBatch(key);
    }
  };

  return (
    <section className="batch-stage" aria-label="批量转写工作台">
      <header className="batch-header">
        <div className="batch-header-meta">
          <h1 className="batch-title">批量转写</h1>
          <span className="batch-summary mono">{statusHeadline}</span>
        </div>

        <div className="batch-actions">
          <div className="split-export">
            <Button
              className="split-export-main"
              color="primary"
              variant="solid"
              icon={<DownloadOutlined />}
              loading={exporting}
              disabled={summary.exportable === 0}
              onClick={() => onExportBatch("srt")}
            >
              批量导出 .srt{summary.exportable > 0 ? ` (${summary.exportable})` : ""}
            </Button>
            <Dropdown
              menu={{ items: batchFormats, onClick: onFormatMenuClick }}
              trigger={["click"]}
              disabled={summary.exportable === 0 || exporting}
            >
              <Button
                className="split-export-more"
                color="primary"
                variant="solid"
                aria-label="更多批量导出格式"
                icon={<DownOutlined style={{ fontSize: 11 }} />}
              />
            </Dropdown>
          </div>

          <Button icon={<PlusOutlined />} onClick={onAddFiles}>
            添加文件
          </Button>

          {isBusy ? (
            <Button icon={<StopOutlined />} onClick={onCancelAll}>
              全部停止
            </Button>
          ) : summary.exportable > 0 ? (
            <Popconfirm
              title="清空当前列表？"
              description="未导出的字幕将会清除，请确认已完成导出。"
              okText="清空"
              cancelText="取消"
              okButtonProps={{ danger: true, variant: "outlined" }}
              onConfirm={onClearAll}
            >
              <Button icon={<DeleteOutlined />}>清空</Button>
            </Popconfirm>
          ) : (
            <Button icon={<DeleteOutlined />} onClick={onClearAll}>
              清空
            </Button>
          )}
        </div>

        {isBusy && (
          <div className="batch-progress-rail" aria-hidden="true">
            <div
              className="batch-progress-fill"
              style={
                {
                  "--progress":
                    (modelDl.active ? Math.round(modelDl.percent) : summary.overallPercent) / 100,
                } as CSSProperties
              }
            />
          </div>
        )}
      </header>

      <div className="batch-body">
        <aside className="batch-sidebar" aria-label="转写队列">
          <div className="batch-sidebar-list">
            {queue.map((item) => {
              const isSelected = selected?.uid === item.uid;
              const active = isItemActive(item);
              const canRetry =
                (item.status === "error" || item.status === "cancelled") &&
                Boolean(item.file);
              const [stem, ext] = splitFilename(item.filename);

              return (
                <div
                  key={item.uid}
                  className={`queue-item${isSelected ? " is-selected" : ""}${active ? " is-running" : ""}`}
                >
                  <button
                    type="button"
                    className="queue-item-select"
                    aria-current={isSelected ? "true" : undefined}
                    onClick={() => onSelect(item.uid)}
                  >
                    <span className="queue-item-icon" aria-hidden="true">
                      {renderStatusIcon(item)}
                    </span>
                    <span className="queue-item-info">
                      <span className="queue-item-name filename-truncate" title={item.filename}>
                        <span>{stem}</span>{ext}
                      </span>
                      <span className="queue-item-sub mono">
                        {itemSubStatus(item, modelDl.active)}
                      </span>
                      {item.status === "transcribing" && (
                        <span className="queue-mini-bar" aria-hidden="true">
                          <span
                            className="queue-mini-fill"
                            style={{ "--progress": Math.round(item.percent) / 100 } as CSSProperties}
                          />
                        </span>
                      )}
                    </span>
                  </button>

                  <div className="queue-item-actions">
                    {canRetry && (
                      <Tooltip title="重新转写">
                        <button
                          type="button"
                          className="queue-icon-btn"
                          aria-label={`重新转写 ${item.filename}`}
                          onClick={() => onRetryItem(item.uid)}
                        >
                          <ReloadOutlined />
                        </button>
                      </Tooltip>
                    )}
                    {active ? (
                      <Tooltip title="取消当前文件">
                        <button
                          type="button"
                          className="queue-icon-btn is-danger"
                          aria-label={`取消 ${item.filename}`}
                          onClick={() => onCancelItem(item.uid)}
                        >
                          <CloseOutlined />
                        </button>
                      </Tooltip>
                    ) : (
                      <Tooltip title="移出列表">
                        <button
                          type="button"
                          className="queue-icon-btn"
                          aria-label={`移出 ${item.filename}`}
                          onClick={() => onRemoveItem(item.uid)}
                        >
                          <CloseOutlined />
                        </button>
                      </Tooltip>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
          <div className="batch-sidebar-hint">
            拖入更多音视频即可追加到队列
          </div>
        </aside>

        <div className="batch-detail">
          {selected && selected.status === "done" && selected.job ? (
            <TranscriptStage
              key={selected.job.id}
              embedded
              job={selected.job}
              restored={Boolean(selected.restored)}
              file={selected.file}
              notice={selected.notice}
              noticeDetail={selected.noticeDetail}
              paramSummary={paramSummaryForJob(selected.job)}
              onJobUpdated={onJobUpdated}
              onOpenSettings={onOpenSettings}
              onNewTask={onAddFiles}
            />
          ) : selected ? (
            <div className="batch-detail-centered">
              <QueueStatusPanel
                flat
                item={selected}
                queue={queue}
                modelDl={modelDl}
                onCancelItem={onCancelItem}
                onCancelDownload={onCancelAll}
                onRetryItem={onRetryItem}
                onRemoveItem={onRemoveItem}
              />
            </div>
          ) : null}
        </div>
      </div>
    </section>
  );
}
