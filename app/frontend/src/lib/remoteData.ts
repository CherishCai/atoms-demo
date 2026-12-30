/**
 * 远端数据访问层：远端模式（配置了 `AGUI_ENDPOINT` 或显式 `VITE_REMOTE_DATA=1`）下，
 * 通过 rust-backend 的 REST 接口读写项目、会话、消息、任务、文件、步骤与运行记录。
 *
 * 字段映射：后端实体与前端 `src/lib/types.ts` 的同名字段完全一致（均为 snake_case），
 * 因此响应对象可直接作为前端实体使用；仅 `AgentRole.personName` 为 camelCase（本模块不使用）。
 * 错误格式：`{"error":{"code","message"}}`（400/404/409/500），统一抛出 `RemoteError`。
 *
 * 可用性判定：`probeBackend()` 通过 `GET {base}/api/health` 探测并缓存结果（按 base + TTL），
 * 远端不可用、超时或探测失败时，调用方回退本地 mock / localStorage 并在界面提示。
 */
import type {
  CheckpointDetail,
  ExecPolicy,
  ExecPolicyResponse,
  FileArtifact,
  FileVersion,
  FileVersionMeta,
  GlobalUsage,
  Message,
  ProcessStep,
  Project,
  QuestionAnswer,
  RestoreCheckpointResponse,
  RunRecord,
  SearchResponse,
  Session,
  SessionUsage,
  Task,
  WorkspaceCheckpoint,
  WriteApproval,
  WriteApprovalPolicy,
} from './types';
import { getAPIBaseURL, getAgUiEndpoint } from './config';
import { authHeaders } from './authToken';
import { authFetch } from './auth';
import { backendRootFromEndpoint, isAbortError, raceWithAbort } from './async';

/** 远端探测结果缓存有效期（毫秒）。 */
export const PROBE_TTL_MS = 30_000;
/** 单个 REST 请求的超时时间（毫秒）。 */
export const REQUEST_TIMEOUT_MS = 8_000;

export class RemoteError extends Error {
  readonly status?: number;
  /** 显式指定是否可重试（例如响应体解析失败不是网络错误）；未设置时按状态码推断。 */
  readonly retryable?: boolean;
  constructor(message: string, status?: number, retryable?: boolean) {
    super(message);
    this.name = 'RemoteError';
    this.status = status;
    this.retryable = retryable;
  }
}

/** 取错误消息用于界面提示。 */
export function remoteErrorMessage(err: unknown): string {
  if (err instanceof Error && err.message) return err.message;
  return '未知错误';
}

/** 404：资源不存在（例如本地演示会话在远端没有对应记录），不应视作后端不可用。 */
export function isRemoteNotFound(err: unknown): boolean {
  return err instanceof RemoteError && err.status === 404;
}

/** 409：资源冲突（例如相同 id 已存在），按幂等处理，不触发回退提示。 */
export function isRemoteConflict(err: unknown): boolean {
  return err instanceof RemoteError && err.status === 409;
}

/** 取远端错误的 HTTP 状态码；非 RemoteError（例如网络错误）时返回 undefined。 */
export function remoteErrorStatus(err: unknown): number | undefined {
  return err instanceof RemoteError ? err.status : undefined;
}

/** 401：后端已启用访问控制（API_TOKEN），访问令牌缺失或无效。 */
export function isRemoteUnauthorized(err: unknown): boolean {
  return remoteErrorStatus(err) === 401;
}

/** 可重试错误：网络错误（无状态码）/ 5xx / 408 / 429；显式标记不可重试的错误除外。 */
export function isRemoteRetryableError(err: unknown): boolean {
  if (err instanceof RemoteError && err.retryable !== undefined) return err.retryable;
  const status = remoteErrorStatus(err);
  if (status === undefined) return true;
  if (status >= 500) return true;
  return status === 408 || status === 429;
}

/** 永久客户端错误：其它 4xx（不含 401 / 408 / 429），重试无意义。 */
export function isRemotePermanentClientError(err: unknown): boolean {
  const status = remoteErrorStatus(err);
  return (
    status !== undefined &&
    status >= 400 &&
    status < 500 &&
    status !== 401 &&
    !isRemoteRetryableError(err)
  );
}

/** 鉴权失败引导文案（401）。 */
export const REMOTE_AUTH_REQUIRED_MESSAGE =
  '需要访问令牌：请在「连接设置」中保存访问令牌';

