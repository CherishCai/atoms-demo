import { describe, expect, it } from 'vitest';
import { reducer } from '@/lib/workspace/reducer';
import { MAX_LOCAL_FILE_VERSIONS } from '@/lib/workspace/events';
import { baseState, fileFixture as file } from '../helpers/workspace';
import type {
  FileVersion,
  Message,
  ProcessStep,
  Project,
  RunRecord,
  Session,
  Task,
} from '@/lib/types';

const ts = '2026-01-01T00:00:00.000Z';

function project(id: string, overrides: Partial<Project> = {}): Project {
  return {
    id,
    name: `项目 ${id}`,
    description: '',
    instructions: '',
    created_at: ts,
    updated_at: ts,
    ...overrides,
  };
}

function session(id: string, projectId: string, overrides: Partial<Session> = {}): Session {
  return {
    id,
    project_id: projectId,
    title: `会话 ${id}`,
    status: 'done',
    created_at: ts,
    updated_at: ts,
    ...overrides,
  };
}

function message(id: string, sessionId: string, seq: number, overrides: Partial<Message> = {}): Message {
  return {
    id,
    session_id: sessionId,
    seq,
    role: 'agent',
    content: '',
    status: 'done',
    created_at: ts,
    ...overrides,
  };
}

function task(id: string, sessionId: string, seq: number, updatedAt: string, overrides: Partial<Task> = {}): Task {
  return {
    id,
    session_id: sessionId,
    seq,
    title: `任务 ${id}`,
    description: '',
    assignee_agent_id: 'coder',
    status: 'pending',
    created_at: ts,
    updated_at: updatedAt,
    ...overrides,
  };
}

function step(id: string, sessionId: string, seq: number, updatedAt: string, overrides: Partial<ProcessStep> = {}): ProcessStep {
  return {
    id,
    session_id: sessionId,
    seq,
    key: 'decompose',
    title: `步骤 ${id}`,
    detail: '',
    agent_id: 'lead',
    status: 'pending',
    created_at: ts,
    updated_at: updatedAt,
    ...overrides,
  };
}

function run(id: string, sessionId: string, overrides: Partial<RunRecord> = {}): RunRecord {
  return {
    id,
    session_id: sessionId,
    command: 'echo hi',
    status: 'success',
    output: '',
    exit_code: 0,
    runtime: 'podman',
    created_at: ts,
    finished_at: ts,
    ...overrides,
  };
}

describe('reducer hydrate_remote', () => {
  it('merges remote projects/sessions with local entities without dropping local data', () => {
    const localProject = project('prj_local', { name: '本地项目' });
    const localSession = session('ses_local', 'prj_local', { title: '本地演示会话' });
    const state = baseState({
      projects: [localProject],
      sessions: [localSession],
      messages: [message('msg_local', 'ses_local', 1, { content: '本地消息' })],
      tasks: [task('tsk_local', 'ses_local', 1, ts)],
      files: [file('fil_local', 'ses_local', { content: '本地文件' })],
      file_versions: [
        {
          id: 'filv_local_1',
          file_id: 'fil_local',
          session_id: 'ses_local',
          version: 1,
          content: '本地文件',
          size_bytes: 4,
          source: 'model',
          summary: '初版',
          created_at: ts,
        },
      ],
      steps: [step('stp_local', 'ses_local', 1, ts)],
      queued: [{ id: 'que_local', session_id: 'ses_local', content: '排队', created_at: ts }],
      runs: [run('run_local', 'ses_local')],
      editor: { session_id: 'ses_local', active_file_id: 'fil_local', tabs: ['fil_local'] },
      terminal: [{ id: 'term_local', session_id: 'ses_local', stream: 'stdout', text: 'ok\n' }],
      active_project_id: 'prj_local',
      active_session_id: 'ses_local',
    });

    const remoteProject = project('prj_remote', { name: '远端项目', updated_at: '2026-01-02T00:00:00.000Z' });
    const overriddenLocalProject = { ...localProject, name: '远端覆盖后的本地项目', updated_at: '2026-01-03T00:00:00.000Z' };
    const remoteSession = session('ses_remote', 'prj_remote');
    const overriddenLocalSession = { ...localSession, title: '远端覆盖标题' };

    const next = reducer(state, {
      type: 'hydrate_remote',
      projects: [remoteProject, overriddenLocalProject],
      sessions: [remoteSession, overriddenLocalSession],
    });

    expect(next.projects.map((p) => p.id)).toEqual(
      expect.arrayContaining(['prj_remote', 'prj_local']),
    );
    expect(next.projects.find((p) => p.id === 'prj_local')?.name).toBe('远端覆盖后的本地项目');
    expect(next.sessions.map((s) => s.id)).toEqual(
      expect.arrayContaining(['ses_remote', 'ses_local']),
    );
    expect(next.sessions.find((s) => s.id === 'ses_local')?.title).toBe('远端覆盖标题');

    // 本地会话的全部子数据仍保留。
    expect(next.messages.find((m) => m.id === 'msg_local')?.content).toBe('本地消息');
    expect(next.tasks.find((t) => t.id === 'tsk_local')).toBeTruthy();
    expect(next.files.find((f) => f.id === 'fil_local')).toBeTruthy();
    expect(next.file_versions?.find((v) => v.id === 'filv_local_1')).toBeTruthy();
    expect(next.steps.find((s) => s.id === 'stp_local')).toBeTruthy();
    expect(next.queued.find((q) => q.id === 'que_local')).toBeTruthy();
    expect(next.runs?.find((r) => r.id === 'run_local')).toBeTruthy();
    expect(next.editor).toEqual(state.editor);
    expect(next.terminal).toEqual(state.terminal);
    expect(next.active_project_id).toBe('prj_local');
    expect(next.active_session_id).toBe('ses_local');
  });

  it('falls back to a valid active project when the previous active project is gone', () => {
    const state = baseState({
      projects: [project('prj_local')],
      active_project_id: 'prj_local',
    });
    const next = reducer(state, {
      type: 'hydrate_remote',
      projects: [project('prj_remote')],
      sessions: [],
    });
    expect(next.projects.map((p) => p.id)).toEqual(
      expect.arrayContaining(['prj_remote', 'prj_local']),
    );
    expect(next.active_project_id).toBe('prj_local');
  });
});

