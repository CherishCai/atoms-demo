import { jsonResponse as json } from '../helpers/http';
import { renderWithProviders } from '../helpers/render';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import HomePage from '@/pages/HomePage';
import SessionPage from '@/pages/SessionPage';
import { Composer } from '@/components/chat/Composer';
import { resetRemoteState } from '@/lib/remoteData';
import { setupRemoteTestEnv, teardownRemoteTestEnv } from '../helpers/remote';
import { clearAuthToken, resetAuthTokenCache, saveAuthToken } from '@/lib/authToken';
import type { AttachmentMeta, Message, PendingAttachment, Project, Session } from '@/lib/types';

const ENDPOINT = 'http://127.0.0.1:8080/api/ag-ui';
const ts = '2026-01-01T00:00:00.000Z';

function selectFiles(input: HTMLElement, files: File[]) {
  Object.defineProperty(input, 'files', { value: files, configurable: true });
  fireEvent.change(input);
}

function renderRoutes(initialPath: string) {
  return renderWithProviders(
    <Routes>
      <Route path="/" element={<HomePage />} />
      <Route path="/sessions/:sessionId" element={<SessionPage />} />
    </Routes>,
    { initialEntries: [initialPath] },
  );
}

describe('Composer attachment controls', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('offers a real multiple file input, renders chips with status and forwards actions', () => {
    const onFilesSelected = vi.fn();
    const onRemove = vi.fn();
    const onRetry = vi.fn();
    const file = new File(['hello'], 'notes.md', { type: 'text/markdown' });
    const attachments: PendingAttachment[] = [
      { key: 'k1', filename: 'uploading.txt', mime: 'text/plain', size_bytes: 10, status: 'uploading' },
      {
        key: 'k2',
        filename: 'failed.txt',
        mime: 'text/plain',
        size_bytes: 2048,
        status: 'error',
        error: '服务器错误',
        file,
      },
    ];
    render(
      <Composer
        value="hi"
        onChange={() => undefined}
        onSubmit={() => undefined}
        attachments={attachments}
        onFilesSelected={onFilesSelected}
        onRemoveAttachment={onRemove}
        onRetryAttachment={onRetry}
        draftKey={undefined}
      />,
    );

    const input = screen.getByLabelText('选择附件文件') as HTMLInputElement;
    expect(input.type).toBe('file');
    expect(input).toHaveAttribute('multiple');
    const files = [new File(['a'], 'a.txt'), new File(['b'], 'b.txt')];
    selectFiles(input, files);
    expect(onFilesSelected).toHaveBeenCalledTimes(1);
    expect(onFilesSelected.mock.calls[0][0]).toHaveLength(2);

    expect(screen.getByText('uploading.txt')).toBeInTheDocument();
    expect(screen.getByText('上传中…')).toBeInTheDocument();
    expect(screen.getByText('failed.txt')).toBeInTheDocument();
    expect(screen.getByText('上传失败')).toBeInTheDocument();
    expect(screen.getByText('2.0 KB')).toBeInTheDocument();
    // 上传中 / 失败时禁用发送
    expect(screen.getByRole('button', { name: '发送需求' })).toBeDisabled();

    fireEvent.click(screen.getByRole('button', { name: '重试上传 failed.txt' }));
    expect(onRetry).toHaveBeenCalledWith('k2');
    fireEvent.click(screen.getByRole('button', { name: '移除附件 failed.txt' }));
    expect(onRemove).toHaveBeenCalledWith('k2');
  });

  it('enables send once all attachments are ready', () => {
    render(
      <Composer
        value="hi"
        onChange={() => undefined}
        onSubmit={() => undefined}
        attachments={[
          { key: 'k1', filename: 'ok.txt', mime: 'text/plain', size_bytes: 4, status: 'ready' },
        ]}
      />,
    );
    expect(screen.getByRole('button', { name: '发送需求' })).toBeEnabled();
  });
});

