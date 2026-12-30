import { jsonResponse as json } from '../helpers/http';
import { renderWithProviders } from '../helpers/render';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import ProjectsPage from '@/pages/ProjectsPage';
import SessionPage from '@/pages/SessionPage';
import { setupRemoteTestEnv, teardownRemoteTestEnv } from '../helpers/remote';
import { STORAGE_KEY } from '@/lib/store';
import type { Message, Project, Session, Task } from '@/lib/types';

const ENDPOINT = 'http://127.0.0.1:8080/api/ag-ui';
const ts = '2026-01-01T00:00:00.000Z';
const CONTINUE_PROMPT = '请补充说明下一步可以如何扩展，并给出具体建议。';

const project: Project = {
  id: 'prj_remote',
  name: '远端项目',
  description: '来自后端',
  instructions: '',
  created_at: ts,
  updated_at: ts,
};

const session: Session = {
  id: 'ses_remote',
  project_id: 'prj_remote',
  title: '已有远端会话',
  status: 'done',
  created_at: ts,
  updated_at: ts,
};

const historyUser: Message = {
  id: 'msg_history_user',
  session_id: 'ses_remote',
  seq: 1,
  role: 'user',
  content: '历史问题',
  status: 'done',
  created_at: ts,
};

const historyAgent: Message = {
  id: 'msg_history_agent',
  session_id: 'ses_remote',
  seq: 2,
  role: 'agent',
  agent_id: 'lead',
  content: '历史回答',
  status: 'done',
  created_at: ts,
};

const historyTask: Task = {
  id: 'tsk_history_1',
  session_id: 'ses_remote',
  seq: 1,
  title: '历史任务',
  description: '',
  assignee_agent_id: 'coder',
  status: 'done',
  created_at: ts,
  updated_at: ts,
};

function mockBackend() {
  const messages: Message[] = [historyUser, historyAgent];
  const streamBodies: Array<Record<string, unknown>> = [];
  const calls: Array<{ method: string; path: string }> = [];
  const sse = [
    'data: {"type":"RUN_STARTED","threadId":"ses_remote","runId":"run_1"}\n\n',
    'data: {"type":"CUSTOM","name":"session_done","value":{"sessionId":"ses_remote"}}\n\n',
    'data: {"type":"RUN_FINISHED","threadId":"ses_remote","runId":"run_1"}\n\n',
  ].join('');
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = new URL(String(input));
    const method = (init?.method ?? 'GET').toUpperCase();
    const path = url.pathname;
    calls.push({ method, path });
    if (path === '/api/health') return json({ status: 'ok' });
    if (path === '/api/projects') return json([project]);
    if (path === '/api/sessions' && method === 'GET') return json([session]);
    if (path === '/api/sessions/ses_remote/messages') return json(messages);
    if (path === '/api/sessions/ses_remote/tasks') return json([historyTask]);
    if (path === '/api/sessions/ses_remote/files') return json([]);
    if (path === '/api/sessions/ses_remote/steps') return json([]);
    if (path === '/api/sessions/ses_remote/runs') return json([]);
    if (path === '/api/sessions/ses_remote/approvals') return json([]);
    if (path === '/api/sessions/ses_remote/write-policy') {
      return json({ session_id: session.id, policy: 'auto' });
    }
    if (path === '/api/sessions/ses_remote/exec-policy') {
      return json({ session_id: session.id, policy: 'auto' });
    }
    if (path === '/api/sessions/ses_remote/usage') {
      return json({ error: { code: 'not_found', message: 'no usage' } }, 404);
    }
    if (path === '/api/ag-ui/sessions/ses_remote/stream' && method === 'POST') {
      const body = JSON.parse(String(init?.body)) as {
        messages?: Array<{ content?: string }>;
      };
      streamBodies.push(body);
      const prompt = body.messages?.[0]?.content ?? '';
      messages.push({
        id: 'msg_continued_user',
        session_id: session.id,
        seq: Math.max(...messages.map((m) => m.seq)) + 1,
        role: 'user',
        content: prompt,
        status: 'done',
        created_at: ts,
      });
      return new Response(sse, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      });
    }
    return json({ error: { code: 'not_found', message: `unhandled ${method} ${path}` } }, 404);
  });
  return { messages, streamBodies, calls };
}

describe('continuing an existing remote session', () => {
  beforeEach(() => {
    setupRemoteTestEnv(ENDPOINT);
  });

  afterEach(() => {
    teardownRemoteTestEnv();
  });

  it('hydrates history before appending the follow-up with correct seq, title and refresh recovery', async () => {
    const backend = mockBackend();
    const view = renderWithProviders(
      <Routes>
        <Route path="/projects" element={<ProjectsPage />} />
        <Route path="/sessions/:sessionId" element={<SessionPage />} />
      </Routes>,
      { initialEntries: ['/projects'] },
    );
    const main = within(screen.getByRole('main'));
    const projectLabel = await main.findByText('远端项目');
    fireEvent.click(projectLabel.closest('button')!);
    fireEvent.click(await main.findByRole('button', { name: '继续追问' }));

    expect(await screen.findByText('历史问题')).toBeInTheDocument();
    expect(screen.getByText('历史回答')).toBeInTheDocument();
    expect(
      await screen.findByText(CONTINUE_PROMPT),
    ).toBeInTheDocument();
    // 已有远端会话的标题不能被首条用户消息的临时标题覆盖。
    expect(screen.getByRole('heading', { name: '已有远端会话' })).toBeInTheDocument();
    expect(
      screen.queryByRole('heading', { name: /请补充说明下一步/ }),
    ).not.toBeInTheDocument();

    await waitFor(() => expect(backend.streamBodies).toHaveLength(1));
    expect(backend.streamBodies[0].messages).toEqual([
      expect.objectContaining({ role: 'user', content: CONTINUE_PROMPT }),
    ]);
    // 历史任务随会话一起加载。
    fireEvent.click(screen.getByRole('tab', { name: /任务/ }));
    expect(await screen.findByText('历史任务')).toBeInTheDocument();

    // 落库后的新消息 seq 应接在远端历史之后（seq 3）。
    act(() => {
      window.dispatchEvent(new Event('pagehide'));
    });
    const saved = JSON.parse(window.localStorage.getItem(STORAGE_KEY)!) as {
      messages: Message[];
      sessions: Session[];
    };
    const storedPrompt = saved.messages.find(
      (m) => m.session_id === session.id && m.content === CONTINUE_PROMPT,
    );
    expect(storedPrompt?.seq).toBe(3);
    expect(saved.sessions.find((s) => s.id === session.id)?.title).toBe('已有远端会话');

    // 刷新（清空本地快照）后从远端恢复，历史消息与追问消息都应存在。
    view.unmount();
    window.localStorage.clear();
    renderWithProviders(
      <Routes>
        <Route path="/sessions/:sessionId" element={<SessionPage />} />
      </Routes>,
      { initialEntries: ['/sessions/ses_remote'] },
    );
    expect(await screen.findByText('历史问题')).toBeInTheDocument();
    expect(await screen.findByText(CONTINUE_PROMPT)).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: '已有远端会话' })).toBeInTheDocument();
  });
});