describe('reducer remote write sync and pending protection', () => {
  it('upserts a late synced project when it is missing locally', () => {
    const state = baseState({
      projects: [project('prj_local', { updated_at: '2026-01-01T00:00:00.000Z' })],
    });
    const late = project('prj_late', {
      name: '迟到项目',
      updated_at: '2026-01-02T00:00:00.000Z',
    });
    const next = reducer(state, { type: 'sync_project', project: late });
    expect(next.projects.map((p) => p.id)).toEqual(['prj_late', 'prj_local']);
    expect(next.projects.find((p) => p.id === 'prj_late')).toEqual({
      ...late,
      origin: 'remote',
    });
  });

  it('upserts a late synced session when it is missing locally and updates existing ones in place', () => {
    const state = baseState({
      sessions: [session('ses_existing', 'prj_1', { origin: 'remote', title: '旧标题' })],
    });
    const late = session('ses_late', 'prj_1', { title: '迟到会话' });
    const withLate = reducer(state, { type: 'sync_session', session: late });
    expect(withLate.sessions.find((s) => s.id === 'ses_late')).toEqual({
      ...late,
      origin: 'remote',
    });

    const existing = session('ses_existing', 'prj_1', { title: '远端新标题' });
    const updated = reducer(withLate, { type: 'sync_session', session: existing });
    expect(updated.sessions.find((s) => s.id === 'ses_existing')).toEqual({
      ...existing,
      origin: 'remote',
    });
    expect(updated.sessions).toHaveLength(2);
  });

  it('preserves locally evolved status and title when a queued create sync resolves', () => {
    const state = baseState({
      sessions: [
        session('ses_created', 'prj_1', {
          origin: 'remote',
          status: 'running',
          title: '生成后的标题',
        }),
      ],
    });
    const saved = session('ses_created', 'prj_1', {
      origin: 'remote',
      status: 'idle',
      title: '创建时标题',
    });
    const next = reducer(state, {
      type: 'sync_session',
      session: saved,
      preserveLocal: true,
    });
    expect(next.sessions[0]).toMatchObject({
      status: 'running',
      title: '生成后的标题',
      origin: 'remote',
    });
  });

  it('preserves pending optimistic entities and hides pending deletes during hydrate_remote', () => {
    const localPendingProject = project('prj_pending', {
      name: '待创建项目',
      origin: 'remote',
      updated_at: '2026-01-02T00:00:00.000Z',
    });
    const localPendingSession = session('ses_pending', 'prj_pending', {
      title: '待创建会话',
      origin: 'remote',
    });
    const remoteProject = project('prj_remote', { name: '远端旧值', origin: 'remote' });
    const remoteDeletedProject = project('prj_deleting', { name: '待删项目', origin: 'remote' });
    const remoteDeletedSession = session('ses_deleting', 'prj_remote', {
      title: '待删会话',
      origin: 'remote',
    });
    const remoteUpdatedProject = project('prj_updating', { name: '远端旧值', origin: 'remote' });
    const localUpdatedProject = { ...remoteUpdatedProject, name: '本地乐观修改' };
    const state = baseState({
      projects: [localPendingProject, localUpdatedProject, remoteDeletedProject],
      sessions: [localPendingSession, remoteDeletedSession],
      active_project_id: 'prj_pending',
      active_session_id: 'ses_pending',
    });

    const next = reducer(state, {
      type: 'hydrate_remote',
      projects: [remoteProject, remoteDeletedProject, remoteUpdatedProject],
      sessions: [remoteDeletedSession],
      pendingProjectIds: ['prj_pending', 'prj_updating'],
      pendingSessionIds: ['ses_pending'],
      pendingDeleteProjectIds: ['prj_deleting'],
      pendingDeleteSessionIds: ['ses_deleting'],
    });

    expect(next.projects.find((p) => p.id === 'prj_pending')?.name).toBe('待创建项目');
    expect(next.projects.find((p) => p.id === 'prj_updating')?.name).toBe('本地乐观修改');
    expect(next.projects.some((p) => p.id === 'prj_deleting')).toBe(false);
    expect(next.projects.some((p) => p.id === 'prj_remote')).toBe(true);
    expect(next.sessions.find((s) => s.id === 'ses_pending')?.title).toBe('待创建会话');
    expect(next.sessions.some((s) => s.id === 'ses_deleting')).toBe(false);
    expect(next.active_project_id).toBe('prj_pending');
    expect(next.active_session_id).toBe('ses_pending');
  });
});

