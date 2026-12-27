import { describe, expect, it } from 'vitest';
import { reducer } from '@/lib/workspace/reducer';
import type {
  FileArtifact,
  FileVersion,
  Message,
  ProcessStep,
  Project,
  RunRecord,
  Session,
  Task,
  WorkspaceState,
} from '@/lib/types';

const ts = '2026-01-01T00:00:00.000Z';

function baseState(overrides: Partial<WorkspaceState> = {}): WorkspaceState {
  return {
    version: 1,
    projects: [],
    sessions: [],
    messages: [],
    tasks: [],
    files: [],
    file_versions: [],
    steps: [],
    queued: [],
    editor: null,
    runs: [],
    terminal: [],
    active_project_id: null,
    active_session_id: null,
    ...overrides,
  };
}

function project(id: string, overrides: Partial<Project> = {}): Project {
  return {
    id,
    name: `项目 ${id}`,
    description: '',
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

function file(id: string, sessionId: string, overrides: Partial<FileArtifact> = {}): FileArtifact {
  return {
    id,
    session_id: sessionId,
    name: `${id}.md`,
    path: `docs/${id}.md`,
    language: 'markdown',
    size_bytes: 0,
    summary: '',
    content: '',
    status: 'done',
    created_at: ts,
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

    // 远端会话文件版本以远端接口为准：刷新时清理本地缓存的该会话版本。
    expect(next.file_versions?.find((v) => v.id === 'filv_fil_stream_1')).toBeUndefined();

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
