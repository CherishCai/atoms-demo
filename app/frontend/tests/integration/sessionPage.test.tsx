import { act, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react';
import { useLayoutEffect } from 'react';
import { MemoryRouter, Route, Routes, useLocation, useNavigate } from 'react-router-dom';
import { describe, expect, it, vi } from 'vitest';
import SessionPage from '@/pages/SessionPage';
import HomePage from '@/pages/HomePage';
import { useSandboxActions } from '@/pages/session/useSandboxActions';
import { WorkspaceProvider } from '@/lib/workspace';
import { ComingSoonProvider } from '@/components/common/ComingSoon';
import { createSeedState } from '@/lib/seed';
import { saveState } from '@/lib/store';
import { resetRemoteState } from '@/lib/remoteData';
import type { EngineEvent, FileArtifact, Project, Session } from '@/lib/types';

function renderSession(path = '/sessions/ses_demo') {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <WorkspaceProvider>
        <ComingSoonProvider>
          <Routes>
            <Route path="/sessions/:sessionId" element={<SessionPage />} />
          </Routes>
        </ComingSoonProvider>
      </WorkspaceProvider>
    </MemoryRouter>,
  );
}

describe('SessionPage integration', () => {
  it('renders the seeded session timeline, tasks, files and steps', () => {
    renderSession();
    expect(screen.getByRole('heading', { name: '多智能体协作初版方案' })).toBeInTheDocument();
    expect(screen.getAllByText('AI 多智能体工程').length).toBeGreaterThan(0);
    expect(screen.getAllByText('已完成').length).toBeGreaterThan(0);
    expect(screen.getByText(/初版方案已完成汇总/)).toBeInTheDocument();
    expect(screen.getByText('信息架构梳理完成：页面采用「首页输入 → 会话工作台」两段式；会话页由对话流、过程步骤、任务与文件面板组成，核心流程可完整走通。')).toBeInTheDocument();
    const assignmentCards = screen.getAllByTestId('assignment-card');
    expect(assignmentCards.length).toBeGreaterThan(0);
    expect(assignmentCards[0]).toHaveAttribute('data-assignment-status', 'done');
    // task / file tabs
    fireEvent.click(screen.getByRole('tab', { name: /任务/ }));
    expect(screen.getAllByText('梳理信息架构与交互范围').length).toBeGreaterThan(0);
    fireEvent.click(screen.getByRole('tab', { name: /文件/ }));
    expect(screen.getAllByText('调研报告.md').length).toBeGreaterThan(0);
  });

  it('runs a file with appended arguments and with a full command override', async () => {
    renderSession();
    fireEvent.click(screen.getByRole('tab', { name: /文件/ }));
    fireEvent.click(screen.getByRole('button', { name: '在代码面板打开 调研报告.md' }));
    const codePanel = await screen.findByTestId('code-panel');
    fireEvent.click(within(codePanel).getByRole('button', { name: '运行当前文件' }));
    await waitFor(
      () => expect(screen.getByTestId('run-status')).toHaveTextContent('运行成功 · 退出码 0'),
      { timeout: 6000 },
    );

    // 追加运行参数。
    fireEvent.change(screen.getByLabelText('运行参数'), { target: { value: '--verbose' } });
    fireEvent.click(screen.getByTestId('run-with-options'));
    await waitFor(
      () =>
        expect(screen.getByTestId('terminal-output')).toHaveTextContent(
          "head -n 20 'docs/调研报告.md' --verbose",
        ),
      { timeout: 6000 },
    );
    await waitFor(
      () => expect(screen.getByTestId('run-status')).toHaveTextContent('运行成功 · 退出码 0'),
      { timeout: 6000 },
    );

    // 完整命令：切换时预填默认命令，可整体改写。
    fireEvent.click(screen.getByRole('button', { name: '完整命令' }));
    const commandInput = screen.getByLabelText('完整运行命令');
    expect(commandInput).toHaveValue("wc -l 'docs/调研报告.md' && head -n 20 'docs/调研报告.md'");
    fireEvent.change(commandInput, { target: { value: "wc -l 'docs/调研报告.md'" } });
    fireEvent.click(screen.getByTestId('run-with-options'));
    await waitFor(
      () => expect(screen.getByTestId('terminal-output')).toHaveTextContent("$ wc -l 'docs/调研报告.md'"),
      { timeout: 6000 },
    );
    await waitFor(
      () => expect(screen.getByTestId('run-status')).toHaveTextContent('运行成功 · 退出码 0'),
      { timeout: 6000 },
    );
  });

  it('shows the empty state for a missing session', () => {
    renderSession('/sessions/does_not_exist');
    expect(screen.getByText('会话不存在或已被删除')).toBeInTheDocument();
  });

  it('opens a file in the code panel, runs it, then uses the terminal and fullscreen', async () => {
    renderSession();
    fireEvent.click(screen.getByRole('tab', { name: /文件/ }));
    fireEvent.click(screen.getByRole('button', { name: '在代码面板打开 调研报告.md' }));

    const codePanel = await screen.findByTestId('code-panel');
    expect(within(codePanel).getByRole('tab', { name: /调研报告.md/ })).toBeInTheDocument();

    // Run the file: sandbox dock opens on the merged terminal and the mock stream finishes successfully.
    fireEvent.click(within(codePanel).getByRole('button', { name: '运行当前文件' }));
    const dock = await screen.findByTestId('sandbox-dock');
    expect(within(dock).getByRole('tab', { name: /终端/ })).toHaveAttribute('aria-selected', 'true');
    await waitFor(
      () => expect(screen.getByTestId('run-status')).toHaveTextContent('运行成功 · 退出码 0'),
      { timeout: 6000 },
    );
    expect(screen.getByTestId('terminal-runtime')).toHaveTextContent('Podman 容器');
    expect(screen.getByTestId('terminal-output')).toHaveTextContent('调研报告.md');

    // Continue in the terminal with a command.
    const input = await screen.findByLabelText('终端命令输入');
    fireEvent.change(input, { target: { value: 'ls' } });
    fireEvent.click(screen.getByRole('button', { name: '执行命令' }));
    await waitFor(
      () => expect(screen.getByTestId('terminal-output')).toHaveTextContent('docs/调研报告.md'),
      { timeout: 6000 },
    );

    // Fullscreen toggle and Esc.
    fireEvent.click(screen.getByRole('button', { name: '全屏显示' }));
    expect(screen.getByTestId('sandbox-dock')).toHaveAttribute('data-fullscreen', 'true');
    expect(screen.getByTestId('terminal-panel')).toHaveAttribute('data-fullscreen', 'true');
    expect(screen.getByText('全屏模式 · 按 Esc 退出')).toBeInTheDocument();
    fireEvent.keyDown(window, { key: 'Escape' });
    await waitFor(() =>
      expect(screen.getByTestId('sandbox-dock')).toHaveAttribute('data-fullscreen', 'false'),
    );

    // Clear terminal and collapse the dock.
    fireEvent.click(screen.getByRole('button', { name: '清屏' }));
    expect(screen.getByTestId('terminal-output')).toHaveTextContent('已连接到会话沙箱容器');
    fireEvent.click(screen.getByRole('button', { name: '收起运行与终端面板' }));
    await waitFor(() => expect(screen.queryByTestId('sandbox-dock')).not.toBeInTheDocument());
  });

  it('exits terminal fullscreen when closing the dock from the header before opening preview', async () => {
    renderSession();
    const terminalToggle = screen.getByRole('button', { name: '打开终端' });
    fireEvent.click(terminalToggle);
    expect(await screen.findByTestId('terminal-panel')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '全屏显示' }));
    expect(screen.getByTestId('sandbox-dock')).toHaveAttribute('data-fullscreen', 'true');

    // The header terminal toggle closes the dock and must also leave fullscreen.
    fireEvent.click(screen.getByRole('button', { name: '打开终端' }));
    await waitFor(() => expect(screen.queryByTestId('sandbox-dock')).not.toBeInTheDocument());

    // Opening preview afterwards must not inherit the stale fullscreen state.
    fireEvent.click(screen.getByRole('button', { name: '打开预览' }));
    const previewDock = await screen.findByTestId('sandbox-dock');
    expect(previewDock).toHaveAttribute('data-fullscreen', 'false');
    expect(previewDock).toHaveAttribute('data-dock-layout', 'fill');
  });

  it('restores focus to the header terminal button when closing fullscreen from inside the dock', async () => {
    renderSession();
    fireEvent.click(screen.getByRole('button', { name: '打开终端' }));
    expect(await screen.findByTestId('terminal-panel')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '全屏显示' }));
    expect(screen.getByTestId('sandbox-dock')).toHaveAttribute('data-fullscreen', 'true');

    fireEvent.click(screen.getByRole('button', { name: '收起运行与终端面板' }));
    await waitFor(() => expect(screen.queryByTestId('sandbox-dock')).not.toBeInTheDocument());
    expect(screen.getByRole('button', { name: '打开终端' })).toHaveFocus();
  });

  it('opens the terminal from the header button and persists terminal lines on close', async () => {
    renderSession();
    const timeline = screen.getByLabelText('会话消息时间线');
    expect(timeline.parentElement).not.toHaveClass('hidden');
    const headerBtn = screen.getByRole('button', { name: '打开终端' });
    fireEvent.click(headerBtn);
    expect(await screen.findByTestId('terminal-panel')).toBeInTheDocument();
    // The dock takes over the column: the timeline yields while the terminal is open.
    const dock = screen.getByTestId('sandbox-dock');
    expect(dock).toHaveAttribute('data-dock-layout', 'fill');
    expect(dock.className).toContain('flex-1');
    expect(timeline.parentElement).toHaveClass('hidden');
    fireEvent.change(screen.getByLabelText('终端命令输入'), { target: { value: 'pwd' } });
    fireEvent.click(screen.getByRole('button', { name: '执行命令' }));
    await waitFor(() => expect(screen.getByTestId('terminal-output')).toHaveTextContent('/workspace'), {
      timeout: 6000,
    });
    fireEvent.click(screen.getByRole('button', { name: '关闭终端' }));
    await waitFor(() => expect(screen.queryByTestId('terminal-panel')).not.toBeInTheDocument());
    expect(timeline.parentElement).not.toHaveClass('hidden');
  });

  it('sets the session title from the first user message in the composer', async () => {
    render(
      <MemoryRouter initialEntries={['/']}>
        <WorkspaceProvider>
          <ComingSoonProvider>
            <Routes>
              <Route path="/" element={<HomePage />} />
              <Route path="/sessions/:sessionId" element={<SessionPage />} />
            </Routes>
          </ComingSoonProvider>
        </WorkspaceProvider>
      </MemoryRouter>,
    );
    const input = document.querySelector('#composer-home') as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: '做一个工作台' } });
    fireEvent.click(screen.getByRole('button', { name: '发送需求' }));
    await waitFor(() =>
      expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('做一个工作台'),
    );
  });

  it('opens the narrow-view info panel as the single switcher and fills the content area', async () => {
    renderSession();
    const switcher = screen.getByRole('group', { name: '信息面板切换' });
    const timelineWrap = screen.getByLabelText('会话消息时间线').parentElement!;
    expect(timelineWrap).not.toHaveClass('max-xl:hidden');

    // The header switcher is the only tab entry for the narrow drawer: its panel has no tab row of its own.
    fireEvent.click(within(switcher).getByRole('button', { name: '过程 5' }));
    const panel = await screen.findByTestId('mobile-info-panel');
    expect(panel).toHaveClass('flex-1');
    expect(panel.className).not.toContain('max-h-[46vh]');
    expect(panel.querySelectorAll('[role="tab"]')).toHaveLength(0);
    expect(within(panel).getByText('协作进度')).toBeInTheDocument();
    expect(timelineWrap).toHaveClass('max-xl:hidden');
    expect(within(switcher).getByRole('button', { name: '过程 5' })).toHaveAttribute('aria-expanded', 'true');

    // Switching to another key swaps the content; clicking the active key closes the drawer and restores the timeline.
    fireEvent.click(within(switcher).getByRole('button', { name: '任务 5' }));
    expect(await screen.findByLabelText('任务清单')).toBeInTheDocument();
    expect(within(switcher).getByRole('button', { name: '过程 5' })).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(within(switcher).getByRole('button', { name: '任务 5' }));
    await waitFor(() => expect(screen.queryByTestId('mobile-info-panel')).not.toBeInTheDocument());
    expect(timelineWrap).not.toHaveClass('max-xl:hidden');

    // Opening the terminal takes over the content area and closes the narrow drawer.
    fireEvent.click(within(switcher).getByRole('button', { name: '文件 4' }));
    expect(await screen.findByTestId('mobile-info-panel')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '打开终端' }));
    await waitFor(() => expect(screen.queryByTestId('mobile-info-panel')).not.toBeInTheDocument());
    expect(screen.getByTestId('sandbox-dock')).toBeInTheDocument();
  });

  it('persists the session composer draft across remounts', () => {
    const { unmount } = renderSession();
    const composer = document.querySelector('#composer-compact') as HTMLTextAreaElement;
    fireEvent.change(composer, { target: { value: '未发送的会话草稿' } });
    expect(window.localStorage.getItem('atoms.composer.draft.v1:session:ses_demo')).toBe(
      '未发送的会话草稿',
    );
    unmount();

    renderSession();
    const restored = document.querySelector('#composer-compact') as HTMLTextAreaElement;
    expect(restored.value).toBe('未发送的会话草稿');
  });

  it('isolates composer drafts per session without flashing the previous draft on switch', async () => {
    const state = createSeedState();
    const otherSession = {
      ...state.sessions[0],
      id: 'ses_other_draft',
      title: '另一个草稿会话',
      status: 'done' as const,
      updated_at: '2026-01-01T00:00:00.000Z',
    };
    saveState({ ...state, sessions: [...state.sessions, otherSession] });

    const committedValues: string[] = [];
    function ComposerProbe() {
      const location = useLocation();
      useLayoutEffect(() => {
        const el = document.querySelector('#composer-compact') as HTMLTextAreaElement | null;
        if (el) committedValues.push(el.value);
      }, [location.pathname]);
      return null;
    }
    function SessionSwitcher() {
      const navigate = useNavigate();
      return (
        <>
          <button type="button" onClick={() => navigate('/sessions/ses_other_draft')}>
            去另一个会话
          </button>
          <button type="button" onClick={() => navigate('/sessions/ses_demo')}>
            回到原会话
          </button>
        </>
      );
    }

    render(
      <MemoryRouter initialEntries={['/sessions/ses_demo']}>
        <WorkspaceProvider>
          <ComingSoonProvider>
            <ComposerProbe />
            <SessionSwitcher />
            <Routes>
              <Route path="/sessions/:sessionId" element={<SessionPage />} />
            </Routes>
          </ComingSoonProvider>
        </WorkspaceProvider>
      </MemoryRouter>,
    );

    const composer = document.querySelector('#composer-compact') as HTMLTextAreaElement;
    fireEvent.change(composer, { target: { value: '会话 A 草稿' } });
    expect(window.localStorage.getItem('atoms.composer.draft.v1:session:ses_demo')).toBe('会话 A 草稿');

    committedValues.length = 0;
    fireEvent.click(screen.getByRole('button', { name: '去另一个会话' }));
    expect(await screen.findByRole('heading', { name: '另一个草稿会话' })).toBeInTheDocument();
    // 切换会话后的首次提交不得闪现上一会话的草稿。
    expect(committedValues).not.toContain('会话 A 草稿');
    expect(committedValues[committedValues.length - 1]).toBe('');
    expect((document.querySelector('#composer-compact') as HTMLTextAreaElement).value).toBe('');

    const otherComposer = document.querySelector('#composer-compact') as HTMLTextAreaElement;
    fireEvent.change(otherComposer, { target: { value: '会话 B 草稿' } });
    expect(window.localStorage.getItem('atoms.composer.draft.v1:session:ses_other_draft')).toBe(
      '会话 B 草稿',
    );
    expect(window.localStorage.getItem('atoms.composer.draft.v1:session:ses_demo')).toBe('会话 A 草稿');

    fireEvent.click(screen.getByRole('button', { name: '回到原会话' }));
    expect(
      await screen.findByRole('heading', { name: '多智能体协作初版方案' }),
    ).toBeInTheDocument();
    expect((document.querySelector('#composer-compact') as HTMLTextAreaElement).value).toBe(
      '会话 A 草稿',
    );
  });

  it('exports the session as Markdown and JSON downloads from the header menu', async () => {
    const created: Blob[] = [];
    const createObjectURL = vi.fn((blob: Blob) => {
      created.push(blob);
      return 'blob:session-export';
    });
    const revokeObjectURL = vi.fn();
    const originalCreate = URL.createObjectURL;
    const originalRevoke = URL.revokeObjectURL;
    Object.assign(URL, { createObjectURL, revokeObjectURL });
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});

    try {
      renderSession();
      const trigger = screen.getByRole('button', { name: '导出会话' });
      // Radix opens the menu on pointerdown (button 0) or keyboard Enter.
      fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false, pointerType: 'mouse' });
      const markdownItem = await screen.findByRole('menuitem', { name: /导出为 Markdown/ });
      expect(markdownItem).toBeInTheDocument();
      fireEvent.click(markdownItem);

      await waitFor(() => expect(click).toHaveBeenCalledTimes(1));
      const mdAnchor = click.mock.instances[0] as HTMLAnchorElement;
      expect(mdAnchor.download).toBe('多智能体协作初版方案.md');
      expect(await created[0].text()).toContain('# 多智能体协作初版方案');
      expect(await created[0].text()).toContain('docs/调研报告.md');

      fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false, pointerType: 'mouse' });
      const jsonItem = await screen.findByRole('menuitem', { name: /导出为 JSON/ });
      fireEvent.click(jsonItem);

      await waitFor(() => expect(click).toHaveBeenCalledTimes(2));
      const jsonAnchor = click.mock.instances[1] as HTMLAnchorElement;
      expect(jsonAnchor.download).toBe('多智能体协作初版方案.json');
      const parsed = JSON.parse(await created[1].text());
      expect(parsed.session.id).toBe('ses_demo');
      expect(parsed.files).toHaveLength(4);
      expect(parsed.tasks).toHaveLength(5);
    } finally {
      click.mockRestore();
      URL.createObjectURL = originalCreate;
      URL.revokeObjectURL = originalRevoke;
    }
  });

  it('shows the code panel when a tool call detail is opened from the timeline', async () => {
    renderSession();
    const toolBtn = screen.getAllByRole('button', { name: /查看 检索资料 需求关键词 详情/ })[0];
    // 点击卡片头部只展开详情，不直接抢占打开代码面板。
    fireEvent.click(toolBtn);
    expect(toolBtn).toHaveAttribute('aria-expanded', 'true');
    expect(screen.queryByTestId('code-panel')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /在代码面板查看/ }));
    const codePanel = await screen.findByTestId('code-panel');
    expect(codePanel).toHaveTextContent('工具调用详情 · search_notes');
    expect(codePanel).toHaveTextContent('"scope": "docs/**"');
  });

  it('shows a fallback notice and keeps the demo running when the remote backend is unreachable', async () => {
    vi.stubEnv('VITE_AGUI_ENDPOINT', 'http://127.0.0.1:8080/api/ag-ui');
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new TypeError('Failed to fetch'));
    try {
      renderSession();
      const composer = document.querySelector('#composer-compact') as HTMLTextAreaElement;
      fireEvent.change(composer, { target: { value: '帮我做一个数据看板' } });
      fireEvent.click(screen.getByRole('button', { name: '发送需求' }));

      const notice = await screen.findByTestId('backend-fallback-notice');
      expect(notice).toHaveTextContent('后端不可用，已回退本地演示');
      expect(notice).toHaveTextContent('Failed to fetch');
      expect(fetchSpy).toHaveBeenCalled();

      // The mock run took over instead of stalling: the session switches to running.
      await waitFor(() => expect(screen.getAllByText('协作中').length).toBeGreaterThan(0), {
        timeout: 4000,
      });

      // The notice can be dismissed.
      fireEvent.click(screen.getByRole('button', { name: '关闭回退提示' }));
      expect(screen.queryByTestId('backend-fallback-notice')).not.toBeInTheDocument();
    } finally {
      fetchSpy.mockRestore();
      vi.unstubAllEnvs();
    }
  });

  it('does not show the running badge on another session after starting a run', async () => {
    const state = createSeedState();
    const otherSession = {
      ...state.sessions[0],
      id: 'ses_done_other',
      title: '另一个已完成会话',
      status: 'done' as const,
      updated_at: '2026-01-01T00:00:00.000Z',
    };
    saveState({ ...state, sessions: [...state.sessions, otherSession] });

    function SessionSwitcher() {
      const navigate = useNavigate();
      return (
        <button type="button" onClick={() => navigate('/sessions/ses_done_other')}>
          切换会话
        </button>
      );
    }

    render(
      <MemoryRouter initialEntries={['/sessions/ses_demo']}>
        <WorkspaceProvider>
          <ComingSoonProvider>
            <SessionSwitcher />
            <Routes>
              <Route path="/sessions/:sessionId" element={<SessionPage />} />
            </Routes>
          </ComingSoonProvider>
        </WorkspaceProvider>
      </MemoryRouter>,
    );

    const composer = document.querySelector('#composer-compact') as HTMLTextAreaElement;
    fireEvent.change(composer, { target: { value: '帮我做一个数据看板' } });
    fireEvent.click(screen.getByRole('button', { name: '发送需求' }));
    await waitFor(() => expect(screen.getAllByText('协作中').length).toBeGreaterThan(0));

    fireEvent.click(screen.getByRole('button', { name: '切换会话' }));
    expect(await screen.findByRole('heading', { name: '另一个已完成会话' })).toBeInTheDocument();
    expect(screen.queryByText('协作中')).not.toBeInTheDocument();
    expect(screen.getAllByText('已完成').length).toBeGreaterThan(0);
  });

  it('recovers run busy state after switching sessions while a run is in flight', async () => {
    const state = createSeedState();
    const otherSession = {
      ...state.sessions[0],
      id: 'ses_other',
      title: '另一个已完成会话',
      status: 'done' as const,
      updated_at: '2026-01-01T00:00:00.000Z',
    };
    const otherFiles = state.files.map((f) => ({ ...f, session_id: 'ses_other' }));
    saveState({
      ...state,
      sessions: [...state.sessions, otherSession],
      files: [...state.files, ...otherFiles],
    });

    function SessionSwitcher() {
      const navigate = useNavigate();
      return (
        <button type="button" onClick={() => navigate('/sessions/ses_other')}>
          切换会话
        </button>
      );
    }

    render(
      <MemoryRouter initialEntries={['/sessions/ses_demo']}>
        <WorkspaceProvider>
          <ComingSoonProvider>
            <SessionSwitcher />
            <Routes>
              <Route path="/sessions/:sessionId" element={<SessionPage />} />
            </Routes>
          </ComingSoonProvider>
        </WorkspaceProvider>
      </MemoryRouter>,
    );

    fireEvent.click(screen.getByRole('tab', { name: /文件/ }));
    fireEvent.click(screen.getByRole('button', { name: '在代码面板打开 调研报告.md' }));
    const codePanel = await screen.findByTestId('code-panel');
    fireEvent.click(within(codePanel).getByRole('button', { name: '运行当前文件' }));
    expect(screen.getByTestId('run-status')).toHaveTextContent('运行中…');

    fireEvent.click(screen.getByRole('button', { name: '切换会话' }));
    expect(await screen.findByRole('heading', { name: '另一个已完成会话' })).toBeInTheDocument();
    // 旧运行流被取消后不能把新会话的运行态卡在 busy。
    expect(screen.queryByTestId('run-status')).not.toBeInTheDocument();
    expect(screen.getByLabelText('终端命令输入')).toBeEnabled();
  });
});

