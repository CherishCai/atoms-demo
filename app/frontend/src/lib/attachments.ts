/**
 * 附件客户端与本地辅助：
 * - 远端：multipart 上传 / 列表 / 删除 / 带 Authorization 的 blob 下载（令牌仅放请求头，不放 URL）；
 * - 本地 mock / 离线：只构造并保留附件元数据（无字节、不可下载），随消息写入本地持久化状态。
 */
import type { AttachmentMeta, PendingAttachment } from './types';
import { formatBytes, uid } from './format';
import { authHeaders } from './authToken';
import { authFetch } from './auth';
import {
  RemoteError,
  isRemoteDataEnabled,
  remoteApiBase,
  remoteErrorMessage,
  remoteOperational,
} from './remoteData';

/** 默认单文件大小上限（与服务端 `ATTACHMENT_MAX_BYTES` 默认值一致，用于选择前的轻量提示）。 */
export const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;

const MIME_BY_EXT: Record<string, string> = {
  txt: 'text/plain',
  log: 'text/plain',
  md: 'text/markdown',
  markdown: 'text/markdown',
  csv: 'text/csv',
  json: 'application/json',
  xml: 'application/xml',
  yaml: 'application/yaml',
  yml: 'application/yaml',
  html: 'text/html',
  htm: 'text/html',
  css: 'text/css',
  js: 'text/javascript',
  mjs: 'text/javascript',
  ts: 'text/typescript',
  tsx: 'text/typescript',
  py: 'text/x-python',
  rs: 'text/rust',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  svg: 'image/svg+xml',
  pdf: 'application/pdf',
  zip: 'application/zip',
};

/** 按扩展名推断 MIME（浏览器未提供 `file.type` 时兜底）。 */
export function mimeFromFilename(name: string): string {
  const ext = name.split('.').pop()?.toLowerCase() ?? '';
  return MIME_BY_EXT[ext] ?? 'application/octet-stream';
}

/** 清洗文件名（与后端同口径的最小前端版本）：去除目录 / 控制字符 / 危险字符并限制长度。 */
export function sanitizeFilename(raw: string): string {
  const last = raw.replace(/\\/g, '/').split('/').filter((s) => s.trim().length > 0).pop() ?? 'file';
  const cleaned = Array.from(last)
    .filter((c) => c.charCodeAt(0) >= 0x20 && c.charCodeAt(0) !== 0x7f)
    .map((c) => (/[\p{L}\p{N}._\- ]/u.test(c) ? c : '_'))
    .join('')
    .replace(/\s+/g, '_')
    .replace(/^[.\s]+|[.\s]+$/g, '');
  const base = cleaned || 'file';
  const chars = Array.from(base);
  if (chars.length <= 80) return base;
  const dot = base.lastIndexOf('.');
  const ext = dot > 0 && base.length - dot <= 16 ? base.slice(dot) : '';
  const stemBudget = Math.max(1, 80 - ext.length);
  return `${Array.from(ext ? base.slice(0, dot) : base).slice(0, stemBudget).join('')}${ext}`.replace(/^[.\s]+|[.\s]+$/g, '') || 'file';
}

/** 选择与重试前的前端轻量校验；返回错误文案或 `null`。 */
export function validateAttachmentFile(file: File): string | null {
  if (file.size === 0) return '空文件无法上传';
  if (file.size > MAX_ATTACHMENT_BYTES) {
    return `单个附件不能超过 ${formatBytes(MAX_ATTACHMENT_BYTES)}`;
  }
  return null;
}

/** 构造本地 mock / 离线模式附件元数据（无字节，仅用于时间线展示与持久化）。 */
export function localAttachmentMeta(sessionId: string, file: File): AttachmentMeta {
  const filename = sanitizeFilename(file.name || 'file');
  return {
    id: uid('att_local'),
    session_id: sessionId,
    message_id: null,
    filename,
    mime: file.type || mimeFromFilename(filename),
    size_bytes: file.size,
    materialized_path: null,
    created_at: new Date().toISOString(),
    origin: 'local',
  };
}

/** 创建待发送附件条目（保留原始 File 供上传 / 重试）。 */
export function pendingFromFile(file: File): PendingAttachment {
  const filename = sanitizeFilename(file.name || 'file');
  return {
    key: uid('att_pending'),
    filename,
    mime: file.type || mimeFromFilename(filename),
    size_bytes: file.size,
    status: 'ready',
    file,
  };
}