/** 将 401 响应转换为统一的鉴权引导文案，避免界面出现裸 `HTTP 401`。 */
export function remoteAuthFailureMessage(input: unknown): string {
  const message = (typeof input === 'string' ? input : remoteErrorMessage(input)).trim();
  if (!message || /^HTTP\s+401$/i.test(message)) return REMOTE_AUTH_REQUIRED_MESSAGE;
  return message;
}

/** 远端业务拒绝状态码对应的统一 toast 标题。 */
export function remoteRejectedTitle(status: number): string {
  switch (status) {
    case 401:
      return '需要访问令牌';
    case 403:
      return '远端请求被拒绝';
    case 404:
      return '远端无此会话';
    case 409:
      return '会话正在运行';
    case 429:
      return '请求过于频繁';
    case 503:
      return '服务暂不可用';
    default:
      return '远端请求被拒绝';
  }
}

/** 远端流式业务拒绝的统一说明文案（401 / 429 / 503 等）。 */
export function remoteRejectedMessage(status: number): string {
  switch (status) {
    case 401:
      return REMOTE_AUTH_REQUIRED_MESSAGE;
    case 409:
      return '会话正在运行，请稍候';
    case 429:
      return '请求过于频繁，请稍后重试';
    case 503:
      return '服务暂不可用或正在关闭，请稍后重试';
    default:
      return '远端请求被拒绝';
  }
}

interface ProbeCache {
  base: string;
  ok: boolean;
  at: number;
  reason?: string;
}

let probeCache: ProbeCache | null = null;
let probeInFlight: { base: string; promise: Promise<ProbeResult> } | null = null;
let probeGeneration = 0;

/** 测试辅助：清空探测、进行中探测与降级缓存。 */
export function resetRemoteState(): void {
  probeCache = null;
  probeInFlight = null;
  probeGeneration += 1;
}

/**
 * 是否启用远端数据层。
 * - `VITE_REMOTE_DATA=0|false`：强制关闭（保持本地 mock / localStorage 行为）；
 * - `VITE_REMOTE_DATA=1|true`：显式开启（基址取 `/api/config` 的 `API_BASE_URL` 或 `VITE_API_BASE_URL`）；
 * - 未设置：配置了 `AGUI_ENDPOINT` 即自动开启，否则保持本地模式。
 */
export function isRemoteDataEnabled(): boolean {
  const flag = (import.meta.env.VITE_REMOTE_DATA as string | undefined)?.trim().toLowerCase();
  if (flag === '0' || flag === 'false') return false;
  if (flag === '1' || flag === 'true') return true;
  return getAgUiEndpoint() !== '';
}

/**
 * 远端 REST 基址（不含 `/api`，例如 `http://127.0.0.1:8080`）。
 * 优先由 `AGUI_ENDPOINT` 去掉 `/ag-ui` 后缀推导（与 `sandboxClient` 一致），
 * 否则使用运行时配置的 `API_BASE_URL`。
 */
export function remoteApiBase(): string {
  const endpoint = getAgUiEndpoint();
  if (endpoint) return backendRootFromEndpoint(endpoint);
  if (!isRemoteDataEnabled()) return '';
  // 运行时配置尚未加载时 `getAPIBaseURL()` 会回退到默认值，这里优先读取构建期环境变量。
  const fromEnv = (import.meta.env.VITE_API_BASE_URL as string | undefined) ?? '';
  const raw = (fromEnv.trim() || getAPIBaseURL()).trim();
  return backendRootFromEndpoint(raw);
}

function apiUrl(path: string): string {
  return `${remoteApiBase()}/api${path}`;
}

/** 读取最近一次探测结果（未探测或过期返回 `null`）。 */
export function cachedProbeResult(): boolean | null {
  const base = remoteApiBase();
  if (!base || !probeCache || probeCache.base !== base) return null;
  if (Date.now() - probeCache.at > PROBE_TTL_MS) return null;
  return probeCache.ok;
}

/**
 * 当前是否应走远端读写：远端已启用且未被判定为不可用。
 * 探测尚未完成（缓存为空）时先尝试远端，失败后由调用方标记降级。
 */
export function remoteOperational(): boolean {
  return isRemoteDataEnabled() && cachedProbeResult() !== false;
}