describe('SessionPage export with pending remote file content', () => {
  const ts = '2026-01-01T00:00:00.000Z';
  const ENDPOINT = 'http://127.0.0.1:8080/api/ag-ui';
  const project: Project = {
    id: 'prj_remote_export',
    name: '远端导出项目',
    description: '',
    instructions: '',
    created_at: ts,
    updated_at: ts,
  };
  const session: Session = {
    id: 'ses_remote_export',
    project_id: project.id,
    title: '远端导出会话',
    status: 'done',
    created_at: ts,
    updated_at: ts,
  };
  const metaFile: FileArtifact = {
    id: 'fil_remote_export',
    session_id: session.id,
    name: '导出报告.md',
    path: 'docs/导出报告.md',
    language: 'markdown',
    size_bytes: 24,
    summary: '远端文件',
    content: '',
    status: 'done',
    created_at: ts,
  };
  const fullContent = '# 导出正文\n完整远端正文内容';
  const fullFile: FileArtifact = { ...metaFile, content: fullContent };

  function json(body: unknown, status = 200): Response {
    return new Response(JSON.stringify(body), {
      status,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  function setupBackend(options: { fileGetStatus?: number } = {}) {
    const calls: Array<{ method: string; path: string }> = [];
    const spy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = new URL(String(input));
      const method = (init?.method ?? 'GET').toUpperCase();
      const path = url.pathname;
      calls.push({ method, path });
      if (path === '/api/health') return json({ status: 'ok' });
      if (path === '/api/projects') return json([project]);
      if (path === '/api/sessions') return json([session]);
      if (path === `/api/sessions/${session.id}/messages`) {
        return json([
          {
            id: 'msg_export_1',
            session_id: session.id,
            seq: 1,
            role: 'user',
            content: '远端导出历史消息',
            status: 'done',
            created_at: ts,
          },
        ]);
      }
      if (path === `/api/sessions/${session.id}/tasks`) return json([]);
      if (path === `/api/sessions/${session.id}/files`) {
        return json(url.searchParams.get('meta') === '1' ? [metaFile] : [fullFile]);
      }
      if (path === `/api/files/${metaFile.id}` && method === 'GET') {
        if (options.fileGetStatus) {
          return json(
            { error: { code: 'internal_error', message: '文件正文加载失败' } },
            options.fileGetStatus,
          );
        }
        return json(fullFile);
      }
      if (path === `/api/sessions/${session.id}/steps`) return json([]);
      if (path === `/api/sessions/${session.id}/runs`) return json([]);
      return json({ error: { code: 'not_found', message: `unhandled ${method} ${path}` } }, 404);
    });
    return { calls, spy };
  }

  async function exportMarkdown() {
    const created: Blob[] = [];
    const createObjectURL = vi.fn((blob: Blob) => {
      created.push(blob);
      return 'blob:session-export';
    });
    const originalCreate = URL.createObjectURL;
    const originalRevoke = URL.revokeObjectURL;
    Object.assign(URL, { createObjectURL, revokeObjectURL: vi.fn() });
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    try {
      const trigger = screen.getByRole('button', { name: '导出会话' });
      fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false, pointerType: 'mouse' });
      const markdownItem = await screen.findByRole('menuitem', { name: /导出为 Markdown/ });
      fireEvent.click(markdownItem);
      await waitFor(() => expect(click).toHaveBeenCalledTimes(1));
      return await created[0].text();
    } finally {
      click.mockRestore();
      URL.createObjectURL = originalCreate;
      URL.revokeObjectURL = originalRevoke;
    }
  }

  it('loads pending files before generating the export content', async () => {
    resetRemoteState();
    vi.stubEnv('VITE_AGUI_ENDPOINT', ENDPOINT);
    try {
      const backend = setupBackend();
      render(
        <MemoryRouter initialEntries={[`/sessions/${session.id}`]}>
          <WorkspaceProvider>
            <ComingSoonProvider>
              <Routes>
                <Route path="/sessions/:sessionId" element={<SessionPage />} />
              </Routes>
            </ComingSoonProvider>
          </WorkspaceProvider>
        </MemoryRouter>,
      );

      expect(await screen.findByRole('heading', { name: '远端导出会话' })).toBeInTheDocument();
      expect(await screen.findByText('远端导出历史消息')).toBeInTheDocument();

      const markdown = await exportMarkdown();
      expect(markdown).toContain(fullContent);
      expect(backend.calls.filter((c) => c.path === `/api/files/${metaFile.id}`)).toHaveLength(1);
    } finally {
      vi.unstubAllEnvs();
      vi.restoreAllMocks();
      resetRemoteState();
    }
  });

  it('still exports when loading a pending file fails', async () => {
    resetRemoteState();
    vi.stubEnv('VITE_AGUI_ENDPOINT', ENDPOINT);
    try {
      setupBackend({ fileGetStatus: 500 });
      render(
        <MemoryRouter initialEntries={[`/sessions/${session.id}`]}>
          <WorkspaceProvider>
            <ComingSoonProvider>
              <Routes>
                <Route path="/sessions/:sessionId" element={<SessionPage />} />
              </Routes>
            </ComingSoonProvider>
          </WorkspaceProvider>
        </MemoryRouter>,
      );

      expect(await screen.findByRole('heading', { name: '远端导出会话' })).toBeInTheDocument();
      expect(await screen.findByText('远端导出历史消息')).toBeInTheDocument();

      const markdown = await exportMarkdown();
      expect(markdown).toContain('docs/导出报告.md');
      expect(markdown).toContain('导出报告.md');
    } finally {
      vi.unstubAllEnvs();
      vi.restoreAllMocks();
      resetRemoteState();
    }
  });
});

