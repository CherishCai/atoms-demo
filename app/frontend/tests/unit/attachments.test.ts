import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  attachmentErrorMessage,
  deleteAttachmentRemote,
  downloadAttachment,
  fetchAttachmentBlob,
  listAttachmentsRemote,
  localAttachmentMeta,
  MAX_ATTACHMENT_BYTES,
  mimeFromFilename,
  pendingFromFile,
  sanitizeFilename,
  shouldUploadAttachmentsRemote,
  uploadAttachmentRemote,
  validateAttachmentFile,
} from '@/lib/attachments';
import { RemoteError, markBackendDegraded, resetRemoteState } from '@/lib/remoteData';
import { clearAuthToken, resetAuthTokenCache, saveAuthToken } from '@/lib/authToken';
import type { AttachmentMeta } from '@/lib/types';

const ENDPOINT = 'http://127.0.0.1:8080/api/ag-ui';
const BASE = 'http://127.0.0.1:8080';
const ts = '2026-01-01T00:00:00.000Z';

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function remoteMeta(overrides: Partial<AttachmentMeta> = {}): AttachmentMeta {
  return {
    id: 'att_1',
    session_id: 'ses_1',
    message_id: null,
    filename: 'report.md',
    mime: 'text/markdown',
    size_bytes: 12,
    materialized_path: 'uploads/report.md',
    created_at: ts,
    ...overrides,
  };
}

describe('attachment local helpers', () => {
  it('sanitizes filenames like the backend (path traversal, control chars, length)', () => {
    expect(sanitizeFilename('../../etc/passwd')).toBe('passwd');
    expect(sanitizeFilename('..\\..\\secret.txt')).toBe('secret.txt');
    expect(sanitizeFilename('bad\u0000name\n.txt')).toBe('badname.txt');
    expect(sanitizeFilename('报告 2026.docx')).toBe('报告_2026.docx');
    expect(sanitizeFilename('..')).toBe('file');
    expect(sanitizeFilename('a<b>c:d.txt')).toBe('a_b_c_d.txt');
    const long = sanitizeFilename(`${'x'.repeat(200)}.txt`);
    expect(Array.from(long).length).toBeLessThanOrEqual(80);
    expect(long.endsWith('.txt')).toBe(true);
  });

  it('infers mime from filename and builds local-only metadata without bytes', () => {
    expect(mimeFromFilename('a.md')).toBe('text/markdown');
    expect(mimeFromFilename('a.PNG')).toBe('image/png');
    expect(mimeFromFilename('unknown.xyz')).toBe('application/octet-stream');
    const file = new File(['hello'], 'notes.md', { type: '' });
    const meta = localAttachmentMeta('ses_local', file);
    expect(meta.session_id).toBe('ses_local');
    expect(meta.filename).toBe('notes.md');
    expect(meta.mime).toBe('text/markdown');
    expect(meta.size_bytes).toBe(5);
    expect(meta.origin).toBe('local');
    expect(meta.materialized_path).toBeNull();
    expect(meta.id.startsWith('att_local_')).toBe(true);
  });

  it('creates pending attachments with file reference for retry', () => {
    const file = new File(['abc'], 'data.txt', { type: 'text/plain' });
    const pending = pendingFromFile(file);
    expect(pending.filename).toBe('data.txt');
    expect(pending.mime).toBe('text/plain');
    expect(pending.size_bytes).toBe(3);
    expect(pending.status).toBe('ready');
    expect(pending.file).toBe(file);
    expect(MAX_ATTACHMENT_BYTES).toBe(10 * 1024 * 1024);
  });

  it('validates files on selection and retry', () => {
    expect(validateAttachmentFile(new File(['ok'], 'ok.txt', { type: 'text/plain' }))).toBeNull();
    expect(validateAttachmentFile(new File([], 'empty.txt'))).toBe('空文件无法上传');
    const big = new File(['x'], 'big.bin');
    Object.defineProperty(big, 'size', { value: MAX_ATTACHMENT_BYTES + 1 });
    expect(validateAttachmentFile(big)).toContain('单个附件不能超过');
  });

  it('reports upload failures without leaking raw unknown objects', () => {
    expect(attachmentErrorMessage(new RemoteError('文件过大', 413))).toBe('文件过大');
    expect(attachmentErrorMessage(new Error('网络失败'))).toBe('网络失败');
    expect(attachmentErrorMessage('boom')).toBe('未知错误');
  });
});

