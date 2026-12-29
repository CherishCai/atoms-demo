import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  answerQuestion,
  createProject,
  createSession,
  deleteProject,
  deleteSession,
  fetchSessionData,
  forkSession,
  getExecPolicy,
  getFile,
  getGlobalUsage,
  getSessionUsage,
  interruptSessionRemote,
  isFileContentPending,
  isRemoteConflict,
  listFiles,
  isRemoteDataEnabled,
  isRemoteNotFound,
  isRemotePermanentClientError,
  isRemoteRetryableError,
  isRemoteUnauthorized,
  listAgentPrompts,
  listProjects,
  listSessions,
  markBackendDegraded,
  probeBackend,
  probeBackendDetailed,
  remoteApiBase,
  remoteErrorMessage,
  remoteOperational,
  RemoteError,
  REQUEST_TIMEOUT_MS,
  resetAgentPrompt,
  renameFile,
  resetRemoteState,
  searchWorkspace,
  setExecPolicy,
  updateAgentPrompt,
  updateProject,
  updateSession,
} from '@/lib/remoteData';
import type { Project, Session } from '@/lib/types';

const ENDPOINT = 'http://127.0.0.1:8080/api/ag-ui';
const BASE = 'http://127.0.0.1:8080';

const ts = '2026-01-01T00:00:00.000Z';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function project(overrides: Partial<Project> = {}): Project {
  return {
    id: 'prj_remote',
    name: '远端项目',
    description: '来自后端',
    instructions: '',
    created_at: ts,
    updated_at: ts,
    ...overrides,
  };
}

function session(overrides: Partial<Session> = {}): Session {
  return {
    id: 'ses_remote',
    project_id: 'prj_remote',
    title: '远端会话',
    status: 'done',
    created_at: ts,
    updated_at: ts,
    ...overrides,
  };
}

function fetchCalls(spy: ReturnType<typeof vi.spyOn>): Array<{ url: string; init?: RequestInit }> {
  return (spy.mock.calls as Array<[string, RequestInit?]>).map(([url, init]) => ({ url, init }));
}

describe('remoteData switches and base url', () => {
  beforeEach(() => {
    resetRemoteState();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    resetRemoteState();
  });

  it('stays disabled by default and enables itself when AGUI_ENDPOINT is configured', () => {
    expect(isRemoteDataEnabled()).toBe(false);
    expect(remoteApiBase()).toBe('');

    vi.stubEnv('VITE_AGUI_ENDPOINT', ENDPOINT);
    expect(isRemoteDataEnabled()).toBe(true);
    // `/ag-ui` suffix is stripped to get the REST base (same as sandboxClient).
    expect(remoteApiBase()).toBe(BASE);
  });

  it('lets VITE_REMOTE_DATA force the switch off or on', () => {
    vi.stubEnv('VITE_AGUI_ENDPOINT', ENDPOINT);
    vi.stubEnv('VITE_REMOTE_DATA', '0');
    expect(isRemoteDataEnabled()).toBe(false);

    vi.stubEnv('VITE_AGUI_ENDPOINT', '');
    vi.stubEnv('VITE_REMOTE_DATA', '1');
    vi.stubEnv('VITE_API_BASE_URL', BASE);
    expect(isRemoteDataEnabled()).toBe(true);
    expect(remoteApiBase()).toBe(BASE);
  });
});

