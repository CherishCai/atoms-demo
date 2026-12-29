import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useParams } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppShell } from '@/components/layout/AppShell';
import { ComingSoonProvider } from '@/components/common/ComingSoon';
import { WorkspaceProvider, useWorkspaceState } from '@/lib/workspace';
import { resetRemoteState } from '@/lib/remoteData';
import type { Project, Session } from '@/lib/types';

const ENDPOINT = 'http://127.0.0.1:8080/api/ag-ui';
const ts = '2026-01-01T00:00:00.000Z';

const project: Project = {
  id: 'prj_search',
  name: '搜索项目',
  description: '',
  instructions: '',
  created_at: ts,
  updated_at: ts,
};
const session: Session = {
  id: 'ses_search',
  project_id: project.id,
  title: '搜索目标会话',
  status: 'done',
  created_at: ts,
  updated_at: ts,
};

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function mockBackend() {
  const searchCalls: string[] = [];
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    const url = new URL(String(input));
    const path = url.pathname;
    if (path === '/api/health') return json({ status: 'ok' });
    if (path === '/api/projects') return json([project]);
    if (path === '/api/sessions') return json([session]);
    if (path === '/api/search') {
      const q = url.searchParams.get('q') ?? '';
      searchCalls.push(url.search);
      if (q === 'boom') {
        return json({ error: { code: 'internal_error', message: '搜索服务错误' } }, 500);
      }
      if (q === 'missing') {
        return json({ query: q, messages: [], files: [] });
      }
      return json({
        query: q,
        messages: [
          {
            session_id: session.id,
            session_title: session.title,
            message_id: 'msg_search_1',
            role: 'user',
            snippet: `命中片段：${q} 相关内容`,
            created_at: ts,
          },
        ],
        files: [
          {
            session_id: session.id,
            session_title: session.title,
            file_id: 'fil_search_1',
            path: 'docs/搜索文档.md',
            snippet: `文件片段：${q}`,
          },
        ],
      });
    }
    return json({ error: { code: 'not_found', message: `unhandled ${path}` } }, 404);
  });
  return { searchCalls };
}

function SessionProbe() {
  const { sessionId } = useParams();
  const state = useWorkspaceState();
  return (
    <div data-testid="session-route">
      当前会话 {sessionId} / 活跃 {state.active_session_id}
    </div>
  );
}

function renderApp() {
  return render(
    <MemoryRouter initialEntries={['/']}>
      <WorkspaceProvider>
        <ComingSoonProvider>
          <AppShell>
            <Routes>
              <Route path="/" element={<div data-testid="home-route">首页</div>} />
              <Route path="/sessions/:sessionId" element={<SessionProbe />} />
            </Routes>
          </AppShell>
        </ComingSoonProvider>
      </WorkspaceProvider>
    </MemoryRouter>,
  );
}

describe('Sidebar global search', () => {
  beforeEach(() => {
    resetRemoteState();
    vi.stubEnv('VITE_AGUI_ENDPOINT', ENDPOINT);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    resetRemoteState();
  });

  it('hides the global search entry in local mock mode', () => {
    vi.stubEnv('VITE_AGUI_ENDPOINT', '');
    vi.stubEnv('VITE_REMOTE_DATA', '0');
    renderApp();
    expect(screen.queryByRole('button', { name: '全局搜索' })).not.toBeInTheDocument();
  });

  it('searches messages and files and navigates to the clicked session', async () => {
    const backend = mockBackend();
    renderApp();

    fireEvent.click(screen.getByRole('button', { name: '全局搜索' }));
    const dialog = await screen.findByTestId('global-search-dialog');
    expect(dialog).toHaveAttribute('role', 'dialog');
    expect(screen.getByText(/输入关键词/)).toBeInTheDocument();

    const input = screen.getByLabelText('全局搜索关键词');
    fireEvent.change(input, { target: { value: '部署' } });
    fireEvent.click(screen.getByRole('button', { name: '搜索' }));

    const messageResults = await screen.findByTestId('search-message-results');
    expect(messageResults).toHaveTextContent('搜索目标会话');
    expect(messageResults).toHaveTextContent('用户');
    expect(messageResults).toHaveTextContent('命中片段：部署 相关内容');
    const fileResults = screen.getByTestId('search-file-results');
    expect(fileResults).toHaveTextContent('docs/搜索文档.md');
    expect(fileResults).toHaveTextContent('文件片段：部署');
    expect(backend.searchCalls.some((search) => search.includes('q=') && search.includes('limit=10'))).toBe(true);

    fireEvent.click(
      screen.getByRole('button', { name: '打开会话 搜索目标会话 的消息结果' }),
    );
    await waitFor(() =>
      expect(screen.getByTestId('session-route')).toHaveTextContent('当前会话 ses_search'),
    );
    expect(screen.getByTestId('session-route')).toHaveTextContent('活跃 ses_search');
    expect(screen.queryByTestId('global-search-dialog')).not.toBeInTheDocument();
  });

  it('shows an empty state and keeps the dialog open when no hits are found', async () => {
    mockBackend();
    renderApp();
    fireEvent.click(screen.getByRole('button', { name: '全局搜索' }));
    fireEvent.change(screen.getByLabelText('全局搜索关键词'), {
      target: { value: 'missing' },
    });
    fireEvent.click(screen.getByRole('button', { name: '搜索' }));
    expect(await screen.findByText(/没有找到匹配「missing」/)).toBeInTheDocument();
    expect(screen.getByTestId('global-search-dialog')).toBeInTheDocument();
  });

  it('shows an error state when search fails and closes with Escape', async () => {
    mockBackend();
    renderApp();
    fireEvent.click(screen.getByRole('button', { name: '全局搜索' }));
    fireEvent.change(screen.getByLabelText('全局搜索关键词'), {
      target: { value: 'boom' },
    });
    fireEvent.click(screen.getByRole('button', { name: '搜索' }));
    expect(await screen.findByTestId('search-error')).toHaveTextContent('搜索服务错误');

    fireEvent.keyDown(window, { key: 'Escape' });
    await waitFor(() =>
      expect(screen.queryByTestId('global-search-dialog')).not.toBeInTheDocument(),
    );
  });
});