describe('reducer hydrate_session', () => {
  it('merges snapshot with local optimistic/streaming entities instead of replacing them', () => {
    const localFile = file('fil_stream', 'ses_1', {
      status: 'streaming',
      content: 'abcdef',
      size_bytes: 6,
    });
    const localVersion: FileVersion = {
      id: 'filv_fil_stream_1',
      file_id: 'fil_stream',
      session_id: 'ses_1',
      version: 1,
      content: 'abc',
      size_bytes: 3,
      source: 'model',
      summary: '旧版本',
      created_at: ts,
    };
    const state = baseState({
      sessions: [session('ses_1', 'prj_1')],
      messages: [
        message('msg_local_user', 'ses_1', 1, { role: 'user', content: '刚发送的用户消息' }),
        message('msg_stream', 'ses_1', 2, { status: 'streaming', content: 'Hello wor' }),
        message('msg_done', 'ses_1', 3, { status: 'done', content: '本地旧内容' }),
        message('msg_local_done', 'ses_1', 5, { status: 'done', content: '本地已收尾' }),
        message('msg_other_session', 'ses_2', 1, { content: '其他会话消息' }),
      ],
      tasks: [
        task('tsk_local', 'ses_1', 1, '2026-01-02T00:00:00.000Z', { title: '本地乐观任务', status: 'in_progress' }),
        task('tsk_same', 'ses_1', 2, '2026-01-01T00:00:00.000Z', { title: '本地较旧任务' }),
      ],
      files: [
        localFile,
        file('fil_local_only', 'ses_1', { status: 'streaming', content: '本地流式文件' }),
        file('fil_same', 'ses_1', { content: '本地旧文件' }),
      ],
      file_versions: [localVersion],
      steps: [
        step('stp_local', 'ses_1', 1, '2026-01-02T00:00:00.000Z', { title: '本地较新步骤', status: 'in_progress' }),
        step('stp_same', 'ses_1', 2, '2026-01-01T00:00:00.000Z', { title: '本地较旧步骤' }),
      ],
      runs: [
        run('run_local', 'ses_1', { status: 'running', output: 'partial local' }),
        run('run_same', 'ses_1', { status: 'success', output: 'done local', exit_code: 0 }),
      ],
      editor: {
        session_id: 'ses_1',
        active_file_id: 'fil_local_only',
        tabs: ['fil_stream', 'fil_local_only', 'fil_missing'],
      },
    });

    const next = reducer(state, {
      type: 'hydrate_session',
      sessionId: 'ses_1',
      messages: [
        message('msg_stream', 'ses_1', 2, { status: 'streaming', content: 'Hello' }),
        message('msg_done', 'ses_1', 3, { status: 'done', content: '远端新内容' }),
        message('msg_stream', 'ses_1', 2, { status: 'streaming', content: 'Hello' }),
        message('msg_local_done', 'ses_1', 5, { status: 'streaming', content: '陈旧流式快照' }),
        message('msg_remote_new', 'ses_1', 4, { status: 'done', content: '远端新增' }),
      ],
      tasks: [
        task('tsk_same', 'ses_1', 2, '2026-01-03T00:00:00.000Z', { title: '远端较新任务', status: 'done' }),
        task('tsk_remote_new', 'ses_1', 3, '2026-01-03T00:00:00.000Z', { title: '远端新增任务' }),
      ],
      files: [
        file('fil_stream', 'ses_1', { status: 'streaming', content: 'abc', size_bytes: 3 }),
        file('fil_same', 'ses_1', { content: '远端新文件', status: 'done' }),
        file('fil_remote_new', 'ses_1', { content: '远端新增文件' }),
      ],
      steps: [
        step('stp_same', 'ses_1', 2, '2026-01-03T00:00:00.000Z', { title: '远端较新步骤', status: 'done' }),
        step('stp_remote_new', 'ses_1', 3, '2026-01-03T00:00:00.000Z', { title: '远端新增步骤' }),
      ],
      runs: [
        run('run_same', 'ses_1', { status: 'running', output: 'stale running' }),
        run('run_remote_new', 'ses_1', { status: 'success', output: 'remote' }),
      ],
    });

    const sessionMessages = next.messages.filter((m) => m.session_id === 'ses_1');
    // 乐观消息、本地流式消息保留，快照同 id 的已完成消息覆盖本地旧内容。
    expect(sessionMessages.find((m) => m.id === 'msg_local_user')?.content).toBe('刚发送的用户消息');
    expect(sessionMessages.find((m) => m.id === 'msg_stream')?.content).toBe('Hello wor');
    expect(sessionMessages.find((m) => m.id === 'msg_done')?.content).toBe('远端新内容');
    // 本地已收尾的消息不被快照中的旧流式态覆盖；快照新增消息正常合并。
    expect(sessionMessages.find((m) => m.id === 'msg_local_done')?.content).toBe('本地已收尾');
    expect(sessionMessages.find((m) => m.id === 'msg_remote_new')?.content).toBe('远端新增');
    // 不会出现重复 id。
    expect(new Set(sessionMessages.map((m) => m.id)).size).toBe(sessionMessages.length);
    expect(sessionMessages.map((m) => m.seq)).toEqual([1, 2, 3, 4, 5]);
    // 其他会话消息不受影响。
    expect(next.messages.find((m) => m.id === 'msg_other_session')?.session_id).toBe('ses_2');

    // 任务 / 步骤：本地较新保留，远端同 id 较新覆盖，不删除本地独有实体。
    expect(next.tasks.find((t) => t.id === 'tsk_local')?.title).toBe('本地乐观任务');
    expect(next.tasks.find((t) => t.id === 'tsk_same')?.title).toBe('远端较新任务');
    expect(next.tasks.find((t) => t.id === 'tsk_remote_new')?.title).toBe('远端新增任务');
    expect(next.steps.find((s) => s.id === 'stp_local')?.title).toBe('本地较新步骤');
    expect(next.steps.find((s) => s.id === 'stp_same')?.title).toBe('远端较新步骤');
    expect(next.steps.find((s) => s.id === 'stp_remote_new')).toBeTruthy();

    // 文件：流式时取内容更长的一方，本地独有流式文件保留，远端完成态覆盖本地旧内容。
    expect(next.files.find((f) => f.id === 'fil_stream')?.content).toBe('abcdef');
    expect(next.files.find((f) => f.id === 'fil_local_only')?.content).toBe('本地流式文件');
    expect(next.files.find((f) => f.id === 'fil_same')?.content).toBe('远端新文件');
    expect(next.files.find((f) => f.id === 'fil_remote_new')?.content).toBe('远端新增文件');

    // 本地文件版本快照保留：hydrate_session 不返回版本历史，不能清空该会话的本地缓存。
    expect(next.file_versions?.find((v) => v.id === 'filv_fil_stream_1')).toEqual(localVersion);

    // 运行记录：本地完成的运行优先于快照中的运行中状态，本地独有运行保留。
    expect(next.runs?.find((r) => r.id === 'run_local')?.output).toBe('partial local');
    expect(next.runs?.find((r) => r.id === 'run_same')?.status).toBe('success');
    expect(next.runs?.find((r) => r.id === 'run_remote_new')?.output).toBe('remote');

    // 编辑器仍保留被本地保留文件的 tab，并移除快照/本地都不存在的文件。
    expect(next.editor).toEqual({
      session_id: 'ses_1',
      active_file_id: 'fil_local_only',
      tabs: ['fil_stream', 'fil_local_only'],
    });
  });

  it('dedupes local optimistic user messages by content when the snapshot has the persisted copy', () => {
    const state = baseState({
      sessions: [session('ses_1', 'prj_1')],
      messages: [message('msg_optimistic', 'ses_1', 1, { role: 'user', content: '帮我写个脚本' })],
    });
    const next = reducer(state, {
      type: 'hydrate_session',
      sessionId: 'ses_1',
      messages: [
        message('msg_backend', 'ses_1', 1, { role: 'user', content: '帮我写个脚本' }),
        message('msg_reply', 'ses_1', 2, { status: 'done', content: '好的' }),
      ],
      tasks: [],
      files: [],
      steps: [],
      runs: [],
    });
    const userMessages = next.messages.filter((m) => m.session_id === 'ses_1' && m.role === 'user');
    expect(userMessages).toHaveLength(1);
    expect(userMessages[0]?.id).toBe('msg_backend');
    expect(next.messages.some((m) => m.id === 'msg_reply')).toBe(true);
  });

  it('lets a completed snapshot settle a locally streaming message', () => {
    const state = baseState({
      sessions: [session('ses_1', 'prj_1')],
      messages: [message('msg_1', 'ses_1', 1, { status: 'streaming', content: 'partial' })],
    });
    const next = reducer(state, {
      type: 'hydrate_session',
      sessionId: 'ses_1',
      messages: [message('msg_1', 'ses_1', 1, { status: 'done', content: 'final from remote' })],
      tasks: [],
      files: [],
      steps: [],
      runs: [],
    });
    expect(next.messages.find((m) => m.id === 'msg_1')).toMatchObject({
      status: 'done',
      content: 'final from remote',
    });
  });
});