describe('local mock mode attachments', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    resetRemoteState();
  });

  it('keeps attachment metadata on the first message from HomePage and persists it locally', async () => {
    renderRoutes('/');
    const input = screen.getByTestId('composer-file-input') as HTMLInputElement;
    const file = new File(['# notes'], 'brief.md', { type: 'text/markdown' });
    selectFiles(input, [file]);

    const chip = await screen.findByTestId('pending-attachment-chip');
    expect(chip).toHaveTextContent('brief.md');
    expect(chip).toHaveAttribute('data-status', 'ready');

    fireEvent.change(document.querySelector('#composer-home') as HTMLTextAreaElement, {
      target: { value: '请根据附件写方案' },
    });
    fireEvent.click(screen.getByRole('button', { name: '发送需求' }));

    const attachmentsBox = await screen.findByTestId('message-attachments');
    expect(within(attachmentsBox).getByTestId('message-attachment-chip')).toHaveTextContent(
      'brief.md',
    );
    // 本地模式附件仅展示，不可点击下载；也不会弹出 ComingSoon 对话框。
    expect(
      screen.queryByRole('button', { name: '下载附件 brief.md' }),
    ).not.toBeInTheDocument();
    expect(screen.queryByText('该功能暂未开放')).not.toBeInTheDocument();

    act(() => {
      window.dispatchEvent(new Event('pagehide'));
    });
    const stored = window.localStorage.getItem('atoms.multiagent.v1') ?? '';
    expect(stored).toContain('brief.md');
    expect(stored).toContain('"origin":"local"');
  });

  it('adds and removes chips in the session composer and sends local metadata on follow-up', async () => {
    renderRoutes('/sessions/ses_demo');
    expect(
      screen.getByRole('heading', { name: '多智能体协作初版方案' }),
    ).toBeInTheDocument();
    const input = screen.getByTestId('composer-file-input') as HTMLInputElement;
    selectFiles(input, [new File(['a'], 'first.txt', { type: 'text/plain' })]);
    expect(await screen.findByText('first.txt')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '移除附件 first.txt' }));
    expect(screen.queryByText('first.txt')).not.toBeInTheDocument();

    selectFiles(input, [new File(['hello world'], 'second.txt', { type: 'text/plain' })]);
    expect(await screen.findByText('second.txt')).toBeInTheDocument();
    fireEvent.change(document.querySelector('#composer-compact') as HTMLTextAreaElement, {
      target: { value: '结合附件继续' },
    });
    fireEvent.click(screen.getByRole('button', { name: '发送需求' }));

    const chips = await screen.findAllByTestId('message-attachment-chip');
    expect(chips.some((chip) => chip.textContent?.includes('second.txt'))).toBe(true);
    expect(screen.queryAllByTestId('pending-attachment-chip')).toHaveLength(0);
  });
});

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
  title: '远端会话标题',
  status: 'done',
  created_at: ts,
  updated_at: ts,
};

const remoteUserMessage: Message = {
  id: 'msg_remote_1',
  session_id: 'ses_remote',
  seq: 1,
  role: 'user',
  content: '远端历史消息',
  status: 'done',
  created_at: ts,
};

const uploadedMeta: AttachmentMeta = {
  id: 'att_remote_1',
  session_id: 'ses_remote',
  message_id: null,
  filename: 'notes.md',
  mime: 'text/markdown',
  size_bytes: 11,
  materialized_path: 'uploads/notes.md',
  created_at: ts,
};

