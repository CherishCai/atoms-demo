import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import SessionPage from '@/pages/SessionPage';
import { WorkspaceProvider } from '@/lib/workspace';
import { ComingSoonProvider } from '@/components/common/ComingSoon';
import { resetRemoteState } from '@/lib/remoteData';
import type { Project, Session, WorkspaceCheckpoint } from '@/lib/types';

const ENDPOINT = 'http://127.0.0.1:8080/api/ag-ui';
const ts = '2026-01-01T00:00:00.000Z';

const project: Project = {
  id: 'prj_remote',
  name: '远端项目',
  description: '',
  instructions: '',
  created_at: ts,
  updated_at: ts,
};
const baseSession: Session = {
  id: 'ses_remote',
  project_id: 'prj_remote',
  title: '远端会话标题',
  status: 'done',
  created_at: ts,
  updated_at: ts,
};
const checkpoint: WorkspaceCheckpoint = {
  id: 'ckpt_auto_1',
  session_id: 'ses_remote',
  kind: 'auto',
  reason: '协作开始前自动快照',
  file_count: 1,
  total_bytes: 10,
  created_at: ts,
};

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function mockBackend(options: { forkStatus?: number } = {}) {
  const sessions: Session[] = [baseSession];
  const calls: Array<{ method: string; path: string; body?: unknown }> = [];
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = new URL(String(input));
    const method = (init?.method ?? 'GET').toUpperCase();
    const path = url.pathname;
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method, path, body });
    if (path === '/api/health') return json({ status: 'ok' });
    if (path === '/api/projects') return json([project]);
    if (path === '/api/sessions' && method === 'GET') return json(sessions);
    if (path === '/api/sessions/ses_remote/fork' && method === 'POST') {
      if (options.forkStatus && options.forkStatus >= 400) {
        return json(
          { error: { code: 'conflict', message: '分叉被拒绝' } },
          options.forkStatus,
        );
      }
      const created: Session = {
        id: 'ses_forked',
        project_id: baseSession.project_id,
        title: `${baseSession.title} (副本)`,
        status: 'idle',
        created_at: ts,
        updated_at: ts,
      };
      sessions.unshift(created);
      return json(created, 201);
    }
    if (path.startsWith('/api/sessions/') && /\/messages$/.test(path)) return json([]);
    if (path.startsWith('/api/sessions/') && /\/tasks$/.test(path)) return json([]);
    if (path.startsWith('/api/sessions/') && /\/files$/.test(path)) return json([]);
    if (path.startsWith('/api/sessions/') && /\/steps$/.test(path)) return json([]);
    if (path.startsWith('/api/sessions/') && /\/runs$/.test(path)) return json([]);
    if (path.startsWith('/api/sessions/') && /\/approvals$/.test(path)) return json([]);
    if (path.startsWith('/api/sessions/') && /\/write-policy$/.test(path)) {
      return json({ session_id: path.split('/')[3], policy: 'auto' });
    }
    if (path.startsWith('/api/sessions/') && /\/exec-policy$/.test(path)) {
      return json({ session_id: path.split('/')[3], policy: 'auto' });
    }
    if (path === '/api/sessions/ses_remote/checkpoints') return json([checkpoint]);
    if (path.startsWith('/api/usage') || /\/usage$/.test(path)) {
      return json({ error: { code: 'not_found', message: 'no usage' } }, 404);
    }
    return json({ error: { code: 'not_found', message: `unhandled ${method} ${path}` } }, 404);
  });
  return { calls, sessions };
}

function renderSession(path = '/sessions/ses_remote') {
  render(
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

describe('session fork UI', () => {
  beforeEach(() => {
    resetRemoteState();
    vi.stubEnv('VITE_AGUI_ENDPOINT', ENDPOINT);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    resetRemoteState();
  });

  it('forks the current session from the header and navigates to the new session', async () => {
    const backend = mockBackend();
    renderSession();
    expect(await screen.findByRole('heading', { name: '远端会话标题' })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '分叉会话' }));
    expect(
      await screen.findByRole('heading', { name: '远端会话标题 (副本)' }),
    ).toBeInTheDocument();
    expect(
      backend.calls.some(
        (c) => c.method === 'POST' && c.path === '/api/sessions/ses_remote/fork',
      ),
    ).toBe(true);
  });

  it('keeps the current session and reports failure when the fork is rejected', async () => {
    const backend = mockBackend({ forkStatus: 429 });
    renderSession();
    expect(await screen.findByRole('heading', { name: '远端会话标题' })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '分叉会话' }));
    await waitFor(() =>
      expect(
        backend.calls.some(
          (c) => c.method === 'POST' && c.path === '/api/sessions/ses_remote/fork',
        ),
      ).toBe(true),
    );
    // 业务拒绝不回退到本地副本，仍停留在原会话。
    expect(screen.getByRole('heading', { name: '远端会话标题' })).toBeInTheDocument();
    expect(
      screen.queryByRole('heading', { name: '远端会话标题 (副本)' }),
    ).not.toBeInTheDocument();
  });

  it('forks from a specific checkpoint inside the checkpoint drawer', async () => {
    const backend = mockBackend();
    renderSession();
    expect(await screen.findByRole('heading', { name: '远端会话标题' })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '工作区快照' }));
    const drawer = await screen.findByTestId('checkpoint-drawer');
    expect(drawer).toHaveTextContent('协作开始前自动快照');
    fireEvent.click(
      await screen.findByRole('button', { name: '从快照分叉 协作开始前自动快照' }),
    );

    expect(
      await screen.findByRole('heading', { name: '远端会话标题 (副本)' }),
    ).toBeInTheDocument();
    const forkCall = backend.calls.find(
      (c) => c.method === 'POST' && c.path === '/api/sessions/ses_remote/fork',
    );
    expect(forkCall?.body).toEqual({ from_checkpoint_id: 'ckpt_auto_1' });
    await waitFor(() =>
      expect(screen.queryByTestId('checkpoint-drawer')).not.toBeInTheDocument(),
    );
  });
});
