import { jsonResponse as json } from '../helpers/http';
import { renderWithProviders } from '../helpers/render';
import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import { Route, Routes, useParams } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppShell } from '@/components/layout/AppShell';
import { useWorkspaceState } from '@/lib/workspace';
import { setupRemoteTestEnv, teardownRemoteTestEnv } from '../helpers/remote';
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
  return renderWithProviders(
    <AppShell>
      <Routes>
        <Route path="/" element={<div data-testid="home-route">首页</div>} />
        <Route path="/sessions/:sessionId" element={<SessionProbe />} />
      </Routes>
    </AppShell>,
    { initialEntries: ['/'] },
  );
}

describe('Sidebar global search', () => {
  beforeEach(() => {
    setupRemoteTestEnv(ENDPOINT);
  });

  afterEach(() => {
    teardownRemoteTestEnv();
  });

  it('searches local workspace data in local mock mode and navigates to the clicked session', async () => {
    vi.stubEnv('VITE_AGUI_ENDPOINT', '');
    vi.stubEnv('VITE_REMOTE_DATA', '0');
    renderApp();

    fireEvent.click(screen.getByRole('button', { name: '全局搜索' }));
    expect(await screen.findByTestId('global-search-dialog')).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('全局搜索关键词'), {
      target: { value: '智能体' },
    });
    fireEvent.click(screen.getByRole('button', { name: '搜索' }));

    const messageResults = await screen.findByTestId('search-message-results');
    expect(messageResults).toHaveTextContent('多智能体协作初版方案');
    expect(messageResults).toHaveTextContent('用户');
    expect(messageResults).toHaveTextContent('智能体');
    expect(screen.getByTestId('search-file-results')).toHaveTextContent('docs/');

    fireEvent.click(
      screen.getByRole('button', { name: '打开会话 多智能体协作初版方案 的消息结果' }),
    );
    await waitFor(() =>
      expect(screen.getByTestId('session-route')).toHaveTextContent('当前会话 ses_demo'),
    );
    expect(screen.getByTestId('session-route')).toHaveTextContent('活跃 ses_demo');
    expect(screen.queryByTestId('global-search-dialog')).not.toBeInTheDocument();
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

  it('keeps the latest search result when an older request resolves late and clears results on query change', async () => {
    let resolveSlow!: (response: Response) => void;
    const queries: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/health') return json({ status: 'ok' });
      if (url.pathname === '/api/projects') return json([]);
      if (url.pathname === '/api/sessions') return json([]);
      if (url.pathname === '/api/search') {
        const q = url.searchParams.get('q') ?? '';
        queries.push(q);
        if (q === 'slow') {
          return new Promise<Response>((resolve) => {
            resolveSlow = resolve;
          });
        }
        return json({
          query: q,
          messages: [
            {
              session_id: session.id,
              session_title: session.title,
              message_id: `msg_${q}`,
              role: 'user',
              snippet: `快结果 ${q}`,
              created_at: ts,
            },
          ],
          files: [],
        });
      }
      return json({}, 404);
    });
    renderApp();
    fireEvent.click(screen.getByRole('button', { name: '全局搜索' }));
    const input = screen.getByLabelText('全局搜索关键词');
    fireEvent.change(input, { target: { value: 'slow' } });
    fireEvent.click(screen.getByRole('button', { name: '搜索' }));
    await waitFor(() => expect(queries).toEqual(['slow']));
    expect(screen.getByText('正在搜索…')).toBeInTheDocument();

    // 加载期间改关键词提交新请求：旧请求结果返回时按 generation 丢弃。
    fireEvent.change(input, { target: { value: 'fast' } });
    expect(screen.queryByText('正在搜索…')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '搜索' }));
    expect(await screen.findByTestId('search-message-results')).toHaveTextContent('快结果 fast');

    await act(async () => {
      resolveSlow(
        json({
          query: 'slow',
          messages: [
            {
              session_id: session.id,
              session_title: session.title,
              message_id: 'msg_slow',
              role: 'user',
              snippet: '旧结果 slow',
              created_at: ts,
            },
          ],
          files: [],
        }),
      );
      await Promise.resolve();
    });
    const results = screen.getByTestId('search-message-results');
    expect(results).toHaveTextContent('快结果 fast');
    expect(results).not.toHaveTextContent('旧结果 slow');

    // query 变化立即清空旧结果 / 错误。
    fireEvent.change(input, { target: { value: 'next' } });
    expect(screen.queryByTestId('search-message-results')).not.toBeInTheDocument();
    expect(screen.getByText(/输入关键词/)).toBeInTheDocument();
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