describe('remote SessionPage attachments', () => {
  beforeEach(() => {
    setupRemoteTestEnv(ENDPOINT);
    resetAuthTokenCache();
    saveAuthToken('remote-token');
  });

  afterEach(() => {
    clearAuthToken();
    resetAuthTokenCache();
    teardownRemoteTestEnv();
  });

  it('uploads on select, reports failure, retries, sends attachment id and downloads with auth header', async () => {
    let uploadAttempts = 0;
    const streamBodies: Array<Record<string, unknown>> = [];
    const downloadCalls: Array<{ url: string; auth?: string }> = [];
    const uploadCalls: Array<{ url: string; auth?: string; body: unknown }> = [];
    const sse = [
      'data: {"type":"RUN_STARTED","threadId":"ses_remote","runId":"run_1"}\n\n',
      'data: {"type":"CUSTOM","name":"session_status","value":{"sessionId":"ses_remote","status":"running"}}\n\n',
      'data: {"type":"CUSTOM","name":"session_done","value":{"sessionId":"ses_remote"}}\n\n',
      'data: {"type":"RUN_FINISHED","threadId":"ses_remote","runId":"run_1"}\n\n',
    ].join('');

    const createObjectURL = vi.fn(() => 'blob:download');
    Object.defineProperty(URL, 'createObjectURL', { value: createObjectURL, configurable: true });
    const revokeObjectURL = vi.fn();
    Object.defineProperty(URL, 'revokeObjectURL', { value: revokeObjectURL, configurable: true });
    let clickedDownload = '';
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(
      function (this: HTMLAnchorElement) {
        clickedDownload = this.download;
      },
    );

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = new URL(String(input));
      const method = (init?.method ?? 'GET').toUpperCase();
      const path = url.pathname;
      const headers = (init?.headers ?? {}) as Record<string, string>;

      if (path === '/api/health') return json({ status: 'ok' });
      if (path === '/api/projects' && method === 'GET') return json([project]);
      if (path === '/api/sessions' && method === 'GET') return json([session]);
      if (path === '/api/sessions/ses_remote/messages') return json([remoteUserMessage]);
      if (path === '/api/sessions/ses_remote/tasks') return json([]);
      if (path === '/api/sessions/ses_remote/files') return json([]);
      if (path === '/api/sessions/ses_remote/steps') return json([]);
      if (path === '/api/sessions/ses_remote/runs') return json([]);
      if (path === '/api/sessions/ses_remote/attachments' && method === 'POST') {
        uploadAttempts += 1;
        uploadCalls.push({ url: url.toString(), auth: headers.Authorization, body: init?.body });
        if (uploadAttempts === 1) {
          return json({ error: { code: 'internal_error', message: '磁盘已满' } }, 500);
        }
        return json(uploadedMeta, 201);
      }
      if (path === '/api/ag-ui/sessions/ses_remote/stream' && method === 'POST') {
        streamBodies.push(JSON.parse(String(init?.body)));
        return new Response(sse, {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream' },
        });
      }
      if (path === '/api/sessions/ses_remote/attachments/att_remote_1/download') {
        downloadCalls.push({ url: url.toString(), auth: headers.Authorization });
        return new Response(new Blob(['# notes'], { type: 'text/markdown' }), {
          status: 200,
          headers: { 'Content-Type': 'text/markdown' },
        });
      }
      return json({ error: { code: 'not_found', message: `unhandled ${method} ${path}` } }, 404);
    });

    renderRoutes('/sessions/ses_remote');
    expect(await screen.findByRole('heading', { name: '远端会话标题' })).toBeInTheDocument();

    const input = screen.getByTestId('composer-file-input') as HTMLInputElement;
    const file = new File(['# notes!!'], 'notes.md', { type: 'text/markdown' });
    selectFiles(input, [file]);

    // 第一次上传失败：显示失败状态与错误提示，发送按钮禁用
    await waitFor(() =>
      expect(screen.getByTestId('pending-attachment-chip')).toHaveAttribute('data-status', 'error'),
    );
    expect(screen.getAllByText('上传失败').length).toBeGreaterThan(0);
    expect(screen.getByRole('button', { name: '发送需求' })).toBeDisabled();
    expect(uploadCalls[0].auth).toBe('Bearer remote-token');
    expect(uploadCalls[0].url).toBe('http://127.0.0.1:8080/api/sessions/ses_remote/attachments');
    expect(uploadCalls[0].body).toBeInstanceOf(FormData);

    // 重试成功
    fireEvent.click(screen.getByRole('button', { name: '重试上传 notes.md' }));
    await waitFor(() =>
      expect(screen.getByTestId('pending-attachment-chip')).toHaveAttribute('data-status', 'ready'),
    );
    expect(uploadAttempts).toBe(2);

    fireEvent.change(document.querySelector('#composer-compact') as HTMLTextAreaElement, {
      target: { value: '请依据附件继续' },
    });
    fireEvent.click(screen.getByRole('button', { name: '发送需求' }));

    await waitFor(() => expect(streamBodies).toHaveLength(1));
    expect(streamBodies[0].forwardedProps).toEqual({ attachmentIds: ['att_remote_1'] });

    // 乐观消息气泡展示附件，并可带认证头下载
    const chipButton = await screen.findByRole('button', { name: '下载附件 notes.md' });
    expect(chipButton).toHaveTextContent('notes.md');
    fireEvent.click(chipButton);
    await waitFor(() => expect(downloadCalls).toHaveLength(1));
    expect(downloadCalls[0].url).toBe(
      'http://127.0.0.1:8080/api/sessions/ses_remote/attachments/att_remote_1/download',
    );
    expect(downloadCalls[0].auth).toBe('Bearer remote-token');
    await waitFor(() => expect(clickedDownload).toBe('notes.md'));
  });

  it('deletes the server attachment when an in-flight upload is removed before completion', async () => {
    const pendingMeta: AttachmentMeta = { ...uploadedMeta, id: 'att_remote_2' };
    let resolveUpload!: (response: Response) => void;
    const deletePaths: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = new URL(String(input));
      const method = (init?.method ?? 'GET').toUpperCase();
      if (url.pathname === '/api/health') return json({ status: 'ok' });
      if (url.pathname === '/api/projects') return json([project]);
      if (url.pathname === '/api/sessions' && method === 'GET') return json([session]);
      if (url.pathname === '/api/sessions/ses_remote/messages') return json([remoteUserMessage]);
      if (
        url.pathname === '/api/sessions/ses_remote/tasks' ||
        url.pathname === '/api/sessions/ses_remote/files' ||
        url.pathname === '/api/sessions/ses_remote/steps' ||
        url.pathname === '/api/sessions/ses_remote/runs' ||
        url.pathname === '/api/sessions/ses_remote/approvals'
      ) {
        return json([]);
      }
      if (
        url.pathname === '/api/sessions/ses_remote/write-policy' ||
        url.pathname === '/api/sessions/ses_remote/exec-policy'
      ) {
        return json({ session_id: session.id, policy: 'auto' });
      }
      if (url.pathname === '/api/sessions/ses_remote/attachments' && method === 'POST') {
        return new Promise<Response>((resolve) => {
          resolveUpload = resolve;
        });
      }
      if (
        url.pathname === '/api/sessions/ses_remote/attachments/att_remote_2' &&
        method === 'DELETE'
      ) {
        deletePaths.push(url.pathname);
        return new Response(null, { status: 204 });
      }
      return json({ error: { code: 'not_found', message: `unhandled ${method} ${url.pathname}` } }, 404);
    });

    renderRoutes('/sessions/ses_remote');
    expect(await screen.findByRole('heading', { name: '远端会话标题' })).toBeInTheDocument();
    selectFiles(screen.getByTestId('composer-file-input') as HTMLInputElement, [
      new File(['in-progress'], 'notes.md', { type: 'text/markdown' }),
    ]);
    expect(await screen.findByTestId('pending-attachment-chip')).toHaveAttribute(
      'data-status',
      'uploading',
    );

    fireEvent.click(screen.getByRole('button', { name: '移除附件 notes.md' }));
    await waitFor(() =>
      expect(screen.queryByTestId('pending-attachment-chip')).not.toBeInTheDocument(),
    );
    expect(deletePaths).toHaveLength(0);

    // 服务端上传完成后按返回 id 删除残留附件，不再重新加入待发送列表。
    await act(async () => {
      resolveUpload(json(pendingMeta, 201));
      await Promise.resolve();
    });
    await waitFor(() =>
      expect(deletePaths).toEqual(['/api/sessions/ses_remote/attachments/att_remote_2']),
    );
    expect(screen.queryByTestId('pending-attachment-chip')).not.toBeInTheDocument();
  });

  it('cleans up the server attachment when leaving the page during an upload', async () => {
    const pendingMeta: AttachmentMeta = { ...uploadedMeta, id: 'att_remote_leave' };
    let resolveUpload!: (response: Response) => void;
    let uploadAborted = false;
    const deletePaths: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = new URL(String(input));
      const method = (init?.method ?? 'GET').toUpperCase();
      if (url.pathname === '/api/health') return json({ status: 'ok' });
      if (url.pathname === '/api/projects') return json([project]);
      if (url.pathname === '/api/sessions' && method === 'GET') return json([session]);
      if (url.pathname === '/api/sessions/ses_remote/messages') return json([remoteUserMessage]);
      if (
        url.pathname === '/api/sessions/ses_remote/tasks' ||
        url.pathname === '/api/sessions/ses_remote/files' ||
        url.pathname === '/api/sessions/ses_remote/steps' ||
        url.pathname === '/api/sessions/ses_remote/runs'
      ) {
        return json([]);
      }
      if (url.pathname === '/api/sessions/ses_remote/attachments' && method === 'POST') {
        init?.signal?.addEventListener('abort', () => {
          uploadAborted = true;
        });
        return new Promise<Response>((resolve) => {
          resolveUpload = resolve;
        });
      }
      if (
        url.pathname === `/api/sessions/ses_remote/attachments/${pendingMeta.id}` &&
        method === 'DELETE'
      ) {
        deletePaths.push(url.pathname);
        return new Response(null, { status: 204 });
      }
      return json({ error: { code: 'not_found', message: `unhandled ${method}` } }, 404);
    });

    const view = renderRoutes('/sessions/ses_remote');
    expect(await screen.findByRole('heading', { name: '远端会话标题' })).toBeInTheDocument();
    selectFiles(screen.getByTestId('composer-file-input') as HTMLInputElement, [
      new File(['slow'], 'slow.txt', { type: 'text/plain' }),
    ]);
    expect(await screen.findByText('slow.txt')).toBeInTheDocument();
    expect(screen.getByTestId('pending-attachment-chip')).toHaveAttribute(
      'data-status',
      'uploading',
    );

    view.unmount();
    // 不直接 abort 客户端请求（否则服务端可能落盘孤儿附件），等待上传完成后按返回 id 清理。
    await act(async () => {
      resolveUpload(json(pendingMeta, 201));
      await Promise.resolve();
    });
    await waitFor(() =>
      expect(deletePaths).toEqual([`/api/sessions/ses_remote/attachments/${pendingMeta.id}`]),
    );
    expect(uploadAborted).toBe(false);
  });
});
