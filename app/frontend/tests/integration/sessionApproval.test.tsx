import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import SessionPage from '@/pages/SessionPage';
import HomePage from '@/pages/HomePage';
import { WorkspaceProvider } from '@/lib/workspace';
import { ComingSoonProvider } from '@/components/common/ComingSoon';
import { resetRemoteState } from '@/lib/remoteData';
import type { Project, Session, WorkspaceCheckpoint, WriteApproval } from '@/lib/types';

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
const approval: WriteApproval = {
  id: 'appr_pending',
  session_id: 'ses_remote',
  message_id: 'msg_1',
  tool_id: 'tool_1',
  tool_name: 'write_file',
  agent_id: 'lead',
  path: 'scripts/new.py',
  change_type: 'create',
  old_content: '',
  new_content: "print('hello')\n",
  diff: "--- a/scripts/new.py\n+++ b/scripts/new.py\n@@ -0,0 +1,1 @@\n+print('hello')\n",
  status: 'pending',
  reason: '',
  requested_at: ts,
  decided_at: null,
  decided_by: '',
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

interface MockState {
  policy: 'auto' | 'ask';
  execPolicy: 'auto' | 'ask';
  approvals: WriteApproval[];
  checkpoints: WorkspaceCheckpoint[];
}

function mockBackend(initial: Partial<MockState> = {}) {
  const state: MockState = {
    policy: initial.policy ?? 'auto',
    execPolicy: initial.execPolicy ?? 'auto',
    approvals: initial.approvals?.map((a) => ({ ...a })) ?? [],
    checkpoints: initial.checkpoints?.map((c) => ({ ...c })) ?? [],
  };
  const calls: Array<{ method: string; path: string; body?: unknown }> = [];
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = new URL(String(input));
    const method = (init?.method ?? 'GET').toUpperCase();
    const path = url.pathname;
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method, path, body });
    if (path === '/api/health') return json({ status: 'ok' });
    if (path === '/api/projects') return json([project]);
    if (path === '/api/sessions' && method === 'POST') {
      const input = body as { id: string; project_id: string; title: string };
      return json(
        {
          id: input.id,
          project_id: input.project_id,
          title: input.title,
          status: 'idle',
          created_at: ts,
          updated_at: ts,
        },
        201,
      );
    }
    if (path === '/api/sessions') return json([baseSession]);
    if (path === '/api/sessions/ses_remote/messages') return json([]);
    if (path === '/api/sessions/ses_remote/tasks') return json([]);
    if (path === '/api/sessions/ses_remote/steps') return json([]);
    if (path === '/api/sessions/ses_remote/runs') return json([]);
    if (path === '/api/sessions/ses_remote/files') return json([]);
    if (path.endsWith('/write-policy') && method === 'GET') {
      return json({ session_id: path.split('/')[3], policy: state.policy });
    }
    if (path.endsWith('/write-policy') && method === 'PUT') {
      state.policy = (body as { policy: 'auto' | 'ask' }).policy;
      return json({ session_id: path.split('/')[3], policy: state.policy });
    }
    if (path.endsWith('/exec-policy') && method === 'GET') {
      return json({ session_id: path.split('/')[3], policy: state.execPolicy });
    }
    if (path.endsWith('/exec-policy') && method === 'PUT') {
      state.execPolicy = (body as { policy: 'auto' | 'ask' }).policy;
      return json({ session_id: path.split('/')[3], policy: state.execPolicy });
    }
    if (path === '/api/sessions/ses_remote/approvals' && method === 'GET') {
      return json(state.approvals);
    }
    if (path.startsWith('/api/approvals/') && method === 'POST') {
      const id = path.split('/').pop()!;
      const current = state.approvals.find((a) => a.id === id);
      if (!current) return json({ error: { code: 'not_found', message: '审批不存在' } }, 404);
      if (current.status !== 'pending') {
        return json({ error: { code: 'conflict', message: '审批已处理' } }, 409);
      }
      const decision = (body as { decision: 'approve' | 'reject'; reason?: string }).decision;
      const decided: WriteApproval = {
        ...current,
        status: decision === 'approve' ? 'approved' : 'rejected',
        reason: decision === 'approve' ? '' : ((body as { reason?: string }).reason ?? ''),
        decided_at: ts,
        decided_by: 'user',
      };
      state.approvals = state.approvals.map((a) => (a.id === id ? decided : a));
      return json(decided);
    }
    if (path === '/api/sessions/ses_remote/checkpoints' && method === 'GET') {
      return json(state.checkpoints);
    }
    return json({ error: { code: 'not_found', message: `unhandled ${method} ${path}` } }, 404);
  });
  return { state, calls };
}