describe('reducer engine_event snapshot size guards', () => {
  it('keeps pure text message_delta on content without duplicating segments', () => {
    const state = baseState({
      messages: [message('msg_text', 'ses_1', 1, { status: 'streaming' })],
    });
    const next = reducer(state, {
      type: 'engine_event',
      event: { type: 'message_delta', message_id: 'msg_text', delta: 'hello' },
    });
    expect(next.messages[0].content).toBe('hello');
    expect(next.messages[0].segments).toBeUndefined();
  });

  it('skips version snapshots for streaming file_update and caps finished history', () => {
    const state = baseState({ files: [file('fil_1', 'ses_1', { content: 'a' })] });
    const streaming = reducer(state, {
      type: 'engine_event',
      recordVersions: true,
      event: {
        type: 'file_update',
        file: file('fil_1', 'ses_1', { content: 'ab', status: 'streaming' }),
      },
    });
    expect(streaming.file_versions).toEqual([]);

    let next = state;
    for (let i = 1; i <= MAX_LOCAL_FILE_VERSIONS + 5; i += 1) {
      next = reducer(next, {
        type: 'engine_event',
        recordVersions: true,
        event: {
          type: 'file_update',
          file: file('fil_1', 'ses_1', { content: `content-${i}`, status: 'done' }),
        },
      });
    }
    const versions = next.file_versions?.filter((v) => v.file_id === 'fil_1') ?? [];
    expect(versions).toHaveLength(MAX_LOCAL_FILE_VERSIONS);
    const latest = versions.slice().sort((a, b) => b.version - a.version)[0];
    expect(latest.content).toBe(`content-${MAX_LOCAL_FILE_VERSIONS + 5}`);
  });
});

