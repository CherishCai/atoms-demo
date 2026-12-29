import { act, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CheckpointDrawer } from '@/components/panel/CheckpointDrawer';
import { WorkspaceProvider, useWorkspace } from '@/lib/workspace';
import { resetRemoteState } from '@/lib/remoteData';
import { setEditorDraftState, setEditorLeaveGuard } from '@/lib/editorLeaveGuard';
import type {
  CheckpointDetail,
  FileArtifact,
  Project,
  RestoreCheckpointResponse,
  Session,
  WorkspaceCheckpoint,
} from '@/lib/types';

const ts = '2026-01-01T00:00:00.000Z';
const autoCp: WorkspaceCheckpoint = {
  id: 'ckpt_auto',
  session_id: 'ses_1',
  kind: 'auto',
  reason: '协作开始前自动快照',
  file_count: 2,
  total_bytes: 120,
  created_at: ts,
};
const manualCp: WorkspaceCheckpoint = {
  id: 'ckpt_manual',
  session_id: 'ses_1',
  kind: 'manual',
  reason: '发布前',
  file_count: 2,
  total_bytes: 120,
  created_at: '2026-01-01T00:01:00.000Z',
};
const detail: CheckpointDetail = {
  ...manualCp,
  files: [
    {
      checkpoint_id: manualCp.id,
      path: 'scripts/a.py',
      name: 'a.py',
      language: 'python',
      summary: '',
      size_bytes: 10,
      content: "print('a')\n",
      created_at: ts,
    },
    {
      checkpoint_id: manualCp.id,
      path: 'docs/b.md',
      name: 'b.md',
      language: 'markdown',
      summary: '',
      size_bytes: 6,
      content: '# b\n',
      created_at: ts,
    },
  ],
};