function renderSession() {
  return render(
    <MemoryRouter initialEntries={['/sessions/ses_remote']}>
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

describe('SessionPage write approval policy and checkpoints entry', () => {
  beforeEach(() => {
    resetRemoteState();
    vi.stubEnv('VITE_AGUI_ENDPOINT', ENDPOINT);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    resetRemoteState();
    window.localStorage.removeItem('atoms.writeApprovalPolicy.v1');
  });

  it('loads and switches session write policy via the composer action row and opens checkpoint drawer', async () => {
    const backend = mockBackend({ policy: 'auto', checkpoints: [checkpoint] });
    renderSession();
    expect(await screen.findByRole('heading', { name: '远端会话标题' })).toBeInTheDocument();

    const select = await screen.findByLabelText('写文件审批策略');
    await waitFor(() => expect(select).toHaveValue('auto'));
    // auto 模式没有审批交互。
    expect(screen.queryByTestId('write-approval-dialog')).not.toBeInTheDocument();
    expect(backend.calls.some((c) => c.path === '/api/sessions/ses_remote/approvals')).toBe(true);

    fireEvent.change(select, { target: { value: 'ask' } });
    await waitFor(() => expect(select).toHaveValue('ask'));
    expect(
      backend.calls.some(
        (c) =>
          c.method === 'PUT' &&
          c.path === '/api/sessions/ses_remote/write-policy' &&
          (c.body as { policy?: string })?.policy === 'ask',
      ),
    ).toBe(true);

    // 回到 auto。
    fireEvent.change(select, { target: { value: 'auto' } });
    await waitFor(() => expect(select).toHaveValue('auto'));
    expect(backend.state.policy).toBe('auto');

    // 打开工作区快照抽屉并列出快照。
    fireEvent.click(screen.getByRole('button', { name: '工作区快照' }));
    const drawer = await screen.findByTestId('checkpoint-drawer');
    expect(drawer).toHaveTextContent('协作开始前自动快照');
    expect(backend.calls.some((c) => c.path === '/api/sessions/ses_remote/checkpoints')).toBe(true);
  });

  it('restores a pending approval after page refresh and submits approve', async () => {
    const backend = mockBackend({ policy: 'ask', approvals: [approval] });
    renderSession();
    expect(await screen.findByRole('heading', { name: '远端会话标题' })).toBeInTheDocument();

    const dialog = await screen.findByTestId('write-approval-dialog');
    expect(dialog).toHaveAttribute('data-status', 'pending');
    expect(screen.getByTestId('approval-path')).toHaveTextContent('scripts/new.py');
    expect(screen.getAllByTestId('diff-add')[0]).toHaveTextContent("print('hello')");
    expect(screen.getByText('新建文件')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '批准写入' }));
    await waitFor(() => expect(screen.getByTestId('approval-status-badge')).toHaveTextContent('已批准'));
    expect(backend.state.approvals[0]?.status).toBe('approved');
    expect(
      backend.calls.some(
        (c) => c.method === 'POST' && c.path === '/api/approvals/appr_pending',
      ),
    ).toBe(true);
    // 已决后展示结果并可关闭。
    fireEvent.click(screen.getByRole('button', { name: '关闭审批对话框' }));
    await waitFor(() => expect(screen.queryByTestId('write-approval-dialog')).not.toBeInTheDocument());
  });

  it('sends reject reason and shows rejected state', async () => {
    const backend = mockBackend({ policy: 'ask', approvals: [approval] });
    renderSession();
    await screen.findByRole('heading', { name: '远端会话标题' });
    await screen.findByTestId('write-approval-dialog');
    fireEvent.change(screen.getByLabelText('拒绝原因'), { target: { value: '先不创建' } });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '拒绝写入' }));
    });
    await waitFor(() => expect(screen.getByTestId('approval-status-badge')).toHaveTextContent('已拒绝'));
    expect(backend.state.approvals[0]?.status).toBe('rejected');
    expect(backend.state.approvals[0]?.reason).toBe('先不创建');
    expect(screen.getByTestId('approval-result')).toHaveTextContent('先不创建');
  });

  it('shows write policy selector on the home composer and applies ask to a new session', async () => {
    const backend = mockBackend({ policy: 'auto' });
    render(
      <MemoryRouter initialEntries={['/']}>
        <WorkspaceProvider>
          <ComingSoonProvider>
            <Routes>
              <Route path="/" element={<HomePage />} />
              <Route path="/sessions/:sessionId" element={<div>session placeholder</div>} />
            </Routes>
          </ComingSoonProvider>
        </WorkspaceProvider>
      </MemoryRouter>,
    );
    const select = await screen.findByLabelText('写文件审批策略');
    expect(select).toHaveValue('auto');
    fireEvent.change(select, { target: { value: 'ask' } });
    expect(select).toHaveValue('ask');

    const input = document.querySelector('#composer-home') as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: '帮我写一个脚本' } });
    fireEvent.click(screen.getByRole('button', { name: '发送需求' }));

    await waitFor(() => {
      const created = backend.calls.find((c) => c.method === 'POST' && c.path === '/api/sessions');
      expect(created).toBeTruthy();
      const sid = (created?.body as { id?: string })?.id;
      const createIdx = backend.calls.indexOf(created!);
      const policyIdx = backend.calls.findIndex(
        (c) =>
          c.method === 'PUT' &&
          c.path === `/api/sessions/${sid}/write-policy` &&
          (c.body as { policy?: string })?.policy === 'ask',
      );
      expect(policyIdx).toBeGreaterThan(createIdx);
      // 创建只发生一次，策略写入是独立后续任务。
      expect(
        backend.calls.filter((c) => c.method === 'POST' && c.path === '/api/sessions'),
      ).toHaveLength(1);
    });
  });

  it('loads and switches session command execution policy via the composer', async () => {
    const backend = mockBackend({ execPolicy: 'auto' });
    renderSession();
    expect(await screen.findByRole('heading', { name: '远端会话标题' })).toBeInTheDocument();

    const select = await screen.findByLabelText('命令执行审批策略');
    await waitFor(() => expect(select).toHaveValue('auto'));
    fireEvent.change(select, { target: { value: 'ask' } });
    await waitFor(() => expect(select).toHaveValue('ask'));
    expect(backend.state.execPolicy).toBe('ask');
    expect(
      backend.calls.some(
        (c) =>
          c.method === 'PUT' &&
          c.path === '/api/sessions/ses_remote/exec-policy' &&
          (c.body as { policy?: string })?.policy === 'ask',
      ),
    ).toBe(true);

    fireEvent.change(select, { target: { value: 'auto' } });
    await waitFor(() => expect(select).toHaveValue('auto'));
    expect(backend.state.execPolicy).toBe('auto');
  });

  it('restores a pending command approval and approves command execution', async () => {
    const commandApproval: WriteApproval = {
      ...approval,
      id: 'appr_command',
      tool_name: 'run_command',
      agent_id: 'coder',
      path: 'command',
      change_type: 'command',
      old_content: '',
      new_content: 'pytest -q',
      diff: '执行命令：pytest -q',
    };
    const backend = mockBackend({ execPolicy: 'ask', approvals: [commandApproval] });
    renderSession();
    expect(await screen.findByRole('heading', { name: '远端会话标题' })).toBeInTheDocument();

    const dialog = await screen.findByTestId('write-approval-dialog');
    expect(dialog).toHaveAttribute('data-status', 'pending');
    expect(screen.getByRole('heading', { name: '命令执行审批' })).toBeInTheDocument();
    expect(screen.getByTestId('approval-command')).toHaveTextContent('pytest -q');
    expect(screen.queryByTestId('approval-diff')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '批准执行' }));
    await waitFor(() => expect(screen.getByTestId('approval-status-badge')).toHaveTextContent('已批准'));
    expect(backend.state.approvals[0]?.status).toBe('approved');
    expect(screen.getByTestId('approval-result')).toHaveTextContent('已批准并执行该命令');
  });
});
