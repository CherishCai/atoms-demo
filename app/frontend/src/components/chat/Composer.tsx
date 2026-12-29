import { useEffect, useRef } from 'react';
import { ArrowUp, AudioLines, Check, ChevronDown, ListPlus, Plus, Square } from 'lucide-react';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import type { ExecPolicy, PendingAttachment, WriteApprovalPolicy } from '@/lib/types';
import { cn } from '@/lib/utils';
import { PendingAttachmentChip } from './AttachmentChips';
import {
  composerDraftKey,
  MAX_PROMPT_LENGTH,
  readStoredDraft,
  writeStoredDraft,
} from './draftStorage';

export { MAX_PROMPT_LENGTH };

interface ComposerProps {
  value: string;
  onChange: (value: string) => void;
  onSubmit: () => void;
  onStop?: () => void;
  running?: boolean;
  disabled?: boolean;
  compact?: boolean;
  /** While a run is active, submitted text joins the session queue instead of sending at once. */
  queueMode?: boolean;
  onQueue?: () => void;
  /** 待发送附件（选择后本地 / 远端上传状态）。 */
  attachments?: PendingAttachment[];
  /** 用户通过文件选择器选中文件（multiple）。 */
  onFilesSelected?: (files: File[]) => void;
  onRemoveAttachment?: (key: string) => void;
  onRetryAttachment?: (key: string) => void;
  onVoice?: () => void;
  onSingleAgent?: () => void;
  /** Optional persistence key; when set, the draft survives reloads in localStorage. */
  draftKey?: string;
  /** 远端会话：在输入框操作栏内显示写文件 / 命令执行审批策略选择。 */
  workspaceToolsEnabled?: boolean;
  writePolicy?: WriteApprovalPolicy;
  writePolicySaving?: boolean;
  onChangeWritePolicy?: (policy: WriteApprovalPolicy) => void;
  execPolicy?: ExecPolicy;
  execPolicySaving?: boolean;
  onChangeExecPolicy?: (policy: ExecPolicy) => void;
}

/**
 * Prompt card shared by the home hero and the session footer.
 * Enter or Cmd/Ctrl+Enter sends; the send button turns into Stop while a run is active.
 */