describe('remoteData health probe', () => {
  beforeEach(() => {
    resetRemoteState();
    vi.stubEnv('VITE_AGUI_ENDPOINT', ENDPOINT);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    resetRemoteState();
  });

  it('probes /api/health once and caches the result', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(jsonResponse({ status: 'ok', service: 'multiagent-backend' }));

    expect(await probeBackend()).toBe(true);
    expect(await probeBackend()).toBe(true);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(fetchCalls(fetchSpy)[0].url).toBe(`${BASE}/api/health`);
    expect(remoteOperational()).toBe(true);
  });

  it('caches failures with a readable reason and skips further requests while degraded', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(jsonResponse({ error: { code: 'internal_error', message: 'db down' } }, 500));

    const result = await probeBackendDetailed();
    expect(result.ok).toBe(false);
    expect(result.reason).toContain('HTTP 500');
    expect(await probeBackend()).toBe(false);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(remoteOperational()).toBe(false);

    // force=true bypasses the cache and recovers when the backend is back.
    fetchSpy.mockResolvedValue(jsonResponse({ status: 'ok' }));
    expect(await probeBackend(true)).toBe(true);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it('treats a network error as unavailable', async () => {
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new TypeError('Failed to fetch'));
    const result = await probeBackendDetailed();
    expect(result.ok).toBe(false);
    expect(result.reason).toBe('Failed to fetch');
  });

  it('marks the backend degraded without another network call', async () => {
    vi.stubEnv('VITE_AGUI_ENDPOINT', ENDPOINT);
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    markBackendDegraded('连接被拒绝');
    expect(remoteOperational()).toBe(false);
    const result = await probeBackendDetailed();
    expect(result.ok).toBe(false);
    expect(result.reason).toBe('连接被拒绝');
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('dedupes concurrent in-flight health probes', async () => {
    let resolveFetch: ((response: Response) => void) | undefined;
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(
      () =>
        new Promise<Response>((resolve) => {
          resolveFetch = resolve;
        }),
    );
    const first = probeBackendDetailed();
    const second = probeBackendDetailed();
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    resolveFetch?.(jsonResponse({ status: 'ok' }));
    await expect(Promise.all([first, second])).resolves.toEqual([{ ok: true }, { ok: true }]);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });
});

describe('remoteData REST mapping', () => {
  beforeEach(() => {
    resetRemoteState();
    vi.stubEnv('VITE_AGUI_ENDPOINT', ENDPOINT);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    resetRemoteState();
  });

  it('lists projects and sessions with snake_case fields passed through', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(jsonResponse([project()]))
      .mockResolvedValueOnce(jsonResponse([session()]));

    const projects = await listProjects();
    expect(projects[0]).toMatchObject({ id: 'prj_remote', description: '来自后端' });
    const sessions = await listSessions('prj_remote');
    expect(sessions[0]).toMatchObject({ project_id: 'prj_remote', status: 'done' });

    const calls = fetchCalls(fetchSpy);
    expect(calls[0].url).toBe(`${BASE}/api/projects`);
    expect(calls[1].url).toBe(`${BASE}/api/sessions?project_id=prj_remote`);
  });

  it('sets JSON Content-Type only when the request carries a body', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(jsonResponse([]))
      .mockResolvedValueOnce(jsonResponse(project({ id: 'prj_body' }), 201))
      .mockResolvedValueOnce(new Response(null, { status: 204 }));

    await listProjects();
    await createProject({ id: 'prj_body', name: '带请求体' });
    await deleteProject('prj_body');

    const calls = fetchCalls(fetchSpy);
    expect(calls[0].init?.headers).not.toHaveProperty('Content-Type');
    expect(calls[1].init?.headers).toMatchObject({ 'Content-Type': 'application/json' });
    expect(calls[2].init?.headers).not.toHaveProperty('Content-Type');
  });

  it('wraps invalid JSON responses in a readable non-retryable RemoteError', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('<html>oops</html>', { status: 200 }));
    let caught: unknown;
    try {
      await listProjects();
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(RemoteError);
    expect(caught).toMatchObject({
      name: 'RemoteError',
      message: '响应内容不是合法 JSON',
    });
    expect(isRemoteRetryableError(caught)).toBe(false);
    expect(isRemotePermanentClientError(caught)).toBe(false);
  });

  it('creates projects and sessions carrying the caller-generated id', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(jsonResponse(project({ id: 'prj_local' }), 201))
      .mockResolvedValueOnce(jsonResponse(session({ id: 'ses_local', project_id: 'prj_local' }), 201));

    const created = await createProject({ id: 'prj_local', name: '本地 id 项目', description: 'd' });
    expect(created.id).toBe('prj_local');
    const createdSession = await createSession({ id: 'ses_local', project_id: 'prj_local', title: '会话' });
    expect(createdSession.id).toBe('ses_local');

    const calls = fetchCalls(fetchSpy);
    expect(calls[0].init?.method).toBe('POST');
    expect(JSON.parse(String(calls[0].init?.body))).toEqual({
      id: 'prj_local',
      name: '本地 id 项目',
      description: 'd',
    });
    expect(JSON.parse(String(calls[1].init?.body))).toEqual({
      id: 'ses_local',
      project_id: 'prj_local',
      title: '会话',
    });
  });

  it('lists, updates and resets agent prompts via settings endpoints', async () => {
    const entry = {
      id: 'lead',
      name: '主控调度',
      role: 'Lead Orchestrator',
      description: '主控',
      default_prompt: '默认提示词',
      prompt: '自定义提示词',
      customized: true,
      updated_at: ts,
    };
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(jsonResponse([entry]))
      .mockResolvedValueOnce(jsonResponse(entry))
      .mockResolvedValueOnce(jsonResponse({ ...entry, prompt: '默认提示词', customized: false, updated_at: null }));

    expect(await listAgentPrompts()).toEqual([entry]);
    expect((await updateAgentPrompt('lead', '自定义提示词')).prompt).toBe('自定义提示词');
    expect((await resetAgentPrompt('lead')).customized).toBe(false);

    const calls = fetchCalls(fetchSpy);
    expect(calls[0].url).toBe(`${BASE}/api/settings/agent-prompts`);
    expect(calls[0].init?.method).toBeUndefined();
    expect(calls[1].url).toBe(`${BASE}/api/settings/agent-prompts/lead`);
    expect(calls[1].init?.method).toBe('PUT');
    expect(JSON.parse(String(calls[1].init?.body))).toEqual({ prompt: '自定义提示词' });
    expect(calls[2].url).toBe(`${BASE}/api/settings/agent-prompts/lead`);
    expect(calls[2].init?.method).toBe('DELETE');
  });

  it('posts interrupt requests for running sessions', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(null, { status: 204 }));

    await interruptSessionRemote('ses_running');

    const calls = fetchCalls(fetchSpy);
    expect(calls[0].url).toBe(`${BASE}/api/sessions/ses_running/interrupt`);
    expect(calls[0].init?.method).toBe('POST');
  });

  it('posts question answers with snake_case fields', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(jsonResponse({ ok: true }))
      .mockResolvedValueOnce(jsonResponse({ ok: true }))
      .mockResolvedValueOnce(jsonResponse({ ok: true }));

    await answerQuestion('msg_q1', { optionId: 'opt_prototype' });
    await answerQuestion('msg_q2', { customText: '只做后端接口' });
    await answerQuestion('msg_q3', { skip: true });

    const calls = fetchCalls(fetchSpy);
    expect(calls[0].url).toBe(`${BASE}/api/messages/msg_q1/answer`);
    expect(calls[0].init?.method).toBe('POST');
    expect(JSON.parse(String(calls[0].init?.body))).toEqual({ option_id: 'opt_prototype' });
    expect(calls[1].url).toBe(`${BASE}/api/messages/msg_q2/answer`);
    expect(JSON.parse(String(calls[1].init?.body))).toEqual({ custom_text: '只做后端接口' });
    expect(calls[2].url).toBe(`${BASE}/api/messages/msg_q3/answer`);
    expect(JSON.parse(String(calls[2].init?.body))).toEqual({ skip: true });
  });

  it('sends multi-question answers array', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(jsonResponse({ ok: true }));
    await answerQuestion('msg_q_multi', {
      answers: [{ question_id: 'q1', selected_option_ids: ['opt_1'], custom_text: null }],
    });
    const calls = fetchCalls(fetchSpy);
    expect(JSON.parse(String(calls[0].init?.body))).toEqual({
      answers: [{ question_id: 'q1', selected_option_ids: ['opt_1'], custom_text: null }],
    });
  });

  it('sends PATCH and DELETE for projects and sessions', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(jsonResponse(project({ name: '新名称' })))
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(jsonResponse(session({ title: '新标题', status: 'running' })))
      .mockResolvedValueOnce(new Response(null, { status: 204 }));

    expect((await updateProject('prj_remote', { name: '新名称' })).name).toBe('新名称');
    await deleteProject('prj_remote');
    expect((await updateSession('ses_remote', { title: '新标题', status: 'running' })).title).toBe('新标题');
    await deleteSession('ses_remote');

    const calls = fetchCalls(fetchSpy);
    expect(calls[0].url).toBe(`${BASE}/api/projects/prj_remote`);
    expect(calls[0].init?.method).toBe('PATCH');
    expect(calls[1].url).toBe(`${BASE}/api/projects/prj_remote`);
    expect(calls[1].init?.method).toBe('DELETE');
    expect(calls[2].url).toBe(`${BASE}/api/sessions/ses_remote`);
    expect(calls[2].init?.method).toBe('PATCH');
    expect(calls[3].url).toBe(`${BASE}/api/sessions/ses_remote`);
    expect(calls[3].init?.method).toBe('DELETE');
  });

  it('fetches the full session detail in one call', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url.endsWith('/messages')) return jsonResponse([{ id: 'msg_1', session_id: 'ses_remote', seq: 1, role: 'user', content: 'hi', status: 'done', created_at: ts }]);
      if (url.endsWith('/tasks')) return jsonResponse([]);
      if (url.includes('/files')) return jsonResponse([]);
      if (url.endsWith('/steps')) return jsonResponse([]);
      if (url.endsWith('/runs')) return jsonResponse([]);
      return jsonResponse({}, 404);
    });

    const data = await fetchSessionData('ses_remote');
    expect(data.messages).toHaveLength(1);
    expect(data.tasks).toEqual([]);
    expect(data.files).toEqual([]);
    expect(data.steps).toEqual([]);
    expect(data.runs).toEqual([]);
    const urls = fetchCalls(fetchSpy).map((c) => c.url).sort();
    expect(urls).toEqual(
      [
        `${BASE}/api/sessions/ses_remote/messages`,
        `${BASE}/api/sessions/ses_remote/tasks`,
        `${BASE}/api/sessions/ses_remote/files?meta=1`,
        `${BASE}/api/sessions/ses_remote/steps`,
        `${BASE}/api/sessions/ses_remote/runs`,
      ].sort(),
    );
  });

  it('supports meta-only file listing and fetches a full file by id', async () => {
    const metaFile = {
      id: 'fil_meta_1',
      session_id: 'ses_remote',
      name: 'a.md',
      path: 'docs/a.md',
      language: 'markdown',
      size_bytes: 12,
      summary: 'meta',
      content: '',
      status: 'done',
      created_at: ts,
    };
    const fullFile = { ...metaFile, content: '# 完整正文\n' };
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(jsonResponse([metaFile]))
      .mockResolvedValueOnce(jsonResponse(fullFile))
      .mockResolvedValueOnce(jsonResponse([fullFile]));

    const metaFiles = await listFiles('ses_remote', { meta: true });
    expect(metaFiles).toEqual([metaFile]);
    expect(isFileContentPending(metaFiles[0])).toBe(true);

    const loaded = await getFile('fil_meta_1');
    expect(loaded.content).toBe('# 完整正文\n');

    const plainFiles = await listFiles('ses_remote');
    expect(plainFiles[0].content).toBe('# 完整正文\n');

    const calls = fetchCalls(fetchSpy);
    expect(calls[0].url).toBe(`${BASE}/api/sessions/ses_remote/files?meta=1`);
    expect(calls[0].init?.method).toBeUndefined();
    expect(calls[1].url).toBe(`${BASE}/api/files/fil_meta_1`);
    expect(calls[1].init?.method).toBeUndefined();
    expect(calls[2].url).toBe(`${BASE}/api/sessions/ses_remote/files`);
  });

  it('classifies pending file content only for non-streaming files with declared non-zero size', () => {
    expect(isFileContentPending({ status: 'done', size_bytes: 10, content: '' })).toBe(true);
    expect(isFileContentPending({ status: undefined, size_bytes: 10, content: '' })).toBe(true);
    expect(isFileContentPending({ status: 'streaming', size_bytes: 10, content: '' })).toBe(false);
    expect(isFileContentPending({ status: 'done', size_bytes: 0, content: '' })).toBe(false);
    expect(isFileContentPending({ status: 'done', size_bytes: 10, content: 'x' })).toBe(false);
  });

  it('maps non-2xx responses to RemoteError with the backend message', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
      jsonResponse({ error: { code: 'not_found', message: 'session x not found' } }, 404),
    );
    let caught: unknown;
    try {
      await listSessions();
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(RemoteError);
    expect(caught).toMatchObject({
      name: 'RemoteError',
      status: 404,
      message: 'session x not found',
    });
    expect(isRemoteNotFound(caught)).toBe(true);
    expect(isRemoteConflict(caught)).toBe(false);
    expect(remoteErrorMessage(caught)).toBe('session x not found');
  });

  it('falls back to the HTTP status when the error body is not JSON', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('oops', { status: 502 }));
    await expect(listProjects()).rejects.toMatchObject({ status: 502, message: 'HTTP 502' });
  });

  it('wraps network failures as RemoteError', async () => {
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new TypeError('Failed to fetch'));
    await expect(listProjects()).rejects.toBeInstanceOf(RemoteError);
  });

  it('times out when reading the response body stalls after headers arrive', async () => {
    vi.useFakeTimers();
    try {
      vi.spyOn(globalThis, 'fetch').mockResolvedValue(
        new Response(new ReadableStream<Uint8Array>({ start() {} }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      );
      const pending = listProjects();
      const assertion = expect(pending).rejects.toMatchObject({ message: '请求超时' });
      await vi.advanceTimersByTimeAsync(REQUEST_TIMEOUT_MS + 10);
      await assertion;
    } finally {
      vi.useRealTimers();
    }
  });

  it('rejects when a non-message sub-resource fails with a server error (does not mask 500 as empty)', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url.endsWith('/messages')) {
        return jsonResponse([{ id: 'msg_1', session_id: 'ses_remote', seq: 1, role: 'user', content: 'hi', status: 'done', created_at: ts }]);
      }
      if (url.endsWith('/tasks')) {
        return jsonResponse({ error: { code: 'internal_error', message: 'tasks down' } }, 500);
      }
      if (url.includes('/files')) return jsonResponse([{ id: 'fil_1', session_id: 'ses_remote', name: 'a.md', path: 'docs/a.md', language: 'markdown', size_bytes: 1, summary: '', content: '', created_at: ts }]);
      if (url.endsWith('/steps')) return jsonResponse([]);
      if (url.endsWith('/runs')) return jsonResponse([]);
      return jsonResponse({}, 404);
    });

    await expect(fetchSessionData('ses_remote')).rejects.toMatchObject({ message: 'tasks down' });
  });

  it('treats a 404 sub-resource as empty while keeping other data', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url.endsWith('/messages')) {
        return jsonResponse([{ id: 'msg_1', session_id: 'ses_remote', seq: 1, role: 'user', content: 'hi', status: 'done', created_at: ts }]);
      }
      if (url.endsWith('/tasks')) {
        return jsonResponse({ error: { code: 'not_found', message: 'no tasks' } }, 404);
      }
      if (url.includes('/files')) return jsonResponse([{ id: 'fil_1', session_id: 'ses_remote', name: 'a.md', path: 'docs/a.md', language: 'markdown', size_bytes: 1, summary: '', content: '', created_at: ts }]);
      if (url.endsWith('/steps')) return jsonResponse([]);
      if (url.endsWith('/runs')) return jsonResponse([]);
      return jsonResponse({}, 404);
    });

    const data = await fetchSessionData('ses_remote');
    expect(data.messages).toHaveLength(1);
    expect(data.tasks).toEqual([]);
    expect(data.files).toHaveLength(1);
    expect(data.steps).toEqual([]);
    expect(data.runs).toEqual([]);
  });

  it('still rejects when the messages sub-resource fails', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url.endsWith('/messages')) {
        return jsonResponse({ error: { code: 'internal_error', message: 'db down' } }, 500);
      }
      return jsonResponse([]);
    });
    await expect(fetchSessionData('ses_remote')).rejects.toMatchObject({ message: 'db down' });
  });

  it('flags conflicts separately from not-found', () => {
    expect(isRemoteConflict(new RemoteError('exists', 409))).toBe(true);
    expect(isRemoteNotFound(new RemoteError('exists', 409))).toBe(false);
    expect(isRemoteConflict(new Error('plain'))).toBe(false);
  });

  it('classifies retryable, auth and permanent client errors', () => {
    expect(isRemoteUnauthorized(new RemoteError('bad token', 401))).toBe(true);
    expect(isRemoteUnauthorized(new Error('network'))).toBe(false);

    expect(isRemoteRetryableError(new Error('network'))).toBe(true);
    expect(isRemoteRetryableError(new RemoteError('boom', 502))).toBe(true);
    expect(isRemoteRetryableError(new RemoteError('timeout', 408))).toBe(true);
    expect(isRemoteRetryableError(new RemoteError('limited', 429))).toBe(true);
    expect(isRemoteRetryableError(new RemoteError('bad request', 400))).toBe(false);

    expect(isRemotePermanentClientError(new RemoteError('bad request', 400))).toBe(true);
    expect(isRemotePermanentClientError(new RemoteError('forbidden', 403))).toBe(true);
    expect(isRemotePermanentClientError(new RemoteError('invalid', 422))).toBe(true);
    expect(isRemotePermanentClientError(new RemoteError('unauthorized', 401))).toBe(false);
    expect(isRemotePermanentClientError(new RemoteError('limited', 429))).toBe(false);
    expect(isRemotePermanentClientError(new Error('network'))).toBe(false);
  });
});