describe('reducer hydrate_session file versions', () => {
  it('retains local file version snapshots for the hydrated session and other sessions', () => {
    const versionForHydrated: FileVersion = {
      id: 'filv_fil_1_2',
      file_id: 'fil_1',
      session_id: 'ses_1',
      version: 2,
      content: 'saved content',
      size_bytes: 13,
      source: 'user',
      summary: '手动编辑保存',
      created_at: ts,
    };
    const versionForOther: FileVersion = {
      ...versionForHydrated,
      id: 'filv_fil_other_1',
      file_id: 'fil_other',
      session_id: 'ses_2',
    };
    const state = baseState({
      sessions: [session('ses_1', 'prj_1'), session('ses_2', 'prj_1')],
      file_versions: [versionForHydrated, versionForOther],
    });

    const next = reducer(state, {
      type: 'hydrate_session',
      sessionId: 'ses_1',
      messages: [],
      tasks: [],
      files: [],
      steps: [],
      runs: [],
    });

    expect(next.file_versions).toEqual([versionForHydrated, versionForOther]);
  });
});

describe('reducer file content hydration', () => {
  it('hydrates content and size_bytes for a pending meta file', () => {
    const state = baseState({
      sessions: [session('ses_1', 'prj_1')],
      files: [file('fil_1', 'ses_1', { content: '', size_bytes: 10, status: 'done' })],
    });
    const next = reducer(state, {
      type: 'hydrate_file_content',
      file: file('fil_1', 'ses_1', {
        content: '# 完整正文\n',
        size_bytes: 14,
        status: 'done',
        summary: '远端文件',
      }),
    });
    expect(next.files[0]).toMatchObject({
      id: 'fil_1',
      content: '# 完整正文\n',
      size_bytes: 14,
      status: 'done',
    });
  });

  it('keeps locally streaming or already loaded files instead of overwriting them', () => {
    const streamingState = baseState({
      files: [file('fil_stream', 'ses_1', { status: 'streaming', content: 'partial', size_bytes: 7 })],
    });
    const afterStreaming = reducer(streamingState, {
      type: 'hydrate_file_content',
      file: file('fil_stream', 'ses_1', { status: 'done', content: 'full', size_bytes: 4 }),
    });
    expect(afterStreaming.files[0]).toMatchObject({ status: 'streaming', content: 'partial' });
    expect(afterStreaming).toBe(streamingState);

    const loadedState = baseState({
      files: [file('fil_loaded', 'ses_1', { status: 'done', content: 'local content', size_bytes: 13 })],
    });
    const afterLoaded = reducer(loadedState, {
      type: 'hydrate_file_content',
      file: file('fil_loaded', 'ses_1', { status: 'done', content: 'remote content', size_bytes: 14 }),
    });
    expect(afterLoaded.files[0]).toMatchObject({ content: 'local content', size_bytes: 13 });
  });

  it('ignores late content hydration for an already-deleted file', () => {
    const state = baseState({
      files: [file('fil_remaining', 'ses_1', { content: 'keep', size_bytes: 4 })],
    });
    const next = reducer(state, {
      type: 'hydrate_file_content',
      file: file('fil_deleted', 'ses_1', { content: 'late', size_bytes: 4 }),
    });
    expect(next).toBe(state);
    expect(next.files.map((f) => f.id)).toEqual(['fil_remaining']);
  });

  it('preserves loaded content when a same-size meta snapshot is hydrated', () => {
    const state = baseState({
      files: [file('fil_1', 'ses_1', { content: 'old content', size_bytes: 11 })],
    });
    const next = reducer(state, {
      type: 'hydrate_session',
      sessionId: 'ses_1',
      messages: [],
      tasks: [],
      files: [file('fil_1', 'ses_1', { content: '', size_bytes: 11, status: 'done' })],
      steps: [],
      runs: [],
    });
    expect(next.files.find((f) => f.id === 'fil_1')).toMatchObject({
      content: 'old content',
      size_bytes: 11,
      status: 'done',
    });
  });

  it('clears stale local content when meta snapshot reports a different size', () => {
    const state = baseState({
      files: [file('fil_1', 'ses_1', { content: 'old content', size_bytes: 11 })],
    });
    const next = reducer(state, {
      type: 'hydrate_session',
      sessionId: 'ses_1',
      messages: [],
      tasks: [],
      files: [file('fil_1', 'ses_1', { content: '', size_bytes: 12, status: 'done' })],
      steps: [],
      runs: [],
    });
    expect(next.files.find((f) => f.id === 'fil_1')).toMatchObject({
      content: '',
      size_bytes: 12,
      status: 'done',
    });
  });
});


