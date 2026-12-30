import { sonnerMock } from '../helpers/mocks';
import { act, renderHook, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Session } from '@/lib/types';

const mocks = vi.hoisted(() => ({
  runAgUiSession: vi.fn(),
  attachAgUiSession: vi.fn(),
  aguiSource: vi.fn<() => 'mock' | 'remote'>(() => 'mock'),
  toast: vi.fn(),
}));

vi.mock('@/lib/aguiClient', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/aguiClient')>();
  return {
    ...actual,
    runAgUiSession: mocks.runAgUiSession,
    attachAgUiSession: mocks.attachAgUiSession,
    aguiSource: mocks.aguiSource,
  };
});

vi.mock('@/components/ui/sonner', () => sonnerMock(mocks.toast));

import { WorkspaceProvider, useWorkspace } from '@/lib/workspace';
import { runKeyOfStep } from '@/lib/demoEngine';
import { useSessionRun } from '@/pages/session/useSessionRun';

const wrapper = ({ children }: { children: ReactNode }) => (
  <WorkspaceProvider>{children}</WorkspaceProvider>
);

function useHarness() {
  const ws = useWorkspace();
  const sessionId = ws.state.active_session_id ?? '';
  const session = ws.state.sessions.find((s) => s.id === sessionId);
  const messages = ws.state.messages
    .filter((m) => m.session_id === sessionId)
    .sort((a, b) => a.seq - b.seq);
  const tasks = ws.state.tasks.filter((t) => t.session_id === sessionId);
  const steps = ws.state.steps.filter((s) => s.session_id === sessionId);
  const files = ws.state.files.filter((f) => f.session_id === sessionId);
  const lastUserMessage = [...messages].reverse().find((m) => m.role === 'user');
  const latestRunKey = steps.length ? runKeyOfStep(steps[steps.length - 1]!) : null;
  const run = useSessionRun({
    sessionId,
    session,
    locationSearch: '',
    navigate: vi.fn() as unknown as Parameters<typeof useSessionRun>[0]['navigate'],
    messages,
    tasks,
    files,
    queued: [],
    steps,
    lastUserMessage,
    latestRunKey,
    addUserMessage: ws.addUserMessage,
    removeQueued: ws.removeQueued,
    applyEngineEvent: ws.applyEngineEvent,
    interruptSession: ws.interruptSession,
    notifyRemoteFallback: ws.notifyRemoteFallback,
    dismissRemoteFallback: ws.dismissRemoteFallback,
    refreshSession: ws.refreshSession,
    waitForRemoteWrites: ws.waitForRemoteWrites,
  });
  return { ws, run, latestRunKey };
}

describe('local fork + resume', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.aguiSource.mockReturnValue('mock');
    mocks.runAgUiSession.mockImplementation(
      async (opts: Parameters<typeof mocks.runAgUiSession>[0]) => {
        opts.onSource?.('mock');
      },
    );
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('resumes a forked session with all copied run tasks matched and no duplicates', async () => {
    const { result, unmount } = renderHook(() => useHarness(), { wrapper });
    let forked!: Session;
    await act(async () => {
      forked = await result.current.ws.forkSession('ses_demo');
    });
    await waitFor(() => expect(result.current.ws.state.active_session_id).toBe(forked.id));

    const forkedTasks = result.current.ws.state.tasks.filter((t) => t.session_id === forked.id);
    const forkedSteps = result.current.ws.state.steps.filter((s) => s.session_id === forked.id);
    const latestKey = result.current.latestRunKey;
    expect(latestKey).toBeTruthy();
    expect(forkedTasks.length).toBeGreaterThan(0);
    expect(forkedTasks.every((t) => t.id.startsWith(`tsk_${latestKey}_`))).toBe(true);
    expect(forkedSteps.every((s) => runKeyOfStep(s) === latestKey)).toBe(true);

    await waitFor(() => expect(result.current.run.running).toBe(false));
    act(() => {
      result.current.run.handleResume();
    });
    await waitFor(() => expect(mocks.runAgUiSession).toHaveBeenCalledTimes(1));
    const opts = mocks.runAgUiSession.mock.calls[0][0];
    expect(opts.resume?.runId).toBe(latestKey);
    expect(opts.resume?.tasks.map((t: { id: string }) => t.id).sort()).toEqual(
      forkedTasks.map((t) => t.id).sort(),
    );
    // 副本任务全部归属本轮运行：不会重复建任务，也不会把旧任务算作已有任务。
    expect(opts.existingTaskCount).toBe(0);
    unmount();
  });
});