export function Composer({
  value,
  onChange,
  onSubmit,
  onStop,
  running = false,
  disabled = false,
  compact = false,
  queueMode = false,
  onQueue,
  attachments = [],
  onFilesSelected,
  onRemoveAttachment,
  onRetryAttachment,
  onVoice,
  onSingleAgent,
  draftKey,
  workspaceToolsEnabled = false,
  writePolicy = 'auto',
  writePolicySaving = false,
  onChangeWritePolicy,
  execPolicy = 'auto',
  execPolicySaving = false,
  onChangeExecPolicy,
}: ComposerProps) {
  const ref = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const storageKey = draftKey ? composerDraftKey(draftKey) : null;
  const loadedKeyRef = useRef<string | null>(null);

  // Restore the draft for the active key; persist subsequent edits and clear after submit.
  useEffect(() => {
    if (!storageKey) return;
    if (loadedKeyRef.current !== storageKey) {
      const isFirstLoad = loadedKeyRef.current === null;
      loadedKeyRef.current = storageKey;
      const stored = readStoredDraft(storageKey);
      if (isFirstLoad) {
        if (stored && !value) onChange(stored);
      } else if (stored !== value) {
        onChange(stored);
      }
      return;
    }
    writeStoredDraft(storageKey, value);
  }, [storageKey, value, onChange]);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, compact ? 132 : 220)}px`;
  }, [value, compact]);

  // 上传中或上传失败（需重试 / 移除）时禁用发送，避免消息携带不完整附件发出。
  const hasBlockedAttachment = attachments.some(
    (item) => item.status === 'uploading' || item.status === 'error',
  );
  const canSend = value.trim().length > 0 && !running && !disabled && !hasBlockedAttachment;
  const canQueue = value.trim().length > 0 && queueMode && !!onQueue && !hasBlockedAttachment;

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey || !e.shiftKey)) {
      if (e.nativeEvent.isComposing) return;
      e.preventDefault();
      if (canSend) onSubmit();
      else if (canQueue) onQueue?.();
    }
  };

  return (
    <div
      className={cn(
        'border border-line bg-surface transition-shadow focus-within:border-ink/25',
        compact ? 'rounded-2xl' : 'hero-card-shadow rounded-[24px]',
      )}
    >
      <label className="sr-only" htmlFor={compact ? 'composer-compact' : 'composer-home'}>
        输入你的需求
      </label>
      <input
        ref={fileInputRef}
        type="file"
        multiple
        tabIndex={-1}
        className="sr-only"
        aria-label="选择附件文件"
        data-testid="composer-file-input"
        disabled={disabled}
        onChange={(e) => {
          const files = Array.from(e.target.files ?? []);
          e.target.value = '';
          if (files.length > 0) onFilesSelected?.(files);
        }}
      />
      <textarea
        id={compact ? 'composer-compact' : 'composer-home'}
        ref={ref}
        value={value}
        onChange={(e) => onChange(e.target.value.slice(0, MAX_PROMPT_LENGTH))}
        onKeyDown={handleKeyDown}
        rows={1}
        maxLength={MAX_PROMPT_LENGTH}
        disabled={disabled}
        placeholder={
          queueMode
            ? '按 Return 将消息加入队列 · 本轮协作结束后自动发送'
            : '描述你想完成的任务，例如：帮我设计一个多智能体协作工作台初版…'
        }
        className={cn(
          'block w-full resize-none bg-transparent text-[14.5px] leading-relaxed text-ink placeholder:text-ink-muted/70 focus:outline-hidden disabled:opacity-60 scroll-thin',
          compact ? 'px-4 pt-3' : 'px-5 pt-5 text-[15px]',
        )}
      />

      {attachments.length > 0 && (
        <div
          className={cn(
            'flex flex-wrap items-center gap-1.5',
            compact ? 'px-3 pt-1' : 'px-4 pt-2',
          )}
          aria-label="待发送附件"
        >
          {attachments.map((item) => (
            <PendingAttachmentChip
              key={item.key}
              attachment={item}
              onRemove={onRemoveAttachment}
              onRetry={onRetryAttachment}
            />
          ))}
        </div>
      )}

      <div className={cn('flex flex-wrap items-center gap-1.5', compact ? 'px-3 pb-2.5 pt-1' : 'px-3.5 pb-3.5 pt-2')}>
        <button
          type="button"
          onClick={() => fileInputRef.current?.click()}
          disabled={disabled}
          className="flex h-8 w-8 items-center justify-center rounded-full text-ink-muted transition-colors hover:bg-secondary hover:text-ink disabled:opacity-50"
          aria-label="添加附件"
          title="添加附件（支持多选）"
        >
          <Plus className="h-4 w-4" aria-hidden />
        </button>

        <div className="ml-auto flex min-w-0 flex-wrap items-center justify-end gap-1.5">
          {workspaceToolsEnabled && onChangeWritePolicy && (
            <label className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-full border border-line px-2.5 text-[12.5px] font-medium text-ink-muted">
              <span className="hidden sm:inline">写文件审批</span>
              <select
                aria-label="写文件审批策略"
                value={writePolicy}
                disabled={writePolicySaving}
                onChange={(e) =>
                  onChangeWritePolicy(e.target.value === 'ask' ? 'ask' : 'auto')
                }
                className="rounded bg-transparent text-[12.5px] font-semibold text-ink outline-none focus-visible:ring-2 focus-visible:ring-ink/30 disabled:opacity-60"
              >
                <option value="auto">自动应用</option>
                <option value="ask">写前审批</option>
              </select>
            </label>
          )}
          {workspaceToolsEnabled && onChangeExecPolicy && (
            <label className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-full border border-line px-2.5 text-[12.5px] font-medium text-ink-muted">
              <span className="hidden sm:inline">命令执行审批</span>
              <select
                aria-label="命令执行审批策略"
                value={execPolicy}
                disabled={execPolicySaving}
                onChange={(e) =>
                  onChangeExecPolicy(e.target.value === 'ask' ? 'ask' : 'auto')
                }
                className="rounded bg-transparent text-[12.5px] font-semibold text-ink outline-none focus-visible:ring-2 focus-visible:ring-ink/30 disabled:opacity-60"
              >
                <option value="auto">自动执行</option>
                <option value="ask">执行前审批</option>
              </select>
            </label>
          )}
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <button
                type="button"
                className="inline-flex h-8 items-center gap-1 rounded-full border border-line px-3 text-[12.5px] font-semibold text-ink transition-colors hover:bg-secondary"
              >
                多智能体调度
                <ChevronDown className="h-3.5 w-3.5 text-ink-muted" aria-hidden />
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-56 rounded-xl border-line bg-surface">
              <DropdownMenuLabel className="text-[11.5px] font-medium text-ink-muted">
                协作模式
              </DropdownMenuLabel>
              <DropdownMenuItem className="gap-2 text-[13px] focus:bg-secondary">
                <Check className="h-3.5 w-3.5 text-brand" aria-hidden />
                <div className="flex flex-col">
                  <span className="font-semibold text-ink">多智能体调度</span>
                  <span className="text-[11.5px] text-ink-muted">主控拆解 → 分派 → 评审 → 汇总</span>
                </div>
              </DropdownMenuItem>
              <DropdownMenuItem
                className="gap-2 text-[13px] focus:bg-secondary"
                onSelect={() => onSingleAgent?.()}
              >
                <span className="h-3.5 w-3.5" aria-hidden />
                <div className="flex flex-col">
                  <span className="font-semibold text-ink">单 Agent 模式</span>
                  <span className="text-[11.5px] text-ink-muted">即将上线</span>
                </div>
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>

          <button
            type="button"
            onClick={onVoice}
            className="flex h-8 w-8 items-center justify-center rounded-full text-ink-muted transition-colors hover:bg-secondary hover:text-ink"
            aria-label="语音输入"
          >
            <AudioLines className="h-4 w-4" aria-hidden />
          </button>

          {running ? (
            <>
              {canQueue && (
                <button
                  type="button"
                  onClick={onQueue}
                  className="inline-flex h-9 items-center gap-1.5 rounded-full bg-ink px-3.5 text-[12.5px] font-semibold text-white transition-colors hover:bg-brand"
                  aria-label="将消息加入队列"
                >
                  <ListPlus className="h-3.5 w-3.5" aria-hidden />
                  加入队列
                </button>
              )}
              <button
                type="button"
                onClick={onStop}
                className="flex h-9 w-9 items-center justify-center rounded-full bg-ink text-white transition-colors hover:bg-brand"
                aria-label="停止本轮协作"
              >
                <Square className="h-3.5 w-3.5 fill-current" aria-hidden />
              </button>
            </>
          ) : (
            <button
              type="button"
              onClick={onSubmit}
              disabled={!canSend}
              className="flex h-9 w-9 items-center justify-center rounded-full bg-ink text-white transition-colors hover:bg-brand disabled:cursor-not-allowed disabled:bg-ink disabled:text-white disabled:opacity-35"
              aria-label="发送需求"
            >
              <ArrowUp className="h-4 w-4" aria-hidden />
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
