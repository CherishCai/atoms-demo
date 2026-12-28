import { useState } from 'react';
import { CircleAlert, Download, Loader2, Paperclip, RotateCcw, X } from 'lucide-react';
import type { AttachmentMeta, PendingAttachment } from '@/lib/types';
import { formatBytes } from '@/lib/format';
import {
  attachmentErrorMessage,
  downloadAttachment,
} from '@/lib/attachments';
import { isRemoteDataEnabled } from '@/lib/remoteData';
import { toast } from '@/components/ui/sonner';
import { cn } from '@/lib/utils';

interface PendingAttachmentChipProps {
  attachment: PendingAttachment;
  onRemove?: (key: string) => void;
  onRetry?: (key: string) => void;
}

/** Composer 中待发送附件 chip：显示名称、大小、上传中 / 失败状态与移除 / 重试操作。 */
export function PendingAttachmentChip({
  attachment,
  onRemove,
  onRetry,
}: PendingAttachmentChipProps) {
  const uploading = attachment.status === 'uploading';
  const failed = attachment.status === 'error';
  return (
    <div
      className={cn(
        'inline-flex max-w-full items-center gap-1.5 rounded-lg border px-2 py-1 text-[11.5px]',
        failed
          ? 'border-destructive/35 bg-destructive/[0.06] text-destructive'
          : 'border-line bg-canvas text-ink',
      )}
      title={failed && attachment.error ? attachment.error : attachment.filename}
      data-testid="pending-attachment-chip"
      data-status={attachment.status}
    >
      {uploading ? (
        <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" aria-hidden />
      ) : failed ? (
        <CircleAlert className="h-3.5 w-3.5 shrink-0" aria-hidden />
      ) : (
        <Paperclip className="h-3.5 w-3.5 shrink-0 text-ink-muted" aria-hidden />
      )}
      <span className="max-w-[150px] truncate font-medium">{attachment.filename}</span>
      <span className="shrink-0 text-[10.5px] opacity-75">{formatBytes(attachment.size_bytes)}</span>
      {uploading && (
        <span className="shrink-0 text-[10.5px]" role="status">
          上传中…
        </span>
      )}
      {failed && (
        <span className="shrink-0 text-[10.5px]" role="status">
          上传失败
        </span>
      )}
      {failed && onRetry && attachment.file && (
        <button
          type="button"
          onClick={() => onRetry(attachment.key)}
          className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full transition-colors hover:bg-destructive/10"
          aria-label={`重试上传 ${attachment.filename}`}
          title="重试上传"
        >
          <RotateCcw className="h-3 w-3" aria-hidden />
        </button>
      )}
      {onRemove && (
        <button
          type="button"
          onClick={() => onRemove(attachment.key)}
          className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full transition-colors hover:bg-ink/10"
          aria-label={`移除附件 ${attachment.filename}`}
          title="移除附件"
        >
          <X className="h-3 w-3" aria-hidden />
        </button>
      )}
    </div>
  );
}

interface MessageAttachmentChipProps {
  attachment: AttachmentMeta;
  sessionId: string;
  /** 用户消息气泡为深色背景，使用浅色描边与文字。 */
  tone?: 'dark' | 'light';
}

/** 消息气泡中的附件 chip：远端已上传附件可点击下载（带认证头 fetch blob），本地元数据仅展示。 */
export function MessageAttachmentChip({
  attachment,
  sessionId,
  tone = 'dark',
}: MessageAttachmentChipProps) {
  const [downloading, setDownloading] = useState(false);
  const downloadable =
    attachment.origin !== 'local' && isRemoteDataEnabled() && Boolean(attachment.id);
  const baseClass = cn(
    'inline-flex max-w-full items-center gap-1.5 rounded-lg border px-2 py-1 text-[11.5px]',
    tone === 'dark'
      ? 'border-white/25 bg-white/10 text-white'
      : 'border-line bg-surface text-ink',
  );
  const content = (
    <>
      {downloading ? (
        <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" aria-hidden />
      ) : downloadable ? (
        <Download className="h-3.5 w-3.5 shrink-0" aria-hidden />
      ) : (
        <Paperclip className="h-3.5 w-3.5 shrink-0 opacity-80" aria-hidden />
      )}
      <span className="max-w-[190px] truncate font-medium">{attachment.filename}</span>
      <span className="shrink-0 text-[10.5px] opacity-75">
        {formatBytes(attachment.size_bytes)}
      </span>
    </>
  );
  const title = attachment.materialized_path
    ? `${attachment.filename} · 工作区 ${attachment.materialized_path}`
    : attachment.filename;

  if (!downloadable) {
    return (
      <span className={baseClass} title={title} data-testid="message-attachment-chip">
        {content}
      </span>
    );
  }

  const handleDownload = async () => {
    if (downloading) return;
    setDownloading(true);
    try {
      await downloadAttachment(sessionId, attachment);
    } catch (err) {
      toast('下载附件失败', { description: attachmentErrorMessage(err) });
    } finally {
      setDownloading(false);
    }
  };

  return (
    <button
      type="button"
      onClick={() => void handleDownload()}
      disabled={downloading}
      className={cn(
        baseClass,
        'transition-colors hover:border-white/50 hover:bg-white/20 disabled:opacity-70',
        tone === 'light' && 'hover:border-ink/25 hover:bg-secondary',
      )}
      aria-label={`下载附件 ${attachment.filename}`}
      title={`${title} · 点击下载`}
      data-testid="message-attachment-chip"
    >
      {content}
    </button>
  );
}

/** 附件名 + 大小的只读文本（用于队列等轻量展示）。 */
export function attachmentSummary(attachment: Pick<AttachmentMeta, 'filename' | 'size_bytes'>): string {
  return `${attachment.filename}（${formatBytes(attachment.size_bytes)}）`;
}
