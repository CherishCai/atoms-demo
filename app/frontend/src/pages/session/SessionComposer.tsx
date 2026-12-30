import { memo } from 'react';
import { Play } from 'lucide-react';
import type {
  ExecPolicy,
  PendingAttachment,
  QueuedMessage,
  WriteApprovalPolicy,
} from '@/lib/types';
import { Composer } from '@/components/chat/Composer';
import { QueueBar } from '@/components/chat/QueueBar';
import { aguiSource } from '@/lib/aguiClient';
import { AUTH_REQUIRED_TITLE } from '@/lib/workspace/remoteSync';

interface SessionComposerProps {
  queued: QueuedMessage[];
  onRemoveQueued: (id: string) => void;
  unfinishedSteps: boolean;
  hasWaitingQuestion: boolean;
  stepCount: number;
  doneCount: number;
  onResume: () => void;
  draft: string;
  onDraftChange: (value: string) => void;
  onSubmit: () => void;
  onStop: () => void;
  running: boolean;
  onQueue: () => void;
  attachments: PendingAttachment[];
  onFilesSelected: (files: File[]) => void;
  onRemoveAttachment: (key: string) => void;
  onRetryAttachment: (key: string) => void;
  onVoice: () => void;
  onSingleAgent: () => void;
  remoteFallback: string | null;
  remoteFallbackTitle?: string | null;
  activeRunMode: 'remote' | 'mock' | null;
  /** 远端模式：在输入框下方显示写文件 / 命令执行审批策略选择。 */
  workspaceToolsEnabled?: boolean;
  writePolicy: WriteApprovalPolicy;
  writePolicySaving?: boolean;
  onChangeWritePolicy: (policy: WriteApprovalPolicy) => void;
  execPolicy: ExecPolicy;
  execPolicySaving?: boolean;
  onChangeExecPolicy: (policy: ExecPolicy) => void;
}

/** Bottom composer area: queue bar, interrupted-run banner, composer and shortcut hint. */
export const SessionComposer = memo(function SessionComposer({
  queued,
  onRemoveQueued,
  unfinishedSteps,
  hasWaitingQuestion,
  stepCount,
  doneCount,
  onResume,
  draft,
  onDraftChange,
  onSubmit,
  onStop,
  running,
  onQueue,
  attachments,
  onFilesSelected,
  onRemoveAttachment,
  onRetryAttachment,
  onVoice,
  onSingleAgent,
  remoteFallback,
  remoteFallbackTitle,
  activeRunMode,
  workspaceToolsEnabled = false,
  writePolicy,
  writePolicySaving = false,
  onChangeWritePolicy,
  execPolicy,
  execPolicySaving = false,
  onChangeExecPolicy,
}: SessionComposerProps) {
  // 按实际数据源展示文案（mock 回退后不误显示为远端后端）。
  const runMode = activeRunMode ?? aguiSource();
  return (
    <div className="shrink-0 border-t border-line bg-canvas px-4 pb-4 pt-3 sm:px-6">
      <div className="mx-auto w-full max-w-[760px]">
        <QueueBar items={queued} onRemove={onRemoveQueued} />
        {unfinishedSteps && !hasWaitingQuestion && (
          <div className="mb-2.5 flex flex-wrap items-center gap-2 rounded-xl border border-run/25 bg-run/[0.05] px-3 py-2">
            <span className="min-w-0 flex-1 text-[12.5px] leading-relaxed text-ink">
              {runMode === 'remote'
                ? `本轮协作已中断，还有 ${stepCount - doneCount} 个步骤未完成。`
                : `上次协作已中断，还有 ${stepCount - doneCount} 个步骤未完成。`}
            </span>
            <button
              type="button"
              onClick={onResume}
              className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-full bg-ink px-3.5 text-[12.5px] font-semibold text-white transition-colors hover:bg-brand"
            >
              <Play className="h-3.5 w-3.5 fill-current" aria-hidden />
              {runMode === 'remote' ? '重新发起本轮' : '继续任务'}
            </button>
          </div>
        )}
        <Composer
          compact
          value={draft}
          onChange={onDraftChange}
          onSubmit={onSubmit}
          onStop={onStop}
          running={running}
          queueMode={running}
          onQueue={onQueue}
          attachments={attachments}
          onFilesSelected={onFilesSelected}
          onRemoveAttachment={onRemoveAttachment}
          onRetryAttachment={onRetryAttachment}
          onVoice={onVoice}
          onSingleAgent={onSingleAgent}
          workspaceToolsEnabled={workspaceToolsEnabled}
          writePolicy={writePolicy}
          writePolicySaving={writePolicySaving}
          onChangeWritePolicy={onChangeWritePolicy}
          execPolicy={execPolicy}
          execPolicySaving={execPolicySaving}
          onChangeExecPolicy={onChangeExecPolicy}
        />
        <p className="mt-2 text-center text-[11.5px] text-ink-muted">
          {`${running ? '' : 'Enter 发送 · Shift + Enter 换行 · '}${
            remoteFallback
              ? remoteFallbackTitle === AUTH_REQUIRED_TITLE
                ? `${AUTH_REQUIRED_TITLE}：请在「连接设置」中保存访问令牌`
                : `${remoteFallbackTitle ?? '后端不可用'}，回复由本地演示脚本生成（演示结果）`
              : activeRunMode === 'mock'
                ? '回复由内置演示脚本生成（演示结果）'
                : runMode === 'remote'
                  ? '回复由已连接后端生成'
                  : '回复由内置演示脚本生成'
          }`}
        </p>
      </div>
    </div>
  );
});
