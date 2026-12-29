import { act, render, renderHook } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  WorkspaceProvider,
  useWorkspace,
  useWorkspaceActions,
  useWorkspaceProjectsSessions,
  useWorkspaceRemoteStatus,
  useWorkspaceState,
  type WorkspaceActions,
  type WorkspaceProjectsSessions,
  type WorkspaceRemoteStatus,
} from '@/lib/workspace';
import { resetRemoteState } from '@/lib/remoteData';
import type { WorkspaceState } from '@/lib/types';

const wrapper = ({ children }: { children: ReactNode }) => (
  <WorkspaceProvider>{children}</WorkspaceProvider>
);

describe('Workspace context split', () => {
  beforeEach(() => {
    resetRemoteState();
    window.localStorage.clear();
    vi.stubEnv('VITE_AGUI_ENDPOINT', '');
    vi.stubEnv('VITE_API_BASE_URL', '');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    resetRemoteState();
    window.localStorage.clear();
  });

  it('does not re-render actions or remote-status consumers on streaming message/file deltas', () => {
    let stateRenders = 0;
    let actionsRenders = 0;
    let remoteRenders = 0;
    const states: WorkspaceState[] = [];
    const actionsList: WorkspaceActions[] = [];
    const remoteList: WorkspaceRemoteStatus[] = [];

    function StateProbe() {
      const state = useWorkspaceState();
      stateRenders += 1;
      states.push(state);
      return <div data-testid="state-probe" />;
    }

    function ActionsProbe() {
      const actions = useWorkspaceActions();
      actionsRenders += 1;
      actionsList.push(actions);
      return <div data-testid="actions-probe" />;
    }

    function RemoteProbe() {
      const remote = useWorkspaceRemoteStatus();
      remoteRenders += 1;
      remoteList.push(remote);
      return <div data-testid="remote-probe">{remote.remoteFallback ?? 'none'}</div>;
    }

    const { getByTestId } = render(
      <WorkspaceProvider>
        <StateProbe />
        <ActionsProbe />
        <RemoteProbe />
      </WorkspaceProvider>,
    );

    const baseline = { stateRenders, actionsRenders, remoteRenders };
    const actionsBefore = actionsList[actionsList.length - 1];
    const remoteBefore = remoteList[remoteList.length - 1];
    expect(actionsBefore).toBeDefined();
    expect(remoteBefore).toBeDefined();

    act(() => {
      actionsBefore.applyEngineEvent({
        type: 'message_delta',
        message_id: 'msg_demo_1',
        delta: '流式增量',
      });
      actionsBefore.applyEngineEvent({
        type: 'file_delta',
        file_id: 'fil_demo_research',
        delta: '文件增量',
      });
    });

    const latestState = states[states.length - 1];
    // State consumer updates with the streaming content.
    expect(stateRenders).toBeGreaterThan(baseline.stateRenders);
    expect(latestState.messages.find((m) => m.id === 'msg_demo_1')?.content).toContain('流式增量');
    expect(latestState.files.find((f) => f.id === 'fil_demo_research')?.content).toContain(
      '文件增量',
    );
    expect(getByTestId('state-probe')).toBeInTheDocument();

    // Actions and remote-status consumers are isolated from state-only updates.
    expect(actionsRenders).toBe(baseline.actionsRenders);
    expect(remoteRenders).toBe(baseline.remoteRenders);
    expect(actionsList[actionsList.length - 1]).toBe(actionsBefore);
    expect(remoteList[remoteList.length - 1]).toBe(remoteBefore);
  });

  it('keeps actions and remote status values stable across state updates', () => {
    const { result } = renderHook(
      () => ({
        state: useWorkspaceState(),
        actions: useWorkspaceActions(),
        remote: useWorkspaceRemoteStatus(),
      }),
      { wrapper },
    );

    const actionsBefore = result.current.actions;
    const remoteBefore = result.current.remote;
    const createProjectBefore = result.current.actions.createProject;

    act(() => {
      result.current.actions.applyEngineEvent({
        type: 'message_delta',
        message_id: 'msg_demo_1',
        delta: '增量',
      });
    });

    expect(result.current.state.messages.find((m) => m.id === 'msg_demo_1')?.content).toContain(
      '增量',
    );
    expect(result.current.actions).toBe(actionsBefore);
    expect(result.current.actions.createProject).toBe(createProjectBefore);
    expect(result.current.remote).toBe(remoteBefore);
  });

  it('re-renders only remote-status consumers when the remote fallback changes', () => {
    let stateRenders = 0;
    let actionsRenders = 0;
    let remoteRenders = 0;
    const actionsList: WorkspaceActions[] = [];

    function StateProbe() {
      useWorkspaceState();
      stateRenders += 1;
      return null;
    }

    function ActionsProbe() {
      const actions = useWorkspaceActions();
      actionsRenders += 1;
      actionsList.push(actions);
      return null;
    }

    function RemoteProbe() {
      const remote = useWorkspaceRemoteStatus();
      remoteRenders += 1;
      return <div data-testid="remote-probe">{remote.remoteFallback ?? 'none'}</div>;
    }

    const { getByTestId } = render(
      <WorkspaceProvider>
        <StateProbe />
        <ActionsProbe />
        <RemoteProbe />
      </WorkspaceProvider>,
    );

    const baseline = { stateRenders, actionsRenders, remoteRenders };
    expect(getByTestId('remote-probe')).toHaveTextContent('none');

    const actions = actionsList[actionsList.length - 1];
    act(() => {
      actions.notifyRemoteFallback('后端暂时不可用');
    });

    expect(remoteRenders).toBeGreaterThan(baseline.remoteRenders);
    expect(getByTestId('remote-probe')).toHaveTextContent('后端暂时不可用');
    expect(stateRenders).toBe(baseline.stateRenders);
    expect(actionsRenders).toBe(baseline.actionsRenders);

    act(() => {
      actions.dismissRemoteFallback();
    });
    expect(getByTestId('remote-probe')).toHaveTextContent('none');
    expect(stateRenders).toBe(baseline.stateRenders);
    expect(actionsRenders).toBe(baseline.actionsRenders);
  });

  it('keeps projects/sessions consumers stable across streaming tokens but re-renders when lists change', () => {
    let navRenders = 0;
    let actionsRenders = 0;
    const navList: WorkspaceProjectsSessions[] = [];
    const actionsList: WorkspaceActions[] = [];

    function NavProbe() {
      const nav = useWorkspaceProjectsSessions();
      navRenders += 1;
      navList.push(nav);
      return null;
    }

    function ActionsProbe() {
      const actions = useWorkspaceActions();
      actionsRenders += 1;
      actionsList.push(actions);
      return null;
    }

    render(
      <WorkspaceProvider>
        <NavProbe />
        <ActionsProbe />
      </WorkspaceProvider>,
    );
    const baseline = { navRenders, actionsRenders };
    const navBefore = navList[navList.length - 1];
    const actions = actionsList[actionsList.length - 1];
    expect(navBefore).toBeDefined();

    act(() => {
      actions.applyEngineEvent({
        type: 'message_delta',
        message_id: 'msg_demo_1',
        delta: '流式增量',
      });
      actions.applyEngineEvent({
        type: 'file_delta',
        file_id: 'fil_demo_research',
        delta: '文件增量',
      });
    });

    // 侧边栏依赖的项目 / 会话切片不受流式 token 影响。
    expect(navRenders).toBe(baseline.navRenders);
    expect(actionsRenders).toBe(baseline.actionsRenders);
    expect(navList[navList.length - 1]).toBe(navBefore);

    // 项目 / 会话列表或选中项变化时才重新渲染。
    act(() => {
      actions.updateProject(navBefore.projects[0].id, { name: '改名后的项目' });
    });
    expect(navRenders).toBeGreaterThan(baseline.navRenders);
    const navAfter = navList[navList.length - 1];
    expect(navAfter).not.toBe(navBefore);
    expect(navAfter.projects[0].name).toBe('改名后的项目');
  });

  it('keeps the legacy useWorkspace hook compatible with the split contexts', () => {
    const { result } = renderHook(() => useWorkspace(), { wrapper });
    expect(result.current.state.sessions[0].id).toBe('ses_demo');
    expect(typeof result.current.createProject).toBe('function');
    expect(result.current.remoteFallback).toBeNull();
    expect(result.current.remoteLoading).toBe(false);
  });
});