describe('CheckpointDrawer', () => {
  afterEach(() => {
    setEditorLeaveGuard(() => true);
    setEditorDraftState(false);
  });

  it('lists, creates, views files, deletes and guards restore with draft confirmation', async () => {
    const created: WorkspaceCheckpoint = {
      id: 'ckpt_new',
      session_id: 'ses_1',
      kind: 'manual',
      reason: '发布前 2',
      file_count: 1,
      total_bytes: 20,
      created_at: '2026-01-01T00:02:00.000Z',
    };
    const onList = vi.fn().mockResolvedValue([manualCp, autoCp]);
    const onCreate = vi.fn().mockResolvedValue(created);
    const onGet = vi.fn().mockResolvedValue(detail);
    const onRestore = vi.fn().mockResolvedValue({
      checkpoint: manualCp,
      restored: [],
      created: [],
      updated: ['scripts/a.py'],
      unchanged: [],
      deleted: ['scripts/extra.py'],
      affected: [],
      prune_extra: false,
    } satisfies RestoreCheckpointResponse);
    const onDelete = vi.fn().mockResolvedValue(undefined);

    render(
      <CheckpointDrawer
        sessionId="ses_1"
        onClose={vi.fn()}
        onList={onList}
        onCreate={onCreate}
        onGet={onGet}
        onRestore={onRestore}
        onDelete={onDelete}
      />,
    );

    expect(await screen.findByTestId('checkpoint-item-ckpt_manual')).toHaveTextContent('发布前');
    expect(screen.getByTestId('checkpoint-item-ckpt_auto')).toHaveTextContent('自动');
    expect(screen.getByTestId('checkpoint-item-ckpt_manual')).toHaveTextContent('手动');

    // 创建手动快照。
    fireEvent.change(screen.getByLabelText('快照说明'), { target: { value: '发布前 2' } });
    fireEvent.click(screen.getByRole('button', { name: '创建手动快照' }));
    await waitFor(() => expect(onCreate).toHaveBeenCalledWith('ses_1', '发布前 2'));
    expect(await screen.findByTestId('checkpoint-item-ckpt_new')).toHaveTextContent('发布前 2');

    // 查看文件清单。
    fireEvent.click(screen.getByRole('button', { name: '查看快照文件 发布前' }));
    await waitFor(() => expect(onGet).toHaveBeenCalledWith('ses_1', 'ckpt_manual'));
    const files = await screen.findByTestId('checkpoint-files');
    expect(files).toHaveTextContent('scripts/a.py');
    expect(files).toHaveTextContent('docs/b.md');

    // 恢复确认：提示覆盖工作区，支持勾选是否删除快照后新增文件。
    fireEvent.click(screen.getByRole('button', { name: '恢复快照 发布前' }));
    const confirm = screen.getByTestId('checkpoint-restore-confirm');
    expect(confirm).toHaveTextContent('覆盖当前工作区');
    expect(confirm).toHaveTextContent('历史版本保留');
    const pruneCheckbox = screen.getByLabelText('删除快照之后新增的文件');
    expect(pruneCheckbox).toBeChecked();
    fireEvent.click(pruneCheckbox);
    expect(pruneCheckbox).not.toBeChecked();
    fireEvent.click(screen.getByRole('button', { name: '确认恢复快照' }));
    await waitFor(() =>
      expect(onRestore).toHaveBeenCalledWith('ses_1', 'ckpt_manual', { prune_extra: false }),
    );
    await waitFor(() =>
      expect(screen.queryByTestId('checkpoint-restore-confirm')).not.toBeInTheDocument(),
    );

    // 未保存草稿保护：守卫拒绝时阻止恢复，不调用 onRestore。
    setEditorDraftState(true);
    setEditorLeaveGuard(() => false);
    fireEvent.click(screen.getByRole('button', { name: '恢复快照 发布前' }));
    expect(screen.getByTestId('checkpoint-restore-confirm')).toHaveTextContent('未保存的文件草稿');
    const callsBefore = onRestore.mock.calls.length;
    fireEvent.click(screen.getByRole('button', { name: '确认恢复快照' }));
    await Promise.resolve();
    expect(onRestore).toHaveBeenCalledTimes(callsBefore);

    // 守卫确认后允许恢复。
    setEditorLeaveGuard(() => true);
    fireEvent.click(screen.getByRole('button', { name: '确认恢复快照' }));
    await waitFor(() => expect(onRestore).toHaveBeenCalledTimes(callsBefore + 1));
    setEditorDraftState(false);

    // 删除快照需要二次确认。
    fireEvent.click(screen.getByRole('button', { name: '删除快照 发布前' }));
    expect(screen.getByTestId('checkpoint-delete-confirm')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '确认删除快照' }));
    await waitFor(() => expect(onDelete).toHaveBeenCalledWith('ses_1', 'ckpt_manual'));
    await waitFor(() =>
      expect(screen.queryByTestId('checkpoint-item-ckpt_manual')).not.toBeInTheDocument(),
    );
  });

  it('moves focus into the drawer, closes on Escape and restores focus on unmount', async () => {
    const trigger = document.createElement('button');
    trigger.textContent = '打开快照';
    document.body.appendChild(trigger);
    trigger.focus();
    const onClose = vi.fn();
    const { unmount } = render(
      <CheckpointDrawer
        sessionId="ses_1"
        onClose={onClose}
        onList={vi.fn().mockResolvedValue([])}
        onCreate={vi.fn()}
        onGet={vi.fn()}
        onRestore={vi.fn()}
        onDelete={vi.fn()}
      />,
    );

    const drawer = screen.getByTestId('checkpoint-drawer');
    expect(drawer).toContainElement(document.activeElement as HTMLElement);
    expect(screen.getByRole('button', { name: '关闭工作区快照' })).toHaveFocus();

    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);

    unmount();
    expect(trigger).toHaveFocus();
    trigger.remove();
  });

  it('compares the opened snapshot against another snapshot and summarizes file diffs', async () => {
    const autoDetail: CheckpointDetail = {
      ...autoCp,
      files: [
        {
          ...detail.files[0],
          checkpoint_id: autoCp.id,
          content: "print('b')\n",
        },
        {
          checkpoint_id: autoCp.id,
          path: 'docs/c.md',
          name: 'c.md',
          language: 'markdown',
          summary: '',
          size_bytes: 6,
          content: '# c\n',
          created_at: ts,
        },
        {
          checkpoint_id: autoCp.id,
          path: 'docs/empty.md',
          name: 'empty.md',
          language: 'markdown',
          summary: '',
          size_bytes: 0,
          content: '',
          created_at: ts,
        },
      ],
    };
    const onGet = vi.fn((_sessionId: string, checkpointId: string) =>
      Promise.resolve(checkpointId === autoCp.id ? autoDetail : detail),
    );
    render(
      <CheckpointDrawer
        sessionId="ses_1"
        onClose={vi.fn()}
        onList={vi.fn().mockResolvedValue([manualCp, autoCp])}
        onCreate={vi.fn()}
        onGet={onGet}
        onRestore={vi.fn()}
        onDelete={vi.fn()}
      />,
    );

    fireEvent.click(await screen.findByRole('button', { name: '查看快照文件 发布前' }));
    expect(await screen.findByTestId('checkpoint-files')).toHaveTextContent('scripts/a.py');

    fireEvent.change(screen.getByLabelText('选择对比快照 发布前'), {
      target: { value: autoCp.id },
    });
    await waitFor(() => expect(onGet).toHaveBeenCalledWith('ses_1', autoCp.id));
    const diff = await screen.findByTestId('checkpoint-diff');
    expect(diff).toHaveTextContent('新增 2 个 · 删除 1 个 · 修改 1 个文件');
    expect(screen.getByTestId('checkpoint-diff-scripts/a.py')).toHaveTextContent('修改');
    expect(screen.getByTestId('checkpoint-diff-docs/b.md')).toHaveTextContent('删除');
    expect(screen.getByTestId('checkpoint-diff-docs/c.md')).toHaveTextContent('新增');
    expect(screen.getByTestId('checkpoint-diff-docs/empty.md')).toHaveTextContent('新增');
    expect(screen.queryByText("- print('a')")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '查看行差异 scripts/a.py' }));
    expect(screen.getByTestId('checkpoint-diff-scripts/a.py')).toHaveTextContent("- print('a')");
    expect(screen.getByTestId('checkpoint-diff-scripts/a.py')).toHaveTextContent("+ print('b')");
  });

  it('shows compare load failure and allows retrying the same target', async () => {
    const autoDetail: CheckpointDetail = {
      ...autoCp,
      files: [{ ...detail.files[0], checkpoint_id: autoCp.id, content: "print('retry')\n" }],
    };
    let failCompare = true;
    const onGet = vi.fn((_sessionId: string, checkpointId: string) => {
      if (checkpointId === autoCp.id && failCompare) {
        return Promise.reject(new Error('对比加载失败'));
      }
      return Promise.resolve(checkpointId === autoCp.id ? autoDetail : detail);
    });
    render(
      <CheckpointDrawer
        sessionId="ses_1"
        onClose={vi.fn()}
        onList={vi.fn().mockResolvedValue([manualCp, autoCp])}
        onCreate={vi.fn()}
        onGet={onGet}
        onRestore={vi.fn()}
        onDelete={vi.fn()}
      />,
    );

    fireEvent.click(await screen.findByRole('button', { name: '查看快照文件 发布前' }));
    await screen.findByTestId('checkpoint-files');
    fireEvent.change(screen.getByLabelText('选择对比快照 发布前'), {
      target: { value: autoCp.id },
    });
    expect(await screen.findByRole('alert')).toHaveTextContent('对比加载失败');
    expect(screen.queryByTestId('checkpoint-diff')).not.toBeInTheDocument();

    failCompare = false;
    fireEvent.click(screen.getByRole('button', { name: '重试加载对比快照' }));
    await waitFor(() =>
      expect(screen.getByTestId('checkpoint-diff')).toHaveTextContent('修改 1 个文件'),
    );
  });
});