describe('reducer parallel streaming events', () => {
  it('merges interleaved streaming deltas per message without cross-talk or dropped tail', () => {
    const state = baseState({
      messages: [
        message('msg_a', 'ses_1', 3, { status: 'streaming', agent_id: 'research' }),
        message('msg_b', 'ses_1', 4, { status: 'streaming', agent_id: 'coder' }),
      ],
    });
    const apply = (event: Parameters<typeof reducer>[1]) => reducer(state, event);
    let next = apply({
      type: 'engine_event',
      event: { type: 'message_delta', message_id: 'msg_a', delta: '调研A1' },
    });
    next = reducer(next, {
      type: 'engine_event',
      event: { type: 'message_delta', message_id: 'msg_b', delta: '编码B1' },
    });
    next = reducer(next, {
      type: 'engine_event',
      event: { type: 'message_delta', message_id: 'msg_a', delta: 'A2' },
    });
    next = reducer(next, {
      type: 'engine_event',
      event: { type: 'message_delta', message_id: 'msg_b', delta: 'B2' },
    });
    next = reducer(next, {
      type: 'engine_event',
      event: { type: 'message_end', message_id: 'msg_b', kind: 'normal' },
    });
    next = reducer(next, {
      type: 'engine_event',
      event: { type: 'message_end', message_id: 'msg_a', kind: 'normal' },
    });
    expect(next.messages.map((m) => [m.id, m.content, m.status, m.seq])).toEqual([
      ['msg_a', '调研A1A2', 'done', 3],
      ['msg_b', '编码B1B2', 'done', 4],
    ]);

    // 带工具分段的交错流式消息：各消息的工具与文本分段互不污染。
    const withTools = baseState({
      messages: [
        message('msg_a', 'ses_1', 3, { status: 'streaming', content: '已有' }),
        message('msg_b', 'ses_1', 4, { status: 'streaming' }),
      ],
    });
    let toolState = reducer(withTools, {
      type: 'engine_event',
      event: {
        type: 'tool_update',
        message_id: 'msg_b',
        tool: {
          id: 'tool_b',
          name: 'read_file',
          action: '读取文件',
          target: 'b.py',
          input: '{}',
          status: 'running',
          started_at: ts,
        },
      },
    });
    toolState = reducer(toolState, {
      type: 'engine_event',
      event: { type: 'message_delta', message_id: 'msg_a', delta: '补充' },
    });
    toolState = reducer(toolState, {
      type: 'engine_event',
      event: { type: 'message_delta', message_id: 'msg_b', delta: 'B正文' },
    });
    const a = toolState.messages.find((m) => m.id === 'msg_a')!;
    const b = toolState.messages.find((m) => m.id === 'msg_b')!;
    expect(a.content).toBe('已有补充');
    expect(a.tools ?? []).toEqual([]);
    expect(b.content).toBe('B正文');
    expect(b.tools?.map((t) => t.id)).toEqual(['tool_b']);
    expect(b.segments?.map((seg) => seg.type)).toEqual(['tool', 'message']);
  });

});