/** 标记远端不可用（降级），TTL 内不再重复发起远端请求，期间操作走本地 mock/localStorage。 */
export function markBackendDegraded(reason = '后端不可用'): void {
  const base = remoteApiBase();
  if (!base) return;
  probeCache = { base, ok: false, at: Date.now(), reason };
}

/** 最近一次探测失败的原因（未失败或已过期返回 `null`）。 */
export function cachedProbeFailure(): string | null {
  const base = remoteApiBase();
  if (!base || !probeCache || probeCache.base !== base || probeCache.ok) return null;
  if (Date.now() - probeCache.at > PROBE_TTL_MS) return null;
  return probeCache.reason ?? '后端不可用';
}

/** 统一超时保护：覆盖发起请求、读取响应头、读取响应体与解析的完整阶段。 */
async function withRequestTimeout<T>(work: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  const timer = globalThis.setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    return await work(controller.signal);
  } catch (err) {
    if (err instanceof RemoteError || err instanceof SyntaxError) throw err;
    const aborted = controller.signal.aborted || isAbortError(err);
    throw new RemoteError(
      aborted ? '请求超时' : err instanceof Error && err.message ? err.message : '网络请求失败',
    );
  } finally {
    globalThis.clearTimeout(timer);
  }
}

async function readError(response: Response, signal?: AbortSignal): Promise<string> {
  try {
    const body = (await (signal
      ? raceWithAbort(response.json(), signal)
      : response.json())) as { error?: { message?: string } };
    if (body?.error?.message) return body.error.message;
  } catch (err) {
    if (signal?.aborted) throw err;
    // 非 JSON 响应：退回 HTTP 状态描述
  }
  return `HTTP ${response.status}`;
}

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  return withRequestTimeout(async (signal) => {
    const url = apiUrl(path);
    // 仅在有请求体时声明 JSON Content-Type，避免 GET/DELETE 触发不必要的预检。
    const headers = {
      ...(init.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...authHeaders(url),
      ...(init.headers ?? {}),
    };
    const response = await raceWithAbort(
      authFetch(url, { ...init, headers, signal }),
      signal,
    );
    if (!response.ok) {
      throw new RemoteError(await readError(response, signal), response.status);
    }
    if (response.status === 204) return undefined as T;
    const text = await raceWithAbort(response.text(), signal);
    if (!text) return undefined as T;
    try {
      return JSON.parse(text) as T;
    } catch {
      // 响应解析失败不是网络错误：包装为明确不可重试的 RemoteError。
      throw new RemoteError('响应内容不是合法 JSON', undefined, false);
    }
  });
}

export interface ProbeResult {
  ok: boolean;
  reason?: string;
}

/**
 * 探测后端是否可用（`GET /api/health`）并返回失败原因。结果按 base + TTL 缓存，
 * 避免每次操作都重复探测；`force=true` 时忽略缓存重新探测。
 */
export async function probeBackendDetailed(force = false): Promise<ProbeResult> {
  const base = remoteApiBase();
  if (!base) return { ok: false, reason: '未配置远端地址' };
  if (
    !force &&
    probeCache &&
    probeCache.base === base &&
    Date.now() - probeCache.at <= PROBE_TTL_MS
  ) {
    return probeCache.ok ? { ok: true } : { ok: false, reason: probeCache.reason };
  }
  if (probeInFlight && probeInFlight.base === base) return probeInFlight.promise;
  const generation = probeGeneration;
  const promise = (async (): Promise<ProbeResult> => {
    let result: ProbeResult;
    try {
      result = await withRequestTimeout(async (signal) => {
        const url = apiUrl('/health');
        const response = await raceWithAbort(
          authFetch(url, { signal, headers: authHeaders(url) }),
          signal,
        );
        if (response.ok) {
          const body = (await raceWithAbort(response.json(), signal)) as { status?: string };
          return body?.status === 'ok'
            ? { ok: true }
            : { ok: false, reason: '健康检查返回异常状态' };
        }
        return { ok: false, reason: `健康检查失败（HTTP ${response.status}）` };
      });
    } catch (err) {
      result = { ok: false, reason: remoteErrorMessage(err) };
    }
    if (generation === probeGeneration) {
      probeCache = { base, ok: result.ok, at: Date.now(), reason: result.reason };
    }
    return result;
  })();
  probeInFlight = { base, promise };
  try {
    return await promise;
  } finally {
    if (probeInFlight?.promise === promise) probeInFlight = null;
  }
}