describe('remoteData Task 6 endpoints', () => {
  const ENDPOINT = 'http://127.0.0.1:8080/api/ag-ui';
  const ts = '2026-01-01T00:00:00.000Z';

  beforeEach(() => {
    resetRemoteState();
    vi.stubEnv('VITE_AGUI_ENDPOINT', ENDPOINT);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    resetRemoteState();
  });

  it('sends instructions when creating / updating projects', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(jsonResponse(project({ instructions: '规范' }), 201))
      .mockResolvedValueOnce(jsonResponse(project({ instructions: '新规范' })));

    await createProject({ name: '项目', description: '说明', instructions: '规范' });
    await updateProject('prj_remote', { instructions: '新规范' });

    const calls = fetchCalls(fetchSpy);
    expect(JSON.parse(String(calls[0].init?.body))).toEqual({
      name: '项目',
      description: '说明',
      instructions: '规范',
    });
    expect(calls[1].url).toBe(`${BASE}/api/projects/prj_remote`);
    expect(calls[1].init?.method).toBe('PATCH');
    expect(JSON.parse(String(calls[1].init?.body))).toEqual({ instructions: '新规范' });
  });

  it('renames files via POST /api/files/{id}/rename', async () => {
    const renamed = {
      id: 'fil_1',
      session_id: 'ses_remote',
      name: 'b.md',
      path: 'docs/b.md',
      language: 'markdown',
      size_bytes: 3,
      summary: '',
      content: '# b',
      created_at: ts,
    };
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(jsonResponse(renamed));

    const result = await renameFile('fil_1', { path: 'docs/b.md' });
    expect(result.path).toBe('docs/b.md');
    const calls = fetchCalls(fetchSpy);
    expect(calls[0].url).toBe(`${BASE}/api/files/fil_1/rename`);
    expect(calls[0].init?.method).toBe('POST');
    expect(JSON.parse(String(calls[0].init?.body))).toEqual({ path: 'docs/b.md' });
  });

  it('forks a session with optional cutoff / checkpoint options', async () => {
    const forked = session({ id: 'ses_fork', title: '副本' });
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(jsonResponse(forked, 201))
      .mockResolvedValueOnce(jsonResponse(forked, 201));

    const byMessage = await forkSession('ses_remote', { up_to_message_id: 'msg_1' });
    expect(byMessage.id).toBe('ses_fork');
    await forkSession('ses_remote');
    const calls = fetchCalls(fetchSpy);
    expect(calls[0].url).toBe(`${BASE}/api/sessions/ses_remote/fork`);
    expect(calls[0].init?.method).toBe('POST');
    expect(JSON.parse(String(calls[0].init?.body))).toEqual({ up_to_message_id: 'msg_1' });
    expect(JSON.parse(String(calls[1].init?.body))).toEqual({});
  });

  it('reads exec policy and updates it with PUT', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(jsonResponse({ session_id: 'ses_remote', policy: 'auto' }))
      .mockResolvedValueOnce(jsonResponse({ session_id: 'ses_remote', policy: 'ask' }));

    await expect(getExecPolicy('ses_remote')).resolves.toEqual({
      session_id: 'ses_remote',
      policy: 'auto',
    });
    await expect(setExecPolicy('ses_remote', 'ask')).resolves.toEqual({
      session_id: 'ses_remote',
      policy: 'ask',
    });
    const calls = fetchCalls(fetchSpy);
    expect(calls[0].url).toBe(`${BASE}/api/sessions/ses_remote/exec-policy`);
    expect(calls[1].init?.method).toBe('PUT');
    expect(JSON.parse(String(calls[1].init?.body))).toEqual({ policy: 'ask' });
  });

  it('loads session and global usage summaries', async () => {
    const usage = {
      session_id: 'ses_remote',
      prompt_tokens: 100,
      completion_tokens: 50,
      total_tokens: 150,
      cost: 0.0123,
      calls: 3,
      by_role: [
        {
          role: 'lead',
          model: 'm',
          prompt_tokens: 100,
          completion_tokens: 50,
          total_tokens: 150,
          cost: 0.0123,
          calls: 3,
        },
      ],
    };
    const global = {
      prompt_tokens: 200,
      completion_tokens: 100,
      total_tokens: 300,
      cost: 0.0246,
      calls: 5,
      by_role: usage.by_role,
      sessions: [
        {
          session_id: 'ses_remote',
          title: '远端会话',
          prompt_tokens: 100,
          completion_tokens: 50,
          total_tokens: 150,
          cost: 0.0123,
          calls: 3,
        },
      ],
    };
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(jsonResponse(usage))
      .mockResolvedValueOnce(jsonResponse(global));

    expect((await getSessionUsage('ses_remote')).total_tokens).toBe(150);
    expect((await getGlobalUsage()).sessions).toHaveLength(1);
    const calls = fetchCalls(fetchSpy);
    expect(calls[0].url).toBe(`${BASE}/api/sessions/ses_remote/usage`);
    expect(calls[1].url).toBe(`${BASE}/api/usage`);
  });

  it('searches workspace with encoded query and optional limit', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(
        jsonResponse({
          query: 'a b',
          messages: [],
          files: [],
        }),
      );

    const result = await searchWorkspace('a b', 15);
    expect(result.query).toBe('a b');
    const calls = fetchCalls(fetchSpy);
    expect(calls[0].url).toBe(`${BASE}/api/search?q=a+b&limit=15`);
  });
});