describe('reducer delete_project cleanup', () => {
  it('removes the project and every entity owned by its sessions', () => {
    const state = baseState({
      projects: [project('prj_1'), project('prj_2')],
      sessions: [session('ses_1', 'prj_1'), session('ses_2', 'prj_2')],
      messages: [message('msg_1', 'ses_1', 1), message('msg_other', 'ses_2', 1)],
      tasks: [task('tsk_1', 'ses_1', 1, ts), task('tsk_other', 'ses_2', 1, ts)],
      files: [file('fil_1', 'ses_1'), file('fil_other', 'ses_2')],
      file_versions: [
        {
          id: 'filv_1',
          file_id: 'fil_1',
          session_id: 'ses_1',
          version: 1,
          content: 'v',
          size_bytes: 1,
          source: 'model',
          summary: '',
          created_at: ts,
        },
        {
          id: 'filv_other',
          file_id: 'fil_other',
          session_id: 'ses_2',
          version: 1,
          content: 'v',
          size_bytes: 1,
          source: 'model',
          summary: '',
          created_at: ts,
        },
      ],
      write_approvals: [
        {
          id: 'appr_1',
          session_id: 'ses_1',
          message_id: 'msg_1',
          tool_id: 'tool_1',
          tool_name: 'edit_file',
          agent_id: 'coder',
          path: 'a.py',
          change_type: 'update',
          old_content: '',
          new_content: '',
          diff: '',
          status: 'pending',
          reason: '',
          requested_at: ts,
          decided_at: null,
          decided_by: '',
        },
        {
          id: 'appr_other',
          session_id: 'ses_2',
          message_id: 'msg_other',
          tool_id: 'tool_2',
          tool_name: 'edit_file',
          agent_id: 'coder',
          path: 'b.py',
          change_type: 'update',
          old_content: '',
          new_content: '',
          diff: '',
          status: 'pending',
          reason: '',
          requested_at: ts,
          decided_at: null,
          decided_by: '',
        },
      ],
      steps: [step('stp_1', 'ses_1', 1, ts), step('stp_other', 'ses_2', 1, ts)],
      queued: [
        { id: 'que_1', session_id: 'ses_1', content: 'a', created_at: ts },
        { id: 'que_other', session_id: 'ses_2', content: 'b', created_at: ts },
      ],
      runs: [run('run_1', 'ses_1'), run('run_other', 'ses_2')],
      terminal: [
        { id: 'term_1', session_id: 'ses_1', stream: 'stdout', text: 'a', open: false },
        { id: 'term_2', session_id: 'ses_2', stream: 'stdout', text: 'b', open: false },
        { id: 'term_legacy', stream: 'stdout', text: 'legacy', open: false },
      ],
      editor: { session_id: 'ses_1', active_file_id: 'fil_1', tabs: ['fil_1'] },
      active_project_id: 'prj_1',
      active_session_id: 'ses_1',
    });

    const next = reducer(state, { type: 'delete_project', id: 'prj_1' });

    expect(next.projects.map((p) => p.id)).toEqual(['prj_2']);
    expect(next.sessions.map((s) => s.id)).toEqual(['ses_2']);
    expect(next.messages.map((m) => m.id)).toEqual(['msg_other']);
    expect(next.tasks.map((t) => t.id)).toEqual(['tsk_other']);
    expect(next.files.map((f) => f.id)).toEqual(['fil_other']);
    expect(next.file_versions?.map((v) => v.id)).toEqual(['filv_other']);
    expect(next.write_approvals?.map((a) => a.id)).toEqual(['appr_other']);
    expect(next.steps.map((s) => s.id)).toEqual(['stp_other']);
    expect(next.queued.map((q) => q.id)).toEqual(['que_other']);
    expect(next.runs?.map((r) => r.id)).toEqual(['run_other']);
    // 无归属的旧终端行保留，仅清理被删会话的行。
    expect(next.terminal?.map((line) => line.id)).toEqual(['term_2', 'term_legacy']);
    expect(next.editor).toBeNull();
    expect(next.active_project_id).toBe('prj_2');
    expect(next.active_session_id).toBeNull();
  });
});