describe('attachment remote client', () => {
  beforeEach(() => {
    resetRemoteState();
    resetAuthTokenCache();
    vi.stubEnv('VITE_AGUI_ENDPOINT', ENDPOINT);
  });

  afterEach(() => {
    clearAuthToken();
    resetAuthTokenCache();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    resetRemoteState();
  });

  it('treats attachments as remote only when enabled and not degraded', () => {
    expect(shouldUploadAttachmentsRemote()).toBe(true);
    markBackendDegraded('down');
    expect(shouldUploadAttachmentsRemote()).toBe(false);
    resetRemoteState();
    vi.stubEnv('VITE_AGUI_ENDPOINT', '');
    expect(shouldUploadAttachmentsRemote()).toBe(false);
  });

  it('uploads multipart file with auth header and marks origin remote', async () => {
    saveAuthToken('secret-token');
    const meta = remoteMeta();
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(json(meta, 201));
    const file = new File(['# report'], 'report.md', { type: 'text/markdown' });
    const result = await uploadAttachmentRemote('ses_1', file);

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [url, init] = fetchSpy.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(`${BASE}/api/sessions/ses_1/attachments`);
    expect(init.method).toBe('POST');
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer secret-token');
    expect(init.headers).not.toHaveProperty('Content-Type');
    expect(init.body).toBeInstanceOf(FormData);
    const sent = (init.body as FormData).get('file') as File;
    expect(sent.name).toBe('report.md');
    expect(result).toEqual({ ...meta, origin: 'remote' });
  });

  it('surfaces JSON error envelope message and status on upload failure', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      json({ error: { code: 'payload_too_large', message: '单个附件不能超过 16 字节' } }, 413),
    );
    const file = new File(['x'], 'big.txt', { type: 'text/plain' });
    await expect(uploadAttachmentRemote('ses_1', file)).rejects.toMatchObject({
      name: 'RemoteError',
      message: '单个附件不能超过 16 字节',
      status: 413,
    });
  });

  it('lists and deletes attachments with encoded ids', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(json([remoteMeta()]))
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    const list = await listAttachmentsRemote('ses_1');
    expect(list[0].origin).toBe('remote');
    await deleteAttachmentRemote('ses_1', 'att/1');
    const [deleteUrl, deleteInit] = fetchSpy.mock.calls[1] as [string, RequestInit];
    expect(deleteUrl).toBe(`${BASE}/api/sessions/ses_1/attachments/att%2F1`);
    expect(deleteInit.method).toBe('DELETE');
  });

  it('downloads via authenticated header (token never in URL) and triggers save', async () => {
    saveAuthToken('secret-token');
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
      new Response('hello', { status: 200, headers: { 'Content-Type': 'text/plain' } }),
    );
    const createObjectURL = vi.fn(() => 'blob:mock-url');
    const revokeObjectURL = vi.fn();
    Object.defineProperty(URL, 'createObjectURL', {
      value: createObjectURL,
      configurable: true,
    });
    Object.defineProperty(URL, 'revokeObjectURL', {
      value: revokeObjectURL,
      configurable: true,
    });
    let clickedDownload = '';
    const clickSpy = vi
      .spyOn(HTMLAnchorElement.prototype, 'click')
      .mockImplementation(function (this: HTMLAnchorElement) {
        clickedDownload = this.download;
      });

    const result = await fetchAttachmentBlob('ses_1', 'att_1');
    expect(await result.text()).toBe('hello');
    const [url, init] = fetchSpy.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(`${BASE}/api/sessions/ses_1/attachments/att_1/download`);
    expect(url).not.toContain('secret-token');
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer secret-token');

    await downloadAttachment('ses_1', remoteMeta());
    expect(createObjectURL).toHaveBeenCalledTimes(1);
    expect(clickSpy).toHaveBeenCalledTimes(1);
    expect(clickedDownload).toBe('report.md');
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:mock-url');
  });

  it('rejects downloading local-only attachment metadata', async () => {
    const file = new File(['x'], 'local.txt', { type: 'text/plain' });
    const meta = localAttachmentMeta('ses_1', file);
    await expect(downloadAttachment('ses_1', meta)).rejects.toThrow('不支持下载');
  });

  it('surfaces download error envelope', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      json({ error: { code: 'not_found', message: 'attachment att_x not found' } }, 404),
    );
    await expect(fetchAttachmentBlob('ses_1', 'att_x')).rejects.toMatchObject({
      status: 404,
      message: 'attachment att_x not found',
    });
  });
});
