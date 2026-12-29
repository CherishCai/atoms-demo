import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { WriteApprovalDialog } from '@/components/chat/WriteApprovalDialog';
import { ToolCallList } from '@/components/chat/ToolCallList';
import { AGUI_CUSTOM, AgUiDecoder } from '@/lib/agui';
import { applyEngineEvent } from '@/lib/workspace/events';
import { createSeedState } from '@/lib/seed';
import type { ToolCall, WriteApproval } from '@/lib/types';

const baseApproval: WriteApproval = {
  id: 'appr_1',
  session_id: 'ses_1',
  message_id: 'msg_1',
  tool_id: 'tool_1',
  tool_name: 'edit_file',
  agent_id: 'coder',
  path: 'scripts/todo.py',
  change_type: 'update',
  old_content: "def greet():\n    return 'hello'\n",
  new_content: "def greet():\n    return 'hi'\n",
  diff: "--- a/scripts/todo.py\n+++ b/scripts/todo.py\n@@ -1,2 +1,2 @@\n def greet():\n-    return 'hello'\n+    return 'hi'\n",
  status: 'pending',
  reason: '',
  requested_at: '2026-01-01T00:00:00.000Z',
  decided_at: null,
  decided_by: '',
};

describe('WriteApprovalDialog', () => {
  it('shows path, change type and unified diff, and submits approve / reject reason', async () => {
    const onApprove = vi.fn().mockResolvedValue(undefined);
    const onReject = vi.fn().mockResolvedValue(undefined);
    const { rerender } = render(
      <WriteApprovalDialog approval={baseApproval} onApprove={onApprove} onReject={onReject} />,
    );

    expect(screen.getByTestId('write-approval-dialog')).toHaveAttribute('data-status', 'pending');
    expect(screen.getByTestId('approval-path')).toHaveTextContent('scripts/todo.py');
    expect(screen.getByText('修改文件')).toBeInTheDocument();
    expect(screen.getByTestId('approval-status-badge')).toHaveTextContent('待审批');
    // 复用现有 DiffView：显示新增/删除行与统计。
    expect(screen.getByTestId('diff-additions')).toHaveTextContent('+1');
    expect(screen.getByTestId('diff-deletions')).toHaveTextContent('-1');
    expect(screen.getByTestId('diff-remove')).toHaveTextContent("return 'hello'");
    expect(screen.getByTestId('diff-add')).toHaveTextContent("return 'hi'");

    // 拒绝时可填写原因。
    fireEvent.change(screen.getByLabelText('拒绝原因'), {
      target: { value: '保持旧返回值' },
    });
    fireEvent.click(screen.getByRole('button', { name: '拒绝写入' }));
    await waitFor(() => expect(onReject).toHaveBeenCalledWith('保持旧返回值'));
    expect(onApprove).not.toHaveBeenCalled();

    // 等待拒绝请求处理完成、按钮解除禁用后再批准，避免立即点击被 busy 状态忽略。
    const approveButton = screen.getByRole('button', { name: '批准写入' });
    await waitFor(() => expect(approveButton).not.toBeDisabled());
    fireEvent.click(approveButton);
    await waitFor(() => expect(onApprove).toHaveBeenCalledTimes(1));

    // 已批准 / 已拒绝状态可见且不再显示操作按钮。
    rerender(
      <WriteApprovalDialog
        approval={{ ...baseApproval, status: 'approved', decided_by: 'user', decided_at: '2026-01-01T00:01:00.000Z' }}
        onApprove={onApprove}
        onReject={onReject}
        onClose={vi.fn()}
      />,
    );
    expect(screen.getByTestId('approval-status-badge')).toHaveTextContent('已批准');
    expect(screen.queryByRole('button', { name: '批准写入' })).not.toBeInTheDocument();
    expect(screen.getByTestId('approval-result')).toHaveTextContent('已批准并写入工作区');

    rerender(
      <WriteApprovalDialog
        approval={{
          ...baseApproval,
          status: 'rejected',
          reason: '先不要修改',
          decided_by: 'user',
          decided_at: '2026-01-01T00:02:00.000Z',
        }}
        onApprove={onApprove}
        onReject={onReject}
        onClose={vi.fn()}
      />,
    );
    expect(screen.getByTestId('approval-status-badge')).toHaveTextContent('已拒绝');
    expect(screen.getByTestId('approval-result')).toHaveTextContent('先不要修改');
    expect(screen.getByTestId('approval-result')).toHaveTextContent('已拒绝，本次不会修改工作区文件');
  });

  it('manages modal focus and never closes a pending approval with Escape', () => {
    const trigger = document.createElement('button');
    trigger.textContent = '打开审批';
    document.body.appendChild(trigger);
    trigger.focus();
    const onClose = vi.fn();
    const { rerender, unmount } = render(
      <WriteApprovalDialog
        approval={baseApproval}
        onApprove={vi.fn()}
        onReject={vi.fn()}
        onClose={onClose}
      />,
    );

    // 初始焦点位于对话框内。
    expect(screen.getByTestId('write-approval-dialog')).toContainElement(
      document.activeElement as HTMLElement,
    );
    expect(document.activeElement).not.toBe(document.body);

    // pending 审批即使传入 onClose，Esc 也不能误关闭。
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onClose).not.toHaveBeenCalled();

    // 已决审批的 Esc 语义与 onClose 一致。
    rerender(
      <WriteApprovalDialog
        approval={{ ...baseApproval, status: 'approved', decided_by: 'user' }}
        onApprove={vi.fn()}
        onReject={vi.fn()}
        onClose={onClose}
      />,
    );
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);

    unmount();
    expect(trigger).toHaveFocus();
    trigger.remove();
  });

  it('creates new-file diff when old content is empty and shows submitting state on error', async () => {
    let rejectFn!: (err: Error) => void;
    const onApprove = vi.fn(
      () =>
        new Promise<void>((_, reject) => {
          rejectFn = reject;
        }),
    );
    render(
      <WriteApprovalDialog
        approval={{
          ...baseApproval,
          change_type: 'create',
          old_content: '',
          new_content: "print('new')\n",
          tool_name: 'write_file',
        }}
        onApprove={onApprove}
        onReject={vi.fn()}
      />,
    );
    expect(screen.getByText('新建文件')).toBeInTheDocument();
    expect(screen.getAllByTestId('diff-add')[0]).toHaveTextContent("print('new')");
    fireEvent.click(screen.getByRole('button', { name: '批准写入' }));
    await waitFor(() => expect(screen.getByText('处理中…')).toBeInTheDocument());
    rejectFn(new Error('审批已失效'));
    expect(await screen.findByRole('alert')).toHaveTextContent('审批已失效');
  });
});