describe('reducer hydrate_remote session pruning', () => {
  it('drops entities of remote sessions that disappeared while keeping local sessions intact', () => {
    const state = baseState({
      projects: [project('prj_remote', { origin: 'remote' })],
      sessions: [
        session('ses_gone', 'prj_remote', { origin: 'remote' }),
        session('ses_keep', 'prj_remote', { origin: 'remote' }),
        session('ses_local', 'prj_remote', { origin: 'local' }),
      ],
      messages: [
        message('msg_gone', 'ses_gone', 1),
        message('msg_keep', 'ses_keep', 1),
        message('msg_local', 'ses_local', 1),
      ],
      tasks: [task('tsk_gone', 'ses_gone', 1, ts), task('tsk_local', 'ses_local', 1, ts)],
      files: [file('fil_gone', 'ses_gone'), file('fil_local', 'ses_local')],
      steps: [step('stp_gone', 'ses_gone', 1, ts), step('stp_local', 'ses_local', 1, ts)],
      runs: [run('run_gone', 'ses_gone'), run('run_local', 'ses_local')],
      active_session_id: 'ses_gone',
    });

    const next = reducer(state, {
      type: 'hydrate_remote',
      projects: [project('prj_remote', { origin: 'remote' })],
      sessions: [session('ses_keep', 'prj_remote', { origin: 'remote' })],
    });

    expect(next.sessions.map((s) => s.id)).toEqual(
      expect.arrayContaining(['ses_keep', 'ses_local']),
    );
    expect(next.sessions.some((s) => s.id === 'ses_gone')).toBe(false);
    expect(next.messages.map((m) => m.id)).toEqual(
      expect.arrayContaining(['msg_keep', 'msg_local']),
    );
    expect(next.messages.some((m) => m.id === 'msg_gone')).toBe(false);
    expect(next.tasks.map((t) => t.id)).toEqual(['tsk_local']);
    expect(next.files.map((f) => f.id)).toEqual(['fil_local']);
    expect(next.steps.map((s) => s.id)).toEqual(['stp_local']);
    expect(next.runs?.map((r) => r.id)).toEqual(['run_local']);
    // 被移除的会话不再是当前活动会话。
    expect(next.active_session_id).toBeNull();
  });
});
