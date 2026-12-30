import { sonnerMock } from '../helpers/mocks';
import { deferred } from '../helpers/async';
import { act, renderHook, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { ExecPolicy, WriteApprovalPolicy } from '@/lib/types';

const mocks = vi.hoisted(() => ({
  toast: vi.fn(),
}));

vi.mock('@/components/ui/sonner', () => sonnerMock(mocks.toast));

import { useSessionPolicies } from '@/pages/session/useSessionPolicies';

function makeProps(overrides: Partial<Parameters<typeof useSessionPolicies>[0]> = {}) {
  return {
    sessionId: 'ses_1',
    enabled: true,
    getWritePolicy: vi.fn().mockResolvedValue('auto' as WriteApprovalPolicy),
    setWritePolicy: vi.fn((_id: string, policy: WriteApprovalPolicy) =>
      Promise.resolve(policy),
    ),
    getExecPolicy: vi.fn().mockResolvedValue('auto' as ExecPolicy),
    setExecPolicy: vi.fn((_id: string, policy: ExecPolicy) => Promise.resolve(policy)),
    refreshApprovals: vi.fn().mockResolvedValue(undefined),
    waitForRemoteWrites: vi.fn().mockResolvedValue(undefined),
    ...overrides,
  };
}

describe('useSessionPolicies', () => {
  it('loads policies after remote writes settle and refreshes approvals', async () => {
    const props = makeProps({
      getWritePolicy: vi.fn().mockResolvedValue('ask'),
      getExecPolicy: vi.fn().mockResolvedValue('ask'),
    });
    const { result, unmount } = renderHook(() => useSessionPolicies(props));
    await waitFor(() => expect(result.current.writePolicy).toBe('ask'));
    await waitFor(() => expect(result.current.execPolicy).toBe('ask'));
    expect(props.waitForRemoteWrites).toHaveBeenCalled();
    expect(props.refreshApprovals).toHaveBeenCalledWith('ses_1');
    unmount();
  });

  it('resets policy and saving state when disabled and ignores in-flight save responses', async () => {
    let resolveWrite!: (policy: WriteApprovalPolicy) => void;
    const setWritePolicy = vi.fn(
      () =>
        new Promise<WriteApprovalPolicy>((resolve) => {
          resolveWrite = resolve;
        }),
    );
    const props = makeProps({ setWritePolicy });
    const { result, rerender, unmount } = renderHook(
      (current: Parameters<typeof useSessionPolicies>[0]) => useSessionPolicies(current),
      { initialProps: props },
    );
    await waitFor(() => expect(props.getWritePolicy).toHaveBeenCalled());

    await act(async () => {
      result.current.handleChangePolicy('ask');
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(result.current.writePolicy).toBe('ask');
    expect(result.current.writePolicySaving).toBe(true);

    rerender({ ...props, enabled: false });
    await waitFor(() => expect(result.current.writePolicy).toBe('auto'));
    expect(result.current.writePolicySaving).toBe(false);
    expect(result.current.execPolicy).toBe('auto');
    expect(result.current.execPolicySaving).toBe(false);

    // 禁用后在途保存响应迟到，不得把策略改回 ask 或重新置为保存中。
    await act(async () => {
      resolveWrite('ask');
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(result.current.writePolicy).toBe('auto');
    expect(result.current.writePolicySaving).toBe(false);
    expect(mocks.toast).not.toHaveBeenCalled();
    unmount();
  });

  it('ignores in-flight load responses after switching back to local mode', async () => {
    let resolveWriteRead!: (policy: WriteApprovalPolicy) => void;
    const getWritePolicy = vi.fn(
      () =>
        new Promise<WriteApprovalPolicy>((resolve) => {
          resolveWriteRead = resolve;
        }),
    );
    const props = makeProps({ getWritePolicy });
    const { result, rerender, unmount } = renderHook(
      (current: Parameters<typeof useSessionPolicies>[0]) => useSessionPolicies(current),
      { initialProps: props },
    );
    await waitFor(() => expect(getWritePolicy).toHaveBeenCalled());

    rerender({ ...props, enabled: false });
    await act(async () => {
      resolveWriteRead('ask');
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(result.current.writePolicy).toBe('auto');
    expect(result.current.writePolicySaving).toBe(false);
    unmount();
  });

  it('rolls back write and exec policies with failure toasts when saving fails', async () => {
    const setWritePolicy = vi.fn().mockRejectedValue(new Error('write boom'));
    const setExecPolicy = vi.fn().mockRejectedValue(new Error('exec boom'));
    const props = makeProps({ setWritePolicy, setExecPolicy });
    const { result, unmount } = renderHook(() => useSessionPolicies(props));
    await waitFor(() => expect(props.getWritePolicy).toHaveBeenCalled());

    await act(async () => {
      result.current.handleChangePolicy('ask');
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(result.current.writePolicy).toBe('auto');
    expect(result.current.writePolicySaving).toBe(false);
    expect(mocks.toast).toHaveBeenCalledWith('切换写文件审批策略失败', {
      description: 'write boom',
    });

    await act(async () => {
      result.current.handleChangeExecPolicy('ask');
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(result.current.execPolicy).toBe('auto');
    expect(result.current.execPolicySaving).toBe(false);
    expect(mocks.toast).toHaveBeenCalledWith('切换命令执行审批策略失败', {
      description: 'exec boom',
    });
    unmount();
  });

  it('waits for queued remote writes before saving and serializes same-tick double clicks', async () => {
    const queue = deferred<void>();
    const setWritePolicy = vi.fn((_id: string, policy: WriteApprovalPolicy) =>
      Promise.resolve(policy),
    );
    const props = makeProps({
      setWritePolicy,
      waitForRemoteWrites: vi.fn(() => queue.promise),
    });
    const { result, unmount } = renderHook(() => useSessionPolicies(props));

    await act(async () => {
      result.current.handleChangePolicy('ask');
      result.current.handleChangePolicy('ask');
    });
    expect(result.current.writePolicy).toBe('ask');
    expect(result.current.writePolicySaving).toBe(true);
    // 写队列未落库前不发起 PUT，同一 tick 双击只保留一次在途保存。
    expect(setWritePolicy).not.toHaveBeenCalled();

    await act(async () => {
      queue.resolve();
      await queue.promise;
      await Promise.resolve();
      await Promise.resolve();
    });
    await waitFor(() => expect(result.current.writePolicySaving).toBe(false));
    expect(setWritePolicy).toHaveBeenCalledTimes(1);
    expect(setWritePolicy).toHaveBeenCalledWith('ses_1', 'ask');
    unmount();
  });

  it('waits for queued remote writes before refreshing approvals', async () => {
    const queue = deferred<void>();
    const refreshApprovals = vi.fn().mockResolvedValue(undefined);
    const props = makeProps({
      refreshApprovals,
      waitForRemoteWrites: vi.fn(() => queue.promise),
    });
    const { unmount } = renderHook(() => useSessionPolicies(props));
    await act(async () => {
      await Promise.resolve();
    });
    expect(refreshApprovals).not.toHaveBeenCalled();

    await act(async () => {
      queue.resolve();
      await queue.promise;
      await Promise.resolve();
      await Promise.resolve();
    });
    await waitFor(() => expect(refreshApprovals).toHaveBeenCalledWith('ses_1'));
    unmount();
  });

  it('resets policy and saving state immediately when switching sessions', async () => {
    let resolveSecond!: (policy: WriteApprovalPolicy) => void;
    const getWritePolicy = vi.fn((id: string) =>
      id === 'ses_1'
        ? Promise.resolve('ask' as WriteApprovalPolicy)
        : new Promise<WriteApprovalPolicy>((resolve) => {
            resolveSecond = resolve;
          }),
    );
    const props = makeProps({ getWritePolicy });
    const { result, rerender, unmount } = renderHook(
      (current: Parameters<typeof useSessionPolicies>[0]) => useSessionPolicies(current),
      { initialProps: props },
    );
    await waitFor(() => expect(result.current.writePolicy).toBe('ask'));

    rerender({ ...props, sessionId: 'ses_2' });
    // 切换会话立即回到初始值，不闪现上一会话的策略。
    expect(result.current.writePolicy).toBe('auto');
    expect(result.current.execPolicy).toBe('auto');
    expect(result.current.writePolicySaving).toBe(false);
    expect(result.current.execPolicySaving).toBe(false);

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(getWritePolicy).toHaveBeenCalledWith('ses_2');
    await act(async () => {
      resolveSecond('ask');
      await Promise.resolve();
      await Promise.resolve();
    });
    await waitFor(() => expect(result.current.writePolicy).toBe('ask'));
    unmount();
  });

  it('applies saved policies and announces successful switches', async () => {
    const props = makeProps({
      setWritePolicy: vi.fn().mockResolvedValue('ask'),
      setExecPolicy: vi.fn().mockResolvedValue('ask'),
    });
    const { result, unmount } = renderHook(() => useSessionPolicies(props));
    await waitFor(() => expect(props.getWritePolicy).toHaveBeenCalled());

    await act(async () => {
      result.current.handleChangePolicy('ask');
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(result.current.writePolicy).toBe('ask');
    expect(result.current.writePolicySaving).toBe(false);
    expect(mocks.toast).toHaveBeenCalledWith('写文件审批策略已切换为写前审批', expect.objectContaining({}));

    await act(async () => {
      result.current.handleChangeExecPolicy('ask');
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(result.current.execPolicy).toBe('ask');
    expect(result.current.execPolicySaving).toBe(false);
    expect(mocks.toast).toHaveBeenCalledWith('命令执行审批策略已切换为执行前审批', expect.objectContaining({}));
    unmount();
  });
});