describe('ToolCallList awaiting approval', () => {
  it('renders awaiting_approval status and locates the approval from the tool card', () => {
    const onOpenApproval = vi.fn();
    const tool: ToolCall = {
      id: 'tool_1',
      name: 'write_file',
      action: '写入文件',
      target: 'scripts/a.py',
      input: '{}',
      status: 'awaiting_approval',
      started_at: '2026-01-01T00:00:00.000Z',
      approval_id: 'appr_1',
    };
    render(<ToolCallList tools={[tool]} messageId="msg_1" onOpenApproval={onOpenApproval} />);
    expect(screen.getByText('待审批')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /查看审批详情/ }));
    expect(onOpenApproval).toHaveBeenCalledWith('appr_1');
  });
});


describe('write approval events', () => {
  it('decodes CUSTOM write_approval_update and keeps a settled approval from being reverted', () => {
    const decoder = new AgUiDecoder({ sessionId: 'ses_1', nextSeq: 0 });
    const decoded = decoder.push({
      type: 'CUSTOM',
      name: AGUI_CUSTOM.writeApprovalUpdate,
      value: { approval: baseApproval },
    });
    expect(decoded).toEqual([{ type: 'write_approval_update', approval: baseApproval }]);

    const seed = createSeedState();
    const pendingState = applyEngineEvent(
      seed,
      { type: 'write_approval_update', approval: baseApproval },
      false,
    );
    expect(pendingState.write_approvals?.find((a) => a.id === 'appr_1')?.status).toBe('pending');
    const approved = { ...baseApproval, status: 'approved' as const, decided_by: 'user' };
    const approvedState = applyEngineEvent(
      pendingState,
      { type: 'write_approval_update', approval: approved },
      false,
    );
    expect(approvedState.write_approvals?.find((a) => a.id === 'appr_1')?.status).toBe('approved');
    // 迟到的 pending 重放事件不回退已决终态。
    const replayedState = applyEngineEvent(
      approvedState,
      { type: 'write_approval_update', approval: baseApproval },
      false,
    );
    expect(replayedState.write_approvals?.find((a) => a.id === 'appr_1')?.status).toBe('approved');
  });

  it('renders command execution approvals with the command block instead of a file diff', async () => {
    const commandApproval: WriteApproval = {
      ...baseApproval,
      id: 'appr_cmd',
      tool_name: 'run_command',
      agent_id: 'coder',
      path: 'command',
      change_type: 'command',
      old_content: '',
      new_content: 'rm -rf build && pytest -q',
      diff: '执行命令：rm -rf build && pytest -q',
    };
    const onApprove = vi.fn().mockResolvedValue(undefined);
    const onReject = vi.fn().mockResolvedValue(undefined);
    const { rerender } = render(
      <WriteApprovalDialog approval={commandApproval} onApprove={onApprove} onReject={onReject} />,
    );

    expect(screen.getByRole('dialog', { name: '命令执行审批' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: '命令执行审批' })).toBeInTheDocument();
    expect(screen.getByText('执行命令')).toBeInTheDocument();
    expect(screen.getByTestId('approval-command')).toHaveTextContent('rm -rf build && pytest -q');
    // 命令审批不渲染文件 Diff。
    expect(screen.queryByTestId('approval-diff')).not.toBeInTheDocument();
    expect(screen.getByText(/批准后将在会话沙箱中执行该命令/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '拒绝执行' }));
    await waitFor(() => expect(onReject).toHaveBeenCalledWith(''));
    const approveButton = screen.getByRole('button', { name: '批准执行' });
    await waitFor(() => expect(approveButton).not.toBeDisabled());
    fireEvent.click(approveButton);
    await waitFor(() => expect(onApprove).toHaveBeenCalledTimes(1));

    rerender(
      <WriteApprovalDialog
        approval={{ ...commandApproval, status: 'rejected', decided_by: 'user', decided_at: '2026-01-01T00:01:00.000Z' }}
        onApprove={onApprove}
        onReject={onReject}
        onClose={vi.fn()}
      />,
    );
    expect(screen.getByTestId('approval-status-badge')).toHaveTextContent('已拒绝');
    expect(screen.getByTestId('approval-result')).toHaveTextContent('已拒绝，本次不会执行该命令');
    expect(screen.queryByRole('button', { name: '批准执行' })).not.toBeInTheDocument();
  });
});
