import { jsonResponse } from '../helpers/http';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApprovalAuditSection } from '@/components/settings/ApprovalAuditSection';
import { teardownRemoteTestEnv } from '../helpers/remote';
import type { WriteApproval } from '@/lib/types';

const ts = '2026-01-01T00:00:00.000Z';

function approval(overrides: Partial<WriteApproval> = {}): WriteApproval {
  return {
    id: 'appr_pending',
    session_id: 'ses_demo',
    message_id: null,
    tool_id: null,
    tool_name: 'write_file',
    agent_id: 'lead',
    path: 'scripts/todo.py',
    change_type: 'create',
    old_content: '',
    new_content: "print('x')\n",
    diff: '',
    status: 'pending',
    reason: '',
    requested_at: ts,
    decided_at: null,
    decided_by: '',
    ...overrides,
  };
}

describe('ApprovalAuditSection', () => {
  afterEach(() => {
    teardownRemoteTestEnv();
  });

  it('shows a connection hint when no remote endpoint is configured', () => {
    vi.stubEnv('VITE_AGUI_ENDPOINT', '');
    render(<ApprovalAuditSection />);
    expect(screen.getByText(/连接后端后/)).toBeInTheDocument();
    expect(
      screen.getByRole('heading', { name: '写文件 / 命令执行审批记录' }),
    ).toBeInTheDocument();
  });

  it('loads the audit list, filters by status and renders decision metadata', async () => {
    vi.stubEnv('VITE_AGUI_ENDPOINT', 'http://127.0.0.1:8080/api/ag-ui');
    const all = [
      approval(),
      approval({
        id: 'appr_approved',
        path: 'docs/report.md',
        change_type: 'update',
        status: 'approved',
        requested_at: '2026-01-01T00:01:00.000Z',
        decided_at: '2026-01-01T00:02:00.000Z',
        decided_by: 'user',
      }),
    ];
    const calls: URL[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = new URL(String(input));
      calls.push(url);
      if (url.pathname === '/api/approvals') {
        const status = url.searchParams.get('status');
        const list = status ? all.filter((item) => item.status === status) : all;
        return jsonResponse(list);
      }
      return jsonResponse({ error: { code: 'not_found', message: 'missing' } }, 404);
    });

    render(<ApprovalAuditSection />);
    fireEvent.click(screen.getByRole('button', { name: '查看审批记录' }));
    const pending = await screen.findByTestId('approval-audit-appr_pending');
    expect(pending).toHaveTextContent('待审批');
    expect(pending).toHaveTextContent('scripts/todo.py');
    expect(pending).toHaveTextContent('lead · 新建');
    const approved = screen.getByTestId('approval-audit-appr_approved');
    expect(approved).toHaveTextContent('已批准');
    expect(approved).toHaveTextContent('user 于');
    expect(approved).toHaveTextContent('更新');

    fireEvent.change(screen.getByLabelText('审批状态筛选'), { target: { value: 'pending' } });
    await waitFor(() =>
      expect(screen.queryByTestId('approval-audit-appr_approved')).not.toBeInTheDocument(),
    );
    expect(screen.getByTestId('approval-audit-appr_pending')).toBeInTheDocument();
    expect(
      calls.some(
        (url) => url.pathname === '/api/approvals' && url.searchParams.get('status') === 'pending',
      ),
    ).toBe(true);
    expect(calls.every((url) => url.searchParams.get('limit') === '50')).toBe(true);
  });

  it('renders an error alert when loading fails', async () => {
    vi.stubEnv('VITE_AGUI_ENDPOINT', 'http://127.0.0.1:8080/api/ag-ui');
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      jsonResponse({ error: { code: 'forbidden', message: '无权限访问' } }, 403),
    );
    render(<ApprovalAuditSection />);
    fireEvent.click(screen.getByRole('button', { name: '查看审批记录' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('无权限访问');
    expect(screen.queryByText('暂无审批记录。')).not.toBeInTheDocument();
  });

  it('shows the unified access-token hint on 401 without exposing raw HTTP 401', async () => {
    vi.stubEnv('VITE_AGUI_ENDPOINT', 'http://127.0.0.1:8080/api/ag-ui');
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('', { status: 401 }));
    render(<ApprovalAuditSection />);
    fireEvent.click(screen.getByRole('button', { name: '查看审批记录' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(
      '需要访问令牌：请在「连接设置」中保存访问令牌',
    );
  });

  it('labels command approvals in the audit list', async () => {
    vi.stubEnv('VITE_AGUI_ENDPOINT', 'http://127.0.0.1:8080/api/ag-ui');
    const commandApproval = approval({
      id: 'appr_command',
      tool_name: 'run_command',
      agent_id: 'coder',
      path: 'command',
      change_type: 'command',
      new_content: 'pytest -q',
    });
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/approvals') {
        return jsonResponse([commandApproval]);
      }
      return new Response('{}', { status: 404 });
    });
    render(<ApprovalAuditSection />);
    fireEvent.click(screen.getByRole('button', { name: '查看审批记录' }));
    const row = await screen.findByTestId('approval-audit-appr_command');
    expect(row).toHaveTextContent('命令执行');
    expect(row).toHaveTextContent('coder · 命令执行');
    expect(row).toHaveTextContent('command');
  });
});