/** 探测后端是否可用（`GET /api/health`），结果按 base + TTL 缓存。 */
export async function probeBackend(force = false): Promise<boolean> {
  return (await probeBackendDetailed(force)).ok;
}

/** 确保远端可用：已缓存则直接返回，否则执行一次探测。 */
export async function ensureBackendAvailable(): Promise<boolean> {
  const cached = cachedProbeResult();
  if (cached !== null) return cached;
  return probeBackend();
}

// ===================== Projects =====================

export interface CreateProjectInput {
  /** 可选：沿用前端本地生成的 id，创建后本地 / 远端 id 保持一致（后端缺省时自行生成）。 */
  id?: string;
  name: string;
  description?: string;
  /** 项目规范（最多 8000 字符）。 */
  instructions?: string;
}

export function listProjects(): Promise<Project[]> {
  return request<Project[]>('/projects');
}

export function createProject(input: CreateProjectInput): Promise<Project> {
  return request<Project>('/projects', {
    method: 'POST',
    body: JSON.stringify({
      ...(input.id ? { id: input.id } : {}),
      name: input.name,
      description: input.description ?? '',
      ...(input.instructions !== undefined ? { instructions: input.instructions } : {}),
    }),
  });
}

export function updateProject(
  id: string,
  patch: Partial<Pick<Project, 'name' | 'description' | 'instructions'>>,
): Promise<Project> {
  return request<Project>(`/projects/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    body: JSON.stringify(patch),
  });
}

export function deleteProject(id: string): Promise<void> {
  return request<void>(`/projects/${encodeURIComponent(id)}`, { method: 'DELETE' });
}

// ===================== Sessions =====================

export function listSessions(projectId?: string): Promise<Session[]> {
  const query = projectId ? `?project_id=${encodeURIComponent(projectId)}` : '';
  return request<Session[]>(`/sessions${query}`);
}

export interface CreateSessionInput {
  /** 可选：沿用前端本地生成的 id（见 CreateProjectInput.id）。 */
  id?: string;
  project_id: string;
  title?: string;
}

export function createSession(input: CreateSessionInput): Promise<Session> {
  return request<Session>('/sessions', {
    method: 'POST',
    body: JSON.stringify({
      ...(input.id ? { id: input.id } : {}),
      project_id: input.project_id,
      title: input.title,
    }),
  });
}

/** 后端 `PATCH /api/sessions/{id}` 仅接受非空 title（拒绝非空 status，返回 400）。 */
export function updateSession(
  id: string,
  patch: Partial<Pick<Session, 'title'>>,
): Promise<Session> {
  return request<Session>(`/sessions/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    body: JSON.stringify(patch),
  });
}

export function deleteSession(id: string): Promise<void> {
  return request<void>(`/sessions/${encodeURIComponent(id)}`, { method: 'DELETE' });
}

export interface ForkSessionOptions {
  /** 仅复制到指定消息（含）为止。 */
  up_to_message_id?: string;
  /** 用该快照文件生成目标会话工作区文件（忽略当前文件）。 */
  from_checkpoint_id?: string;
}

/** 分叉会话：成功后返回新建的 idle 会话（标题追加「 (副本)」）。 */
export function forkSession(
  sessionId: string,
  options?: ForkSessionOptions,
): Promise<Session> {
  return request<Session>(`/sessions/${encodeURIComponent(sessionId)}/fork`, {
    method: 'POST',
    body: JSON.stringify(options ?? {}),
  });
}

// ===================== Messages =====================

export function listMessages(sessionId: string): Promise<Message[]> {
  return request<Message[]>(`/sessions/${encodeURIComponent(sessionId)}/messages`);
}

export function createMessage(
  sessionId: string,
  input: Partial<Message> & { role: Message['role']; content: string },
): Promise<Message> {
  return request<Message>(`/sessions/${encodeURIComponent(sessionId)}/messages`, {
    method: 'POST',
    body: JSON.stringify({
      role: input.role,
      agent_id: input.agent_id,
      content: input.content,
      kind: input.kind,
      task_ref: input.task_ref,
      run_ref: input.run_ref,
      question: input.question,
      assignment: input.assignment,
      tools: input.tools,
      parent_ref: input.parent_ref,
    }),
  });
}