/** 是否需要走远端附件上传（远端启用且未被判定为不可用；降级离线时退回仅本地元数据）。 */
export function shouldUploadAttachmentsRemote(): boolean {
  if (!isRemoteDataEnabled()) return false;
  if (!remoteApiBase()) return false;
  return remoteOperational();
}

function attachmentUrl(sessionId: string, suffix = ''): string {
  const base = remoteApiBase();
  if (!base) throw new RemoteError('未配置远端地址，无法上传附件');
  return `${base}/api/sessions/${encodeURIComponent(sessionId)}/attachments${suffix}`;
}

async function readError(response: Response): Promise<string> {
  try {
    const body = (await response.json()) as { error?: { message?: string } };
    if (body?.error?.message) return body.error.message;
  } catch {
    // 非 JSON 错误响应回退 HTTP 状态。
  }
  return `HTTP ${response.status}`;
}

function withRemoteOrigin(meta: AttachmentMeta): AttachmentMeta {
  return { ...meta, origin: 'remote' };
}

/** 上传单个附件到远端会话（`POST /api/sessions/{id}/attachments`，multipart 字段 `file`）。 */
export async function uploadAttachmentRemote(
  sessionId: string,
  file: File,
  signal?: AbortSignal,
): Promise<AttachmentMeta> {
  const url = attachmentUrl(sessionId);
  const form = new FormData();
  form.append('file', file, file.name || 'file');
  const response = await authFetch(url, {
    method: 'POST',
    headers: { ...authHeaders(url) },
    body: form,
    signal,
  });
  if (!response.ok) {
    throw new RemoteError(await readError(response), response.status);
  }
  const meta = (await response.json()) as AttachmentMeta;
  return withRemoteOrigin(meta);
}

/** 列出会话附件元数据（`GET /api/sessions/{id}/attachments`）。 */
export async function listAttachmentsRemote(sessionId: string): Promise<AttachmentMeta[]> {
  const url = attachmentUrl(sessionId);
  const response = await authFetch(url, { headers: { ...authHeaders(url) } });
  if (!response.ok) throw new RemoteError(await readError(response), response.status);
  const list = (await response.json()) as AttachmentMeta[];
  return list.map(withRemoteOrigin);
}

/** 删除会话附件（`DELETE /api/sessions/{id}/attachments/{aid}`）。 */
export async function deleteAttachmentRemote(sessionId: string, attachmentId: string): Promise<void> {
  const url = attachmentUrl(sessionId, `/${encodeURIComponent(attachmentId)}`);
  const response = await authFetch(url, { method: 'DELETE', headers: { ...authHeaders(url) } });
  if (!response.ok) throw new RemoteError(await readError(response), response.status);
}

/** 带认证头下载附件字节为 Blob（令牌放在请求头，避免出现在 URL 中）。 */
export async function fetchAttachmentBlob(
  sessionId: string,
  attachmentId: string,
  signal?: AbortSignal,
): Promise<Blob> {
  const url = attachmentUrl(sessionId, `/${encodeURIComponent(attachmentId)}/download`);
  const response = await authFetch(url, {
    method: 'GET',
    headers: { ...authHeaders(url) },
    signal,
  });
  if (!response.ok) throw new RemoteError(await readError(response), response.status);
  return response.blob();
}

/** 下载远端附件并触发浏览器保存（仅远端上传的附件可用；本地元数据不支持下载）。 */
export async function downloadAttachment(
  sessionId: string,
  attachment: AttachmentMeta,
): Promise<void> {
  if (attachment.origin === 'local') {
    throw new Error('本地演示附件仅保留元数据，不支持下载');
  }
  const blob = await fetchAttachmentBlob(sessionId, attachment.id);
  const objectUrl = URL.createObjectURL(blob);
  try {
    const link = document.createElement('a');
    link.href = objectUrl;
    link.download = attachment.filename;
    link.rel = 'noopener';
    document.body.appendChild(link);
    link.click();
    link.remove();
  } finally {
    globalThis.setTimeout(() => URL.revokeObjectURL(objectUrl), 0);
  }
}

/** 生成用户可读的上传失败提示。 */
export function attachmentErrorMessage(err: unknown): string {
  return remoteErrorMessage(err);
}