describe('useSandboxActions run state guards', () => {
  const ts = '2026-01-01T00:00:00.000Z';
  const artifact: FileArtifact = {
    id: 'fil_1',
    session_id: 'ses_a',
    name: '调研报告.md',
    path: 'docs/调研报告.md',
    language: 'markdown',
    size_bytes: 10,
    summary: '',
    content: '# 报告\nline a\nline b',
    status: 'done',
    created_at: ts,
  };
  const tab = {
    id: artifact.id,
    name: artifact.name,
    path: artifact.path,
    language: artifact.language,
    content: artifact.content,
    kind: 'file' as const,
  };

  function setup() {
    const events: EngineEvent[] = [];
    const base = {
      files: [artifact],
      runsSource: [],
      terminalSource: [],
      applyEngineEvent: (event: EngineEvent) => events.push(event),
      handleBackendFallback: vi.fn(),
      setMobilePanel: vi.fn(),
      setDockTab: vi.fn(),
    };
    const utils = renderHook(
      ({ sessionId }: { sessionId: string }) => useSandboxActions({ ...base, sessionId }),
      { initialProps: { sessionId: 'ses_a' } },
    );
    return { events, ...utils };
  }

  it('resets run/terminal busy state and cancels in-flight streams on session switch', async () => {
    const { events, result, rerender } = setup();

    act(() => {
      result.current.handleRunTab(tab);
      result.current.handleTerminalSubmit('ls');
    });
    expect(result.current.runBusy).toBe(true);
    expect(result.current.terminalBusy).toBe(true);

    act(() => rerender({ sessionId: 'ses_b' }));
    expect(result.current.runBusy).toBe(false);
    expect(result.current.terminalBusy).toBe(false);

    // 旧流收到取消标记后以取消态收尾，且不会再改动新会话的 busy 状态。
    await waitFor(
      () => {
        expect(events).toContainEqual(
          expect.objectContaining({ type: 'run_finished', run: expect.objectContaining({ exit_code: 130 }) }),
        );
        expect(events).toContainEqual(
          expect.objectContaining({ type: 'terminal_done', exit_code: 130 }),
        );
      },
      { timeout: 3000 },
    );
    expect(result.current.runBusy).toBe(false);
    expect(result.current.terminalBusy).toBe(false);
  });

  it('rejects repeated run and terminal submissions while a stream is active', async () => {
    const { events, result } = setup();

    act(() => {
      result.current.handleRunTab(tab);
      result.current.handleRunTab(tab);
    });
    expect(result.current.runBusy).toBe(true);
    expect(
      events.filter((e) => e.type === 'terminal_output' && e.stream === 'input'),
    ).toHaveLength(1);
    expect(events.filter((e) => e.type === 'run_started')).toHaveLength(1);
    await waitFor(() => expect(result.current.runBusy).toBe(false), { timeout: 3000 });
    expect(events.filter((e) => e.type === 'run_finished')).toHaveLength(1);

    const terminalInputsBefore = events.filter(
      (e) => e.type === 'terminal_output' && e.stream === 'input',
    ).length;
    act(() => {
      result.current.handleTerminalSubmit('ls');
      result.current.handleTerminalSubmit('ls');
    });
    expect(result.current.terminalBusy).toBe(true);
    expect(
      events.filter((e) => e.type === 'terminal_output' && e.stream === 'input').length -
        terminalInputsBefore,
    ).toBe(1);
    await waitFor(() => expect(result.current.terminalBusy).toBe(false), { timeout: 3000 });
    expect(events.filter((e) => e.type === 'terminal_done')).toHaveLength(1);
  });
});