export function deleteMessage(id: string): Promise<void> {
  return request<void>(`/messages/${encodeURIComponent(id)}`, { method: 'DELETE' });
}

// ===================== Tasks =====================

/** 回答等待中的提问卡片（唤醒后端对应的流式协作请求）。 */
export async function answerQuestion(
  messageId: string,
  answer: QuestionAnswer,
): Promise<void> {
  const payload: Record<string, unknown> = {};
  if (answer.optionId) payload.option_id = answer.optionId;
  if (answer.customText) payload.custom_text = answer.customText;
  if (answer.answers) payload.answers = answer.answers;
  if (answer.skip) payload.skip = true;
  if (answer.expired) payload.expired = true;
  await request(`/messages/${encodeURIComponent(messageId)}/answer`, {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

/** 中断远端会话正在进行的运行并立即回收状态（允许随后立即发送新消息）。 */
export async function interruptSessionRemote(id: string): Promise<void> {
  await request(`/sessions/${encodeURIComponent(id)}/interrupt`, { method: 'POST' });
}

export function listTasks(sessionId: string): Promise<Task[]> {
  return request<Task[]>(`/sessions/${encodeURIComponent(sessionId)}/tasks`);
}

export function createTask(
  sessionId: string,
  input: {
    title: string;
    description?: string;
    assignee_agent_id: Task['assignee_agent_id'];
    seq?: number;
  },
): Promise<Task> {
  return request<Task>(`/sessions/${encodeURIComponent(sessionId)}/tasks`, {
    method: 'POST',
    body: JSON.stringify({ description: '', ...input }),
  });
}

export function updateTask(
  id: string,
  patch: Partial<Pick<Task, 'title' | 'description' | 'assignee_agent_id' | 'status' | 'result'>>,
): Promise<Task> {
  return request<Task>(`/tasks/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    body: JSON.stringify(patch),
  });
}

export function deleteTask(id: string): Promise<void> {
  return request<void>(`/tasks/${encodeURIComponent(id)}`, { method: 'DELETE' });
}

// ===================== Files =====================

export { isFileContentPending } from './workspace/helpers';

export interface ListFilesOptions {
  /** 仅返回文件元数据（`content: ""`），正文按需通过 `getFile` 加载。 */
  meta?: boolean;
}

export function listFiles(sessionId: string, options?: ListFilesOptions): Promise<FileArtifact[]> {
  const query = options?.meta ? '?meta=1' : '';
  return request<FileArtifact[]>(`/sessions/${encodeURIComponent(sessionId)}/files${query}`);
}

/** 读取单个文件的完整产物（包含正文）。 */
export function getFile(fileId: string): Promise<FileArtifact> {
  return request<FileArtifact>(`/files/${encodeURIComponent(fileId)}`);
}

export function createFile(
  sessionId: string,
  input: Pick<FileArtifact, 'name' | 'path'> & Partial<FileArtifact>,
): Promise<FileArtifact> {
  return request<FileArtifact>(`/sessions/${encodeURIComponent(sessionId)}/files`, {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

export interface RenameFileInput {
  name?: string;
  path?: string;
}

/** 重命名文件（仅更新 name / path / language，不改正文与版本）。 */
export function renameFile(
  fileId: string,
  input: RenameFileInput,
): Promise<FileArtifact> {
  return request<FileArtifact>(`/files/${encodeURIComponent(fileId)}/rename`, {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

export function deleteFile(id: string): Promise<void> {
  return request<void>(`/files/${encodeURIComponent(id)}`, { method: 'DELETE' });
}

export function listFileVersions(fileId: string): Promise<FileVersionMeta[]> {
  return request<FileVersionMeta[]>(`/files/${encodeURIComponent(fileId)}/versions`);
}

export function getFileVersion(fileId: string, version: number): Promise<FileVersion> {
  return request<FileVersion>(`/files/${encodeURIComponent(fileId)}/versions/${version}`);
}

export interface RollbackFileResult {
  file: FileArtifact;
  version: FileVersionMeta;
}

export function rollbackFileVersion(fileId: string, version: number): Promise<RollbackFileResult> {
  return request<RollbackFileResult>(`/files/${encodeURIComponent(fileId)}/rollback`, {
    method: 'POST',
    body: JSON.stringify({ version }),
  });
}

export interface UpdateFileResult {
  file: FileArtifact;
  version: FileVersionMeta;
}

/** 保存代码面板的手动编辑（后端替换正文并追加 `user` 版本快照）。 */
export function updateFileContent(fileId: string, content: string): Promise<UpdateFileResult> {
  return request<UpdateFileResult>(`/files/${encodeURIComponent(fileId)}`, {
    method: 'PATCH',
    body: JSON.stringify({ content }),
  });
}

// ===================== 会话级工作区快照（checkpoint） =====================

export function listCheckpoints(sessionId: string): Promise<WorkspaceCheckpoint[]> {
  return request<WorkspaceCheckpoint[]>(`/sessions/${encodeURIComponent(sessionId)}/checkpoints`);
}

export function createCheckpoint(
  sessionId: string,
  reason?: string,
): Promise<WorkspaceCheckpoint> {
  return request<WorkspaceCheckpoint>(`/sessions/${encodeURIComponent(sessionId)}/checkpoints`, {
    method: 'POST',
    body: JSON.stringify({ reason: reason ?? '' }),
  });
}

export function getCheckpoint(
  sessionId: string,
  checkpointId: string,
): Promise<CheckpointDetail> {
  return request<CheckpointDetail>(
    `/sessions/${encodeURIComponent(sessionId)}/checkpoints/${encodeURIComponent(checkpointId)}`,
  );
}

export function restoreCheckpoint(
  sessionId: string,
  checkpointId: string,
  options?: { prune_extra?: boolean },
): Promise<RestoreCheckpointResponse> {
  return request<RestoreCheckpointResponse>(
    `/sessions/${encodeURIComponent(sessionId)}/checkpoints/${encodeURIComponent(checkpointId)}/restore`,
    {
      method: 'POST',
      body: JSON.stringify({ prune_extra: options?.prune_extra ?? true }),
    },
  );
}

export function deleteCheckpoint(sessionId: string, checkpointId: string): Promise<void> {
  return request<void>(
    `/sessions/${encodeURIComponent(sessionId)}/checkpoints/${encodeURIComponent(checkpointId)}`,
    { method: 'DELETE' },
  );
}

// ===================== Agent 写文件前审批 =====================

export interface WritePolicyResponse {
  session_id: string;
  policy: WriteApprovalPolicy;
}

export function getWritePolicy(sessionId: string): Promise<WritePolicyResponse> {
  return request<WritePolicyResponse>(`/sessions/${encodeURIComponent(sessionId)}/write-policy`);
}

export function setWritePolicy(
  sessionId: string,
  policy: WriteApprovalPolicy,
): Promise<WritePolicyResponse> {
  return request<WritePolicyResponse>(`/sessions/${encodeURIComponent(sessionId)}/write-policy`, {
    method: 'PUT',
    body: JSON.stringify({ policy }),
  });
}

// ===================== 会话命令执行审批策略 =====================

export function getExecPolicy(sessionId: string): Promise<ExecPolicyResponse> {
  return request<ExecPolicyResponse>(`/sessions/${encodeURIComponent(sessionId)}/exec-policy`);
}

export function setExecPolicy(
  sessionId: string,
  policy: ExecPolicy,
): Promise<ExecPolicyResponse> {
  return request<ExecPolicyResponse>(`/sessions/${encodeURIComponent(sessionId)}/exec-policy`, {
    method: 'PUT',
    body: JSON.stringify({ policy }),
  });
}

export function listWriteApprovals(
  sessionId: string,
  status?: string,
): Promise<WriteApproval[]> {
  const query = status ? `?status=${encodeURIComponent(status)}` : '';
  return request<WriteApproval[]>(
    `/sessions/${encodeURIComponent(sessionId)}/approvals${query}`,
  );
}

export function listAllWriteApprovals(
  status?: string,
  limit = 50,
): Promise<WriteApproval[]> {
  const params = new URLSearchParams();
  if (status) params.set('status', status);
  params.set('limit', String(limit));
  return request<WriteApproval[]>(`/approvals?${params.toString()}`);
}

export function getWriteApproval(approvalId: string): Promise<WriteApproval> {
  return request<WriteApproval>(`/approvals/${encodeURIComponent(approvalId)}`);
}

export function decideWriteApproval(
  approvalId: string,
  decision: 'approve' | 'reject',
  reason?: string,
): Promise<WriteApproval> {
  return request<WriteApproval>(`/approvals/${encodeURIComponent(approvalId)}`, {
    method: 'POST',
    body: JSON.stringify({ decision, ...(reason ? { reason } : {}) }),
  });
}

// ===================== 模型用量统计 =====================

/** 读取单个会话的模型用量汇总（总计 + 按角色 / 模型明细）。 */
export function getSessionUsage(sessionId: string): Promise<SessionUsage> {
  return request<SessionUsage>(`/sessions/${encodeURIComponent(sessionId)}/usage`);
}

/** 读取全局模型用量汇总（总计 + 按角色明细 + 会话 Top 列表）。 */
export function getGlobalUsage(): Promise<GlobalUsage> {
  return request<GlobalUsage>('/usage');
}

// ===================== 跨会话搜索 =====================

/** 跨会话搜索消息与工作区文件正文；`q` 为空由后端返回 400。 */
export function searchWorkspace(q: string, limit?: number): Promise<SearchResponse> {
  const params = new URLSearchParams();
  params.set('q', q);
  if (limit !== undefined) params.set('limit', String(limit));
  return request<SearchResponse>(`/search?${params.toString()}`);
}

// ===================== Process steps =====================

export function listSteps(sessionId: string): Promise<ProcessStep[]> {
  return request<ProcessStep[]>(`/sessions/${encodeURIComponent(sessionId)}/steps`);
}

// ===================== 平台系统配置：Agent 系统提示词 =====================

export interface AgentPromptEntry {
  id: string;
  name: string;
  role: string;
  description: string;
  default_prompt: string;
  prompt: string;
  customized: boolean;
  updated_at: string | null;
}

export function listAgentPrompts(): Promise<AgentPromptEntry[]> {
  return request<AgentPromptEntry[]>('/settings/agent-prompts');
}

export function updateAgentPrompt(id: string, prompt: string): Promise<AgentPromptEntry> {
  return request<AgentPromptEntry>(`/settings/agent-prompts/${encodeURIComponent(id)}`, {
    method: 'PUT',
    body: JSON.stringify({ prompt }),
  });
}

export function resetAgentPrompt(id: string): Promise<AgentPromptEntry> {
  return request<AgentPromptEntry>(`/settings/agent-prompts/${encodeURIComponent(id)}`, {
    method: 'DELETE',
  });
}

// ===================== Sandbox runs =====================

export function listRuns(sessionId: string): Promise<RunRecord[]> {
  return request<RunRecord[]>(`/sessions/${encodeURIComponent(sessionId)}/runs`);
}

export interface RemoteSessionData {
  messages: Message[];
  tasks: Task[];
  files: FileArtifact[];
  steps: ProcessStep[];
  runs: RunRecord[];
}

/** 一次性拉取会话的全部子数据（消息 / 任务 / 文件 / 步骤 / 运行记录），用于刷新后恢复。 */
export async function fetchSessionData(sessionId: string): Promise<RemoteSessionData> {
  // 并发拉取；messages 失败直接向上抛出。其它子资源只有 404（资源不存在）视为空列表，
  // 500 等服务端故障必须抛出，避免把后端异常静默掩盖成空数据。
  const [messagesRes, tasksRes, filesRes, stepsRes, runsRes] = await Promise.allSettled([
    listMessages(sessionId),
    listTasks(sessionId),
    listFiles(sessionId, { meta: true }),
    listSteps(sessionId),
    listRuns(sessionId),
  ]);
  if (messagesRes.status === 'rejected') throw messagesRes.reason;
  const pick = <T>(res: PromiseSettledResult<T[]>): T[] => {
    if (res.status === 'fulfilled') return res.value;
    if (isRemoteNotFound(res.reason)) return [];
    throw res.reason;
  };
  return {
    messages: messagesRes.value,
    tasks: pick(tasksRes),
    files: pick(filesRes),
    steps: pick(stepsRes),
    runs: pick(runsRes),
  };
}

/** 供调试 / 测试读取当前生效的配置来源（不触发网络请求）。 */
export function remoteDataStatus(): {
  enabled: boolean;
  base: string;
  available: boolean | null;
} {
  return {
    enabled: isRemoteDataEnabled(),
    base: remoteApiBase(),
    available: cachedProbeResult(),
  };
}