describe('restoreCheckpoint action refreshes session files', () => {
  const ENDPOINT = 'http://127.0.0.1:8080/api/ag-ui';
  const project: Project = {
    id: 'prj_remote',
    name: '远端项目',
    description: '',
    instructions: '',
    created_at: ts,
    updated_at: ts,
  };
  const session: Session = {
    id: 'ses_remote',
    project_id: 'prj_remote',
    title: '远端会话',
    status: 'done',
    created_at: ts,
    updated_at: ts,
  };
  const originalFile: FileArtifact = {
    id: 'fil_a',
    session_id: 'ses_remote',
    name: 'a.py',
    path: 'scripts/a.py',
    language: 'python',
    size_bytes: 10,
    summary: '',
    content: "print('v1')\n",
    status: 'done',
    created_at: ts,
  };
  const extraFile: FileArtifact = {
    id: 'fil_extra',
    session_id: 'ses_remote',
    name: 'extra.py',
    path: 'scripts/extra.py',
    language: 'python',
    size_bytes: 12,
    summary: '',
    content: "print('ex')\n",
    status: 'done',
    created_at: ts,
  };
  const restoredFile: FileArtifact = {
    ...originalFile,
    content: "print('restored')\n",
    size_bytes: 17,
  };

  beforeEach(() => {
    resetRemoteState();
    vi.stubEnv('VITE_AGUI_ENDPOINT', ENDPOINT);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    resetRemoteState();
  });

  function json(body: unknown, status = 200): Response {
    return new Response(JSON.stringify(body), {
      status,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  it('calls restore, then refreshes files so updated content is kept and soft-deleted files are removed', async () => {
    let files = [originalFile, extraFile];
    const calls: Array<{ method: string; path: string; body?: unknown }> = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = new URL(String(input));
      const method = (init?.method ?? 'GET').toUpperCase();
      const path = url.pathname;
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ method, path, body });
      if (path === '/api/health') return json({ status: 'ok' });
      if (path === '/api/projects') return json([project]);
      if (path === '/api/sessions') return json([session]);
      if (path === '/api/sessions/ses_remote/messages') return json([]);
      if (path === '/api/sessions/ses_remote/tasks') return json([]);
      if (path === '/api/sessions/ses_remote/steps') return json([]);
      if (path === '/api/sessions/ses_remote/runs') return json([]);
      if (path === '/api/sessions/ses_remote/write-policy') {
        return json({ session_id: 'ses_remote', policy: 'auto' });
      }
      if (path === '/api/sessions/ses_remote/approvals') return json([]);
      if (path === '/api/sessions/ses_remote/files') {
        const meta = url.searchParams.get('meta') === '1';
        return json(meta ? files.map((f) => ({ ...f, content: '' })) : files);
      }
      if (path === '/api/sessions/ses_remote/checkpoints/ckpt_1/restore' && method === 'POST') {
        files = [restoredFile];
        return json({
          checkpoint: manualCp,
          restored: [restoredFile],
          created: [],
          updated: ['scripts/a.py'],
          unchanged: [],
          deleted: ['scripts/extra.py'],
          affected: [
            { path: 'scripts/a.py', action: 'updated', file_id: 'fil_a' },
            { path: 'scripts/extra.py', action: 'deleted', file_id: 'fil_extra' },
          ],
          prune_extra: true,
        } satisfies RestoreCheckpointResponse);
      }
      return json({ error: { code: 'not_found', message: `unhandled ${method} ${path}` } }, 404);
    });

    const wrapper = ({ children }: { children: ReactNode }) => (
      <WorkspaceProvider>{children}</WorkspaceProvider>
    );
    const { result } = renderHook(() => useWorkspace(), { wrapper });
    await waitFor(() => expect(result.current.remoteLoading).toBe(false));
    await act(async () => {
      await result.current.refreshSession('ses_remote');
    });
    await waitFor(() =>
      expect(result.current.state.files.filter((f) => f.session_id === 'ses_remote')).toHaveLength(2),
    );

    let restored: RestoreCheckpointResponse | undefined;
    await act(async () => {
      restored = await result.current.restoreCheckpoint('ses_remote', 'ckpt_1', {
        prune_extra: true,
      });
    });
    expect(restored?.deleted).toEqual(['scripts/extra.py']);
    // 恢复请求与随后刷新文件列表的请求都发生。
    expect(
      calls.some(
        (c) =>
          c.method === 'POST' &&
          c.path === '/api/sessions/ses_remote/checkpoints/ckpt_1/restore' &&
          (c.body as { prune_extra?: boolean })?.prune_extra === true,
      ),
    ).toBe(true);
    const restoreIdx = calls.findIndex(
      (c) => c.path === '/api/sessions/ses_remote/checkpoints/ckpt_1/restore',
    );
    expect(
      calls
        .slice(restoreIdx + 1)
        .some((c) => c.method === 'GET' && c.path === '/api/sessions/ses_remote/files'),
    ).toBe(true);
    // 状态已刷新：更新后的正文生效，软删除文件从工作区移除。
    await waitFor(() => {
      const remoteFiles = result.current.state.files.filter((f) => f.session_id === 'ses_remote');
      expect(remoteFiles).toHaveLength(1);
      expect(remoteFiles[0]?.path).toBe('scripts/a.py');
      expect(remoteFiles[0]?.content).toBe("print('restored')\n");
    });
  });

  it('forks a session from a specific checkpoint', async () => {
    const onList = vi.fn().mockResolvedValue([manualCp, autoCp]);
    const onFork = vi.fn().mockResolvedValue(undefined);
    const { unmount } = render(
      <CheckpointDrawer
        sessionId="ses_1"
        onClose={vi.fn()}
        onList={onList}
        onCreate={vi.fn()}
        onGet={vi.fn()}
        onRestore={vi.fn()}
        onDelete={vi.fn()}
        onFork={onFork}
      />,
    );
    const forkButton = await screen.findByRole('button', { name: '从快照分叉 发布前' });
    fireEvent.click(forkButton);
    await waitFor(() => expect(onFork).toHaveBeenCalledWith('ses_1', 'ckpt_manual'));
    // 未提供 onFork 时不渲染分叉按钮。
    unmount();
    render(
      <CheckpointDrawer
        sessionId="ses_1"
        onClose={vi.fn()}
        onList={onList}
        onCreate={vi.fn()}
        onGet={vi.fn()}
        onRestore={vi.fn()}
        onDelete={vi.fn()}
      />,
    );
    await screen.findByTestId('checkpoint-item-ckpt_manual');
    expect(screen.queryByRole('button', { name: /从快照分叉/ })).not.toBeInTheDocument();
  });
});
