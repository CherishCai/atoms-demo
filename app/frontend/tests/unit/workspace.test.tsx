import { jsonResponse as json } from '../helpers/http';
import { act, renderHook, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PERSIST_THROTTLE_MS, WorkspaceProvider, useWorkspace } from '@/lib/workspace';
import { resetRemoteState } from '@/lib/remoteData';
import { setupRemoteTestEnv, teardownRemoteTestEnv } from '../helpers/remote';
import { STORAGE_KEY } from '@/lib/store';
import type {
  EngineEvent,
  FileArtifact,
  FileVersionMeta,
  ProcessStep,
  Project,
  Session,
  Task,
} from '@/lib/types';

const wrapper = ({ children }: { children: ReactNode }) => (
  <WorkspaceProvider>{children}</WorkspaceProvider>
);

const ts = '2026-01-01T00:00:00.000Z';

describe('workspace store actions', () => {
  it('bootstraps the seed state on first use', () => {
    const { result } = renderHook(() => useWorkspace(), { wrapper });
    expect(result.current.state.sessions[0].id).toBe('ses_demo');
    expect(result.current.state.files).toHaveLength(4);
  });

  it('creates projects and sessions and appends user messages', () => {
    const { result } = renderHook(() => useWorkspace(), { wrapper });
    let sessionId = '';
    act(() => {
      const project = result.current.createProject('测试项目', '描述');
      expect(project.name).toBe('测试项目');
      const session = result.current.createSession(project.id, '帮我做一个多智能体工作台', 'running');
      sessionId = session.id;
      expect(session.title).toBe('帮我做一个多智能体工作台');
      result.current.addUserMessage(session.id, '帮我做一个多智能体工作台');
    });
    const session = result.current.state.sessions.find((s) => s.id === sessionId)!;
    expect(session.status).toBe('running');
    expect(result.current.state.active_session_id).toBe(sessionId);
    const msg = result.current.state.messages.find((m) => m.session_id === sessionId)!;
    expect(msg.role).toBe('user');
    expect(msg.seq).toBe(1);
  });

  it('queues and removes pending messages', () => {
    const { result } = renderHook(() => useWorkspace(), { wrapper });
    let id = '';
    act(() => {
      const item = result.current.enqueueMessage('ses_demo', '下一条');
      id = item.id;
    });
    expect(result.current.state.queued).toHaveLength(1);
    act(() => result.current.removeQueued(id));
    expect(result.current.state.queued).toHaveLength(0);
  });

  it('opens, switches and closes file tabs in the code panel', () => {
    const { result } = renderHook(() => useWorkspace(), { wrapper });
    act(() => result.current.openFile('ses_demo', 'fil_demo_research'));
    expect(result.current.state.editor).toMatchObject({
      session_id: 'ses_demo',
      active_file_id: 'fil_demo_research',
      tabs: ['fil_demo_research'],
    });
    act(() => result.current.openFile('ses_demo', 'fil_demo_2'));
    expect(result.current.state.editor?.tabs).toEqual(['fil_demo_research', 'fil_demo_2']);
    expect(result.current.state.editor?.active_file_id).toBe('fil_demo_2');

    act(() => result.current.setActiveFile('fil_demo_research'));
    expect(result.current.state.editor?.active_file_id).toBe('fil_demo_research');

    act(() => result.current.closeFileTab('fil_demo_research'));
    expect(result.current.state.editor?.tabs).toEqual(['fil_demo_2']);
    expect(result.current.state.editor?.active_file_id).toBe('fil_demo_2');

    act(() => result.current.closeFileTab('fil_demo_2'));
    expect(result.current.state.editor).toBeNull();
  });

  it('ignores opening a file that belongs to another session', () => {
    const { result } = renderHook(() => useWorkspace(), { wrapper });
    act(() => result.current.openFile('ses_other', 'fil_demo_research'));
    expect(result.current.state.editor).toBeNull();
  });

  it('deletes a session with its messages, tasks, files and steps', () => {
    const { result } = renderHook(() => useWorkspace(), { wrapper });
    act(() => result.current.deleteSession('ses_demo'));
    expect(result.current.state.sessions.find((s) => s.id === 'ses_demo')).toBeUndefined();
    expect(result.current.state.messages.filter((m) => m.session_id === 'ses_demo')).toHaveLength(0);
    expect(result.current.state.files.filter((f) => f.session_id === 'ses_demo')).toHaveLength(0);
    expect(result.current.state.tasks.filter((t) => t.session_id === 'ses_demo')).toHaveLength(0);
    expect(result.current.state.steps.filter((s) => s.session_id === 'ses_demo')).toHaveLength(0);
  });

  it('deletes a project with all of its sessions', () => {
    const { result } = renderHook(() => useWorkspace(), { wrapper });
    act(() => result.current.deleteProject('prj_demo'));
    expect(result.current.state.projects.find((p) => p.id === 'prj_demo')).toBeUndefined();
    expect(result.current.state.sessions).toHaveLength(0);
    expect(result.current.state.messages).toHaveLength(0);
  });

  it('clears terminal output', () => {
    const { result } = renderHook(() => useWorkspace(), { wrapper });
    act(() => {
      result.current.applyEngineEvent({
        type: 'terminal_output',
        session_id: 'ses_demo',
        stream: 'stdout',
        delta: 'hello\n',
      });
    });
    expect(result.current.state.terminal).toHaveLength(1);
    act(() => result.current.clearTerminal());
    expect(result.current.state.terminal).toEqual([]);
  });

  it('loads file content as a no-op in local mode without hitting the network', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    try {
      const { result } = renderHook(() => useWorkspace(), { wrapper });
      const before = result.current.state.files.find((f) => f.id === 'fil_demo_research');
      await act(async () => {
        await expect(result.current.loadFileContent('fil_demo_research')).resolves.toBeUndefined();
      });
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(result.current.state.files.find((f) => f.id === 'fil_demo_research')).toEqual(before);
    } finally {
      fetchSpy.mockRestore();
    }
  });
});

describe('workspace applyEngineEvent', () => {
  it('applies message, tool, task and step updates', () => {
    const { result } = renderHook(() => useWorkspace(), { wrapper });
    const task: Task = {
      id: 'tsk_1',
      session_id: 'ses_demo',
      seq: 9,
      title: '新任务',
      description: '',
      assignee_agent_id: 'coder',
      status: 'pending',
      created_at: ts,
      updated_at: ts,
    };
    const step: ProcessStep = {
      id: 'stp_run_x_decompose',
      session_id: 'ses_demo',
      seq: 1,
      key: 'decompose',
      title: '主控拆解',
      detail: '',
      agent_id: 'lead',
      status: 'in_progress',
      created_at: ts,
      updated_at: ts,
    };
    act(() => {
      result.current.applyEngineEvent({
        type: 'message_start',
        message: {
          id: 'msg_new',
          session_id: 'ses_demo',
          seq: 99,
          role: 'agent',
          agent_id: 'lead',
          content: '',
          status: 'streaming',
          created_at: ts,
        },
      });
      result.current.applyEngineEvent({ type: 'message_delta', message_id: 'msg_new', delta: '你好' });
      result.current.applyEngineEvent({ type: 'message_delta', message_id: 'msg_new', delta: '世界' });
      result.current.applyEngineEvent({ type: 'message_end', message_id: 'msg_new', kind: 'normal' });
      result.current.applyEngineEvent({
        type: 'tool_update',
        message_id: 'msg_new',
        tool: {
          id: 'tool_1',
          name: 'read_file',
          action: '读取文件',
          target: 'a.md',
          status: 'running',
          started_at: ts,
        },
      });
      result.current.applyEngineEvent({
        type: 'tool_update',
        message_id: 'msg_new',
        tool: {
          id: 'tool_1',
          name: 'read_file',
          action: '读取文件',
          target: 'a.md',
          status: 'done',
          output: 'ok',
          started_at: ts,
        },
      });
      result.current.applyEngineEvent({ type: 'task_update', task });
      result.current.applyEngineEvent({ type: 'step_update', step });
    });

    const msg = result.current.state.messages.find((m) => m.id === 'msg_new')!;
    expect(msg.content).toBe('你好世界');
    expect(msg.status).toBe('done');
    expect(msg.tools).toHaveLength(1);
    expect(msg.tools?.[0].status).toBe('done');
    expect(msg.tools?.[0].output).toBe('ok');
    expect(result.current.state.tasks.find((t) => t.id === 'tsk_1')).toBeTruthy();
    expect(result.current.state.steps.find((s) => s.id === 'stp_run_x_decompose')?.status).toBe('in_progress');
  });

  it('keeps thinking, message and tool segments in chronological order', () => {
    const { result } = renderHook(() => useWorkspace(), { wrapper });
    act(() => {
      result.current.applyEngineEvent({
        type: 'message_start',
        message: {
          id: 'msg_ordered',
          session_id: 'ses_demo',
          seq: 99,
          role: 'agent',
          agent_id: 'lead',
          content: '',
          status: 'streaming',
          kind: 'normal',
          created_at: ts,
        },
      });
      result.current.applyEngineEvent({ type: 'thinking_delta', message_id: 'msg_ordered', delta: '先想' });
      result.current.applyEngineEvent({ type: 'thinking_delta', message_id: 'msg_ordered', delta: '一步' });
      result.current.applyEngineEvent({ type: 'message_delta', message_id: 'msg_ordered', delta: '第一段' });
      result.current.applyEngineEvent({
        type: 'tool_update',
        message_id: 'msg_ordered',
        tool: {
          id: 'tool_ordered',
          name: 'read_file',
          action: '读取文件',
          target: 'a.md',
          status: 'running',
          started_at: ts,
        },
      });
      result.current.applyEngineEvent({
        type: 'tool_update',
        message_id: 'msg_ordered',
        tool: {
          id: 'tool_ordered',
          name: 'read_file',
          action: '读取文件',
          target: 'a.md',
          status: 'done',
          output: 'ok',
          started_at: ts,
        },
      });
      result.current.applyEngineEvent({ type: 'message_delta', message_id: 'msg_ordered', delta: '后续' });
    });
    const msg = result.current.state.messages.find((m) => m.id === 'msg_ordered')!;
    expect(msg.segments?.map((s) => s.type)).toEqual(['thinking', 'message', 'tool', 'message']);
    expect(msg.segments?.[0].content).toBe('先想一步');
    expect(msg.segments?.[1].content).toBe('第一段');
    expect(msg.segments?.[2].tool?.status).toBe('done');
    expect(msg.segments?.[3].content).toBe('后续');
  });

  it('skips toast, editor and title side effects for silent replay events', () => {
    const { result } = renderHook(() => useWorkspace(), { wrapper });
    const before = result.current.state.sessions.find((s) => s.id === 'ses_demo')!;
    act(() => {
      result.current.applyEngineEvent(
        { type: 'editor_open', session_id: 'ses_demo', file_id: 'fil_demo_research' },
        { silent: true },
      );
      result.current.applyEngineEvent(
        { type: 'warning', message: '工具调用已终止：达到上限' },
        { silent: true },
      );
      result.current.applyEngineEvent(
        { type: 'session_title', session_id: 'ses_demo', title: '重放标题', source: 'llm' },
        { silent: true },
      );
    });
    expect(result.current.state.editor).toBeNull();
    const after = result.current.state.sessions.find((s) => s.id === 'ses_demo')!;
    expect(after.title).toBe(before.title);
    expect(after.updated_at).toBe(before.updated_at);
  });

  it('updates question and assignment cards', () => {
    const { result } = renderHook(() => useWorkspace(), { wrapper });
    act(() => {
      result.current.applyEngineEvent({
        type: 'question_update',
        message_id: 'msg_demo_question_fix',
        question: {
          prompt: 'p',
          options: [],
          status: 'answered',
          selected_option_id: 'opt_fix',
        },
      });
      result.current.applyEngineEvent({
        type: 'assignment_update',
        message_id: 'msg_demo_assign_research',
        assignment: {
          from: 'lead',
          to: 'research',
          title: 't',
          status: 'accepted',
        },
      });
    });
    expect(
      result.current.state.messages.find((m) => m.id === 'msg_demo_question_fix')?.question?.status,
    ).toBe('answered');
    expect(
      result.current.state.messages.find((m) => m.id === 'msg_demo_assign_research')?.assignment?.status,
    ).toBe('accepted');
  });

  it('preserves multi-question structure and answers on question_update', () => {
    const { result } = renderHook(() => useWorkspace(), { wrapper });
    const questions = [
      {
        id: 'q1',
        prompt: '范围？',
        options: [{ id: 'opt_1', label: '最小实现' }],
      },
      {
        id: 'q2',
        prompt: '还要做哪些？',
        multi_select: true,
        options: [
          { id: 'opt_2', label: '测试' },
          { id: 'opt_3', label: '文档' },
        ],
      },
    ];
    const answers = [
      { question_id: 'q1', selected_option_ids: ['opt_1'], custom_text: null },
      { question_id: 'q2', selected_option_ids: ['opt_2'], custom_text: '补充说明' },
    ];
    act(() => {
      result.current.applyEngineEvent({
        type: 'question_update',
        message_id: 'msg_demo_question_fix',
        question: { questions, answers, status: 'answered' },
      });
    });
    const question = result.current.state.messages.find((m) => m.id === 'msg_demo_question_fix')
      ?.question;
    expect(question?.questions).toEqual(questions);
    expect(question?.answers).toEqual(answers);
  });

  it('streams file content and opens the editor tab', () => {
    const { result } = renderHook(() => useWorkspace(), { wrapper });
    const file: FileArtifact = {
      id: 'fil_stream',
      session_id: 'ses_demo',
      name: 'new.md',
      path: 'docs/new.md',
      language: 'markdown',
      size_bytes: 0,
      summary: '',
      content: '',
      status: 'streaming',
      created_at: ts,
    };
    act(() => {
      result.current.applyEngineEvent({ type: 'file_created', file });
      result.current.applyEngineEvent({ type: 'file_delta', file_id: 'fil_stream', delta: 'abc' });
      result.current.applyEngineEvent({ type: 'file_delta', file_id: 'fil_stream', delta: '中' });
      result.current.applyEngineEvent({ type: 'editor_open', session_id: 'ses_demo', file_id: 'fil_stream' });
    });
    const current = result.current.state.files.find((f) => f.id === 'fil_stream')!;
    expect(current.content).toBe('abc中');
    expect(current.size_bytes).toBe(6);
    expect(result.current.state.editor?.active_file_id).toBe('fil_stream');

    act(() => {
      result.current.applyEngineEvent({
        type: 'file_update',
        file: { ...current, status: 'done' },
      });
    });
    expect(result.current.state.files.find((f) => f.id === 'fil_stream')?.status).toBe('done');
  });

  it('tracks a sandbox run from run_started through run_finished', () => {
    const { result } = renderHook(() => useWorkspace(), { wrapper });
    act(() => {
      result.current.applyEngineEvent({
        type: 'run_started',
        run: {
          id: 'run_1',
          session_id: 'ses_demo',
          file_id: 'fil_demo_2',
          command: 'rustc models.rs',
          status: 'running',
          output: '',
          runtime: 'podman',
          container_id: 'atoms-sbx-sesdemo',
          created_at: ts,
        },
      });
      result.current.applyEngineEvent({
        type: 'run_output',
        run_id: 'run_1',
        stream: 'stdout',
        delta: 'Compiling\n',
      });
      result.current.applyEngineEvent({
        type: 'run_output',
        run_id: 'run_1',
        stream: 'stdout',
        delta: 'Finished\n',
      });
    });
    const findRun = () => {
      const found = result.current.state.runs?.find((r) => r.id === 'run_1');
      if (!found) throw new Error('run_1 not found');
      return found;
    };
    let run = findRun();
    expect(run.status).toBe('running');
    expect(run.output).toBe('Compiling\nFinished\n');
    let terminal = result.current.state.terminal ?? [];
    expect(terminal).toHaveLength(1);
    expect(terminal[0]).toMatchObject({
      session_id: 'ses_demo',
      stream: 'stdout',
      text: 'Compiling\nFinished\n',
      open: true,
    });

    act(() => {
      result.current.applyEngineEvent({
        type: 'run_finished',
        run: { ...run, status: 'success', exit_code: 0, finished_at: ts },
      });
    });
    run = findRun();
    expect(run.status).toBe('success');
    expect(run.exit_code).toBe(0);
    terminal = result.current.state.terminal ?? [];
    expect(terminal.every((line) => !line.open)).toBe(true);
    expect(terminal[terminal.length - 1]).toMatchObject({
      session_id: 'ses_demo',
      stream: 'system',
      text: '运行成功 · 退出码 0\n',
      open: false,
    });
  });

  it('records a rejected run_finished into the run list and terminal summary', () => {
    const { result } = renderHook(() => useWorkspace(), { wrapper });
    act(() => {
      result.current.applyEngineEvent({
        type: 'run_finished',
        run: {
          id: 'run_rejected',
          session_id: 'ses_demo',
          file_id: 'fil_demo_2',
          command: 'curl http://example.com',
          status: 'failed',
          output: '命令 `curl` 不在白名单内\n',
          exit_code: 1,
          container_id: null,
          runtime: 'rejected',
          created_at: ts,
          finished_at: ts,
        },
      });
    });
    expect(result.current.state.runs?.find((r) => r.id === 'run_rejected')).toMatchObject({
      status: 'failed',
      exit_code: 1,
      runtime: 'rejected',
    });
    const terminal = result.current.state.terminal ?? [];
    expect(terminal[terminal.length - 1]).toMatchObject({
      stream: 'system',
      text: '运行失败 · 退出码 1\n',
      open: false,
    });
  });

  it('applies session_title events from the engine', () => {
    const { result } = renderHook(() => useWorkspace(), { wrapper });
    act(() => result.current.applyEngineEvent({
      type: 'session_title',
      session_id: 'ses_demo',
      title: '新的会话标题',
      source: 'llm',
    }));
    expect(result.current.state.sessions.find((s) => s.id === 'ses_demo')?.title).toBe('新的会话标题');
  });

  it('only applies title updates for the session the event belongs to', () => {
    const { result } = renderHook(() => useWorkspace(), { wrapper });
    const before = result.current.state.sessions.map((s) => s.title);
    act(() => result.current.applyEngineEvent({
      type: 'session_title',
      session_id: 'ses_missing',
      title: '不会生效',
      source: 'llm',
    }));
    expect(result.current.state.sessions.map((s) => s.title)).toEqual(before);
  });

  it('sets the direct title from the first user message and ignores follow-ups', () => {
    const { result } = renderHook(() => useWorkspace(), { wrapper });
    let sessionId = '';
    act(() => {
      const project = result.current.createProject('标题项目', '');
      const session = result.current.createSession(project.id, '新的协作会话', 'idle');
      sessionId = session.id;
      result.current.addUserMessage(session.id, '做一个工作台');
    });
    expect(result.current.state.sessions.find((s) => s.id === sessionId)?.title).toBe('做一个工作台');
    act(() => result.current.addUserMessage(sessionId, '再加一个导出按钮'));
    expect(result.current.state.sessions.find((s) => s.id === sessionId)?.title).toBe('做一个工作台');
  });

  it('assigns unique monotonic seq when consecutive user messages are added in the same tick', () => {
    const { result } = renderHook(() => useWorkspace(), { wrapper });
    let sessionId = '';
    let firstSeq = 0;
    let secondSeq = 0;
    act(() => {
      const project = result.current.createProject('seq 项目', '');
      const session = result.current.createSession(project.id, 'seq 测试', 'idle');
      sessionId = session.id;
      firstSeq = result.current.addUserMessage(session.id, '第一条').seq;
      secondSeq = result.current.addUserMessage(session.id, '第二条').seq;
    });
    expect(secondSeq).toBe(firstSeq + 1);
    const seqs = result.current.state.messages
      .filter((m) => m.session_id === sessionId)
      .map((m) => m.seq);
    expect(new Set(seqs).size).toBe(seqs.length);
  });

  it('creates a provisional title for long first messages until the summary arrives', () => {
    const { result } = renderHook(() => useWorkspace(), { wrapper });
    let sessionId = '';
    const prompt = '帮我做一个 Rust + React 的多智能体协作工作台，支持流式输出与提问卡片';
    act(() => {
      const project = result.current.createProject('标题项目', '');
      const session = result.current.createSession(project.id, prompt, 'running');
      sessionId = session.id;
      expect(session.title).toBe('帮我做一个 Rust + React 的多智能体');
      result.current.addUserMessage(session.id, prompt);
    });
    expect(result.current.state.sessions.find((s) => s.id === sessionId)?.title).toBe('帮我做一个 Rust + React 的多智能体');
    act(() => result.current.applyEngineEvent({
      type: 'session_title',
      session_id: sessionId,
      title: 'Rust React 多智能体协作工',
      source: 'fallback',
    }));
    expect(result.current.state.sessions.find((s) => s.id === sessionId)?.title).toBe('Rust React 多智能体协作工');
  });

  it('merges terminal deltas per stream and closes open lines on terminal_done', () => {
    const { result } = renderHook(() => useWorkspace(), { wrapper });
    act(() => {
      result.current.applyEngineEvent({
        type: 'terminal_output',
        session_id: 'ses_demo',
        stream: 'stdout',
        delta: 'docs/\n',
      });
      result.current.applyEngineEvent({
        type: 'terminal_output',
        session_id: 'ses_demo',
        stream: 'stdout',
        delta: 'models.rs\n',
      });
      result.current.applyEngineEvent({
        type: 'terminal_output',
        session_id: 'ses_demo',
        stream: 'stderr',
        delta: 'oops\n',
      });
    });
    let lines = result.current.state.terminal ?? [];
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatchObject({ stream: 'stdout', text: 'docs/\nmodels.rs\n', open: true });
    expect(lines[1]).toMatchObject({ stream: 'stderr', text: 'oops\n', open: true });

    act(() => {
      result.current.applyEngineEvent({
        type: 'terminal_done',
        session_id: 'ses_demo',
        command: 'ls',
        exit_code: 0,
      });
    });
    lines = result.current.state.terminal ?? [];
    expect(lines.every((l) => !l.open)).toBe(true);
  });

  it('only closes open terminal lines for the session in terminal_done', () => {
    const { result } = renderHook(() => useWorkspace(), { wrapper });
    act(() => {
      result.current.applyEngineEvent({
        type: 'terminal_output',
        session_id: 'ses_demo',
        stream: 'stdout',
        delta: 'demo\n',
      });
      result.current.applyEngineEvent({
        type: 'terminal_output',
        session_id: 'ses_other',
        stream: 'stdout',
        delta: 'other\n',
      });
      result.current.applyEngineEvent({
        type: 'terminal_done',
        session_id: 'ses_demo',
        command: 'ls',
        exit_code: 0,
      });
    });
    const lines = result.current.state.terminal ?? [];
    expect(lines.find((l) => l.session_id === 'ses_demo')?.open).toBe(false);
    expect(lines.find((l) => l.session_id === 'ses_other')?.open).toBe(true);
  });

  it('settles sessions, files, tasks and steps on session_done / error / interrupt', () => {
    const { result } = renderHook(() => useWorkspace(), { wrapper });
    act(() => {
      result.current.applyEngineEvent({
        type: 'session_status',
        session_id: 'ses_demo',
        status: 'running',
      });
      result.current.applyEngineEvent({
        type: 'file_update',
        file: {
          id: 'fil_demo_research',
          session_id: 'ses_demo',
          name: '调研报告.md',
          path: 'docs/调研报告.md',
          language: 'markdown',
          size_bytes: 1,
          summary: '',
          content: 'x',
          status: 'streaming',
          created_at: ts,
        },
      });
    });
    act(() => {
      result.current.applyEngineEvent({ type: 'session_done', session_id: 'ses_demo' });
    });
    expect(result.current.state.sessions.find((s) => s.id === 'ses_demo')?.status).toBe('done');
    expect(result.current.state.files.find((f) => f.id === 'fil_demo_research')?.status).toBe('done');

    // interrupt_session settles in-flight cards back to a stable state
    act(() => {
      result.current.applyEngineEvent({
        type: 'session_status',
        session_id: 'ses_demo',
        status: 'running',
      });
      result.current.interruptSession('ses_demo');
    });
    expect(result.current.state.sessions.find((s) => s.id === 'ses_demo')?.status).toBe('done');
    expect(
      result.current.state.messages
        .filter((m) => m.session_id === 'ses_demo')
        .every((m) => m.status !== 'streaming'),
    ).toBe(true);
  });

  it('marks streaming messages as error when an error event arrives', () => {
    const { result } = renderHook(() => useWorkspace(), { wrapper });
    const event: EngineEvent = { type: 'error', message: 'boom' };
    act(() => {
      result.current.applyEngineEvent({
        type: 'message_start',
        message: {
          id: 'msg_stream',
          session_id: 'ses_demo',
          seq: 200,
          role: 'agent',
          content: '',
          status: 'streaming',
          created_at: ts,
        },
      });
      result.current.applyEngineEvent(event);
    });
    expect(result.current.state.messages.find((m) => m.id === 'msg_stream')?.status).toBe('error');
  });

  it('keeps state unchanged when a non-terminating warning event arrives', () => {
    const { result } = renderHook(() => useWorkspace(), { wrapper });
    const before = result.current.state;
    act(() => {
      result.current.applyEngineEvent({
        type: 'warning',
        message: '阶段已回退演示文案',
        session_id: 'ses_demo',
      });
    });
    expect(result.current.state.sessions).toBe(before.sessions);
    expect(result.current.state.messages).toBe(before.messages);
    expect(result.current.state.files).toBe(before.files);
    expect(result.current.state.sessions.find((s) => s.id === 'ses_demo')?.status).toBe('done');
  });

  it('scopes an error event with session_id to that session only and settles its in-flight state', () => {
    const { result } = renderHook(() => useWorkspace(), { wrapper });
    let otherSessionId = '';
    let failedSessionId = '';
    act(() => {
      const project = result.current.createProject('隔离项目', '');
      otherSessionId = result.current.createSession(project.id, '另一个会话', 'running').id;
      failedSessionId = result.current.createSession(project.id, '出错会话', 'running').id;
    });
    act(() => {
      result.current.applyEngineEvent({
        type: 'task_update',
        task: { id: 'tsk_a', session_id: failedSessionId, seq: 1, title: 'A 任务', description: '', assignee_agent_id: 'coder', status: 'in_progress', created_at: ts, updated_at: ts },
      });
      result.current.applyEngineEvent({
        type: 'task_update',
        task: { id: 'tsk_b', session_id: otherSessionId, seq: 1, title: 'B 任务', description: '', assignee_agent_id: 'coder', status: 'in_progress', created_at: ts, updated_at: ts },
      });
      result.current.applyEngineEvent({
        type: 'step_update',
        step: { id: 'stp_a', session_id: failedSessionId, seq: 1, key: 'decompose', title: '拆解', detail: '', agent_id: 'lead', status: 'in_progress', created_at: ts, updated_at: ts },
      });
      result.current.applyEngineEvent({
        type: 'step_update',
        step: { id: 'stp_b', session_id: otherSessionId, seq: 1, key: 'decompose', title: '拆解', detail: '', agent_id: 'lead', status: 'in_progress', created_at: ts, updated_at: ts },
      });
      result.current.applyEngineEvent({
        type: 'file_created',
        file: { id: 'fil_a', session_id: failedSessionId, name: 'a.md', path: 'docs/a.md', language: 'markdown', size_bytes: 0, summary: '', content: '', status: 'streaming', created_at: ts },
      });
      result.current.applyEngineEvent({
        type: 'file_created',
        file: { id: 'fil_b', session_id: otherSessionId, name: 'b.md', path: 'docs/b.md', language: 'markdown', size_bytes: 0, summary: '', content: '', status: 'streaming', created_at: ts },
      });
    });
    act(() => {
      result.current.applyEngineEvent({ type: 'error', message: 'boom', session_id: failedSessionId });
    });
    const state = result.current.state;
    expect(state.sessions.find((s) => s.id === failedSessionId)?.status).toBe('done');
    expect(state.sessions.find((s) => s.id === otherSessionId)?.status).toBe('running');
    expect(state.tasks.find((t) => t.id === 'tsk_a')?.status).toBe('pending');
    expect(state.tasks.find((t) => t.id === 'tsk_b')?.status).toBe('in_progress');
    expect(state.steps.find((s) => s.id === 'stp_a')?.status).toBe('pending');
    expect(state.steps.find((s) => s.id === 'stp_b')?.status).toBe('in_progress');
    expect(state.files.find((f) => f.id === 'fil_a')?.status).toBe('done');
    expect(state.files.find((f) => f.id === 'fil_b')?.status).toBe('streaming');
  });

  it('orders projects by updated_at descending and moves an updated project to the front', () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
      const { result } = renderHook(() => useWorkspace(), { wrapper });
      let firstId = '';
      let secondId = '';
      act(() => {
        firstId = result.current.createProject('项目一', '').id;
        vi.setSystemTime(new Date('2026-01-01T00:00:01.000Z'));
        secondId = result.current.createProject('项目二', '').id;
      });
      expect(result.current.state.projects.map((p) => p.id).indexOf(secondId)).toBeLessThan(
        result.current.state.projects.map((p) => p.id).indexOf(firstId),
      );

      act(() => {
        vi.setSystemTime(new Date('2026-01-01T00:00:02.000Z'));
        result.current.updateProject(firstId, { name: '项目一（改）' });
      });
      expect(result.current.state.projects.map((p) => p.id).indexOf(firstId)).toBeLessThan(
        result.current.state.projects.map((p) => p.id).indexOf(secondId),
      );
      expect(result.current.state.projects.find((p) => p.id === firstId)?.updated_at).toBe(
        '2026-01-01T00:00:02.000Z',
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('records local file versions and supports version lookup and rollback in demo mode', async () => {
    window.localStorage.clear();
    const { result } = renderHook(() => useWorkspace(), { wrapper });
    const fileId = 'fil_demo_research';
    const original = result.current.state.files.find((f) => f.id === fileId)!;

    // Seeded demo file ships with two historical versions (v1 draft, v2 current).
    const seeded = await result.current.listFileVersions(fileId);
    expect(seeded.map((v) => v.version)).toEqual([2, 1]);
    const seededV1 = await result.current.getFileVersion(fileId, 1);
    expect(seededV1.content).toContain('建议先完成前端原型与核心对话流程');
    expect(seededV1.content).not.toBe(original.content);

    // file_update records a new version with the updated content.
    const nextContent = `${original.content}\n新增一行`;
    act(() =>
      result.current.applyEngineEvent({
        type: 'file_update',
        file: { ...original, content: nextContent, size_bytes: nextContent.length },
      }),
    );
    const afterUpdate = await result.current.listFileVersions(fileId);
    expect(afterUpdate.map((v) => v.version)).toEqual([3, 2, 1]);
    const latest = await result.current.getFileVersion(fileId, 3);
    expect(latest.content).toBe(nextContent);
    expect(latest.source).toBe('model');

    // Rollback restores v1 content, appends a rollback version, and updates the file.
    let rolledMeta: FileVersionMeta | undefined;
    await act(async () => {
      rolledMeta = await result.current.rollbackFileVersion(fileId, 1);
    });
    expect(rolledMeta).toMatchObject({ version: 4, source: 'rollback', summary: '回滚到 v1' });
    expect(result.current.state.files.find((f) => f.id === fileId)?.content).toBe(seededV1.content);
    const afterRollback = await result.current.listFileVersions(fileId);
    expect(afterRollback[0]).toMatchObject({
      version: 4,
      source: 'rollback',
      summary: '回滚到 v1',
    });
    const detail = await result.current.getFileVersion(fileId, 4);
    expect(detail.content).toBe(seededV1.content);
  });

  it('saves manual code-panel edits as a new local user version', async () => {
    window.localStorage.clear();
    const { result } = renderHook(() => useWorkspace(), { wrapper });
    const fileId = 'fil_demo_research';
    const original = result.current.state.files.find((f) => f.id === fileId)!;
    const edited = `${original.content}\n手动补充一行`;
    let savedMeta: FileVersionMeta | undefined;
    await act(async () => {
      savedMeta = await result.current.saveFileContent(fileId, edited);
    });
    expect(savedMeta).toMatchObject({ source: 'user', summary: '手动编辑保存' });
    const current = result.current.state.files.find((f) => f.id === fileId)!;
    expect(current.content).toBe(edited);
    expect(current.size_bytes).toBe(new TextEncoder().encode(edited).length);
    const versions = await result.current.listFileVersions(fileId);
    expect(versions[0]).toMatchObject({
      version: savedMeta!.version,
      source: 'user',
      summary: '手动编辑保存',
    });
    const detail = await result.current.getFileVersion(fileId, savedMeta!.version);
    expect(detail.content).toBe(edited);
  });
});

describe('workspace 阶段 1 回归：收尾与隔离', () => {
  it('settles running tools and runs on interrupt without touching other sessions', () => {
    const { result } = renderHook(() => useWorkspace(), { wrapper });
    let sessionId = '';
    act(() => {
      const project = result.current.createProject('收尾测试', '');
      const session = result.current.createSession(project.id, '测试会话', 'running');
      sessionId = session.id;
      result.current.applyEngineEvent({
        type: 'message_start',
        message: {
          id: 'msg_settle',
          session_id: sessionId,
          seq: 1,
          role: 'agent',
          agent_id: 'lead',
          content: '',
          status: 'streaming',
          created_at: ts,
        },
      });
      result.current.applyEngineEvent({
        type: 'tool_update',
        message_id: 'msg_settle',
        tool: {
          id: 'tool_running',
          name: 'run_command',
          action: '运行命令',
          target: 'python3 app.py',
          status: 'running',
          started_at: ts,
        },
      });
      result.current.applyEngineEvent({
        type: 'run_started',
        run: {
          id: 'run_settle',
          session_id: sessionId,
          command: 'python3 app.py',
          status: 'running',
          output: '',
          runtime: 'podman',
          created_at: ts,
        },
      });
      // 另一个会话的运行不应被本次中断影响。
      result.current.applyEngineEvent({
        type: 'run_started',
        run: {
          id: 'run_other',
          session_id: 'ses_other',
          command: 'echo other',
          status: 'running',
          output: '',
          runtime: 'podman',
          created_at: ts,
        },
      });
    });
    act(() => result.current.interruptSession(sessionId));

    const message = result.current.state.messages.find((m) => m.id === 'msg_settle')!;
    expect(message.status).toBe('done');
    expect(message.tools?.[0].status).toBe('error');
    expect(message.tools?.[0].finished_at).toBeTruthy();
    const toolSegment = message.segments?.find((seg) => seg.type === 'tool');
    expect(toolSegment?.tool?.status).toBe('error');
    expect(result.current.state.runs?.find((r) => r.id === 'run_settle')).toMatchObject({
      status: 'failed',
    });
    expect(result.current.state.runs?.find((r) => r.id === 'run_other')?.status).toBe('running');
  });

  it('settles tools and runs only for the errored session', () => {
    const { result } = renderHook(() => useWorkspace(), { wrapper });
    let sessionId = '';
    act(() => {
      const project = result.current.createProject('错误收尾', '');
      sessionId = result.current.createSession(project.id, '出错会话', 'running').id;
      result.current.applyEngineEvent({
        type: 'message_start',
        message: {
          id: 'msg_err',
          session_id: sessionId,
          seq: 1,
          role: 'agent',
          agent_id: 'lead',
          content: '',
          status: 'streaming',
          created_at: ts,
        },
      });
      result.current.applyEngineEvent({
        type: 'tool_update',
        message_id: 'msg_err',
        tool: {
          id: 'tool_err',
          name: 'read_file',
          action: '读取文件',
          target: 'a.md',
          status: 'running',
          started_at: ts,
        },
      });
      result.current.applyEngineEvent({
        type: 'run_started',
        run: {
          id: 'run_err',
          session_id: sessionId,
          command: 'python3 app.py',
          status: 'running',
          output: '',
          runtime: 'podman',
          created_at: ts,
        },
      });
    });
    act(() => result.current.applyEngineEvent({ type: 'error', message: 'boom', session_id: sessionId }));
    const message = result.current.state.messages.find((m) => m.id === 'msg_err')!;
    expect(message.status).toBe('error');
    expect(message.tools?.[0].status).toBe('error');
    expect(result.current.state.runs?.find((r) => r.id === 'run_err')?.status).toBe('failed');
  });

  it('settles running runs on session_done without touching other sessions', () => {
    const { result } = renderHook(() => useWorkspace(), { wrapper });
    let sessionId = '';
    act(() => {
      const project = result.current.createProject('结束结算', '');
      sessionId = result.current.createSession(project.id, '结束结算会话', 'running').id;
      for (const [id, sid] of [
        ['run_done_target', sessionId],
        ['run_done_other', 'ses_other'],
      ] as const) {
        result.current.applyEngineEvent({
          type: 'run_started',
          run: {
            id,
            session_id: sid,
            command: 'python3 app.py',
            status: 'running',
            output: '',
            runtime: 'podman',
            created_at: ts,
          },
        });
      }
    });
    act(() => result.current.applyEngineEvent({ type: 'session_done', session_id: sessionId }));
    expect(result.current.state.runs?.find((r) => r.id === 'run_done_target')?.status).toBe('failed');
    expect(result.current.state.runs?.find((r) => r.id === 'run_done_other')?.status).toBe('running');
  });

  it('settles streaming messages, tools and open terminal lines on session_done for that session only', () => {
    const { result } = renderHook(() => useWorkspace(), { wrapper });
    let sessionId = '';
    act(() => {
      const project = result.current.createProject('结束结算消息', '');
      sessionId = result.current.createSession(project.id, '结束结算会话', 'running').id;
    });
    act(() => {
      for (const [msgId, sid] of [
        ['msg_done_target', sessionId],
        ['msg_done_other', 'ses_other'],
      ] as const) {
        result.current.applyEngineEvent({
          type: 'message_start',
          message: {
            id: msgId,
            session_id: sid,
            seq: 1,
            role: 'agent',
            agent_id: 'lead',
            content: '',
            status: 'streaming',
            created_at: ts,
          },
        });
      }
      result.current.applyEngineEvent({
        type: 'tool_update',
        message_id: 'msg_done_target',
        tool: {
          id: 'tool_done_target',
          name: 'read_file',
          action: '读取文件',
          target: 'a.md',
          status: 'running',
          started_at: ts,
        },
      });
      result.current.applyEngineEvent({
        type: 'terminal_output',
        session_id: sessionId,
        stream: 'stdout',
        delta: 'done\n',
      });
      result.current.applyEngineEvent({
        type: 'terminal_output',
        session_id: 'ses_other',
        stream: 'stdout',
        delta: 'other\n',
      });
    });
    act(() => result.current.applyEngineEvent({ type: 'session_done', session_id: sessionId }));

    const target = result.current.state.messages.find((m) => m.id === 'msg_done_target')!;
    expect(target.status).toBe('done');
    expect(target.tools?.[0].status).toBe('error');
    expect(target.tools?.[0].finished_at).toBeTruthy();
    expect(result.current.state.messages.find((m) => m.id === 'msg_done_other')?.status).toBe(
      'streaming',
    );
    const terminal = result.current.state.terminal ?? [];
    expect(terminal.find((l) => l.session_id === sessionId)?.open).toBe(false);
    expect(terminal.find((l) => l.session_id === 'ses_other')?.open).toBe(true);
  });

  it('closes open terminal lines on error, scoped by session_id or globally when absent', () => {
    const { result } = renderHook(() => useWorkspace(), { wrapper });
    act(() => {
      result.current.applyEngineEvent({
        type: 'terminal_output',
        session_id: 'ses_demo',
        stream: 'stdout',
        delta: 'demo\n',
      });
      result.current.applyEngineEvent({
        type: 'terminal_output',
        session_id: 'ses_other',
        stream: 'stderr',
        delta: 'other\n',
      });
    });
    act(() =>
      result.current.applyEngineEvent({ type: 'error', message: 'boom', session_id: 'ses_demo' }),
    );
    let terminal = result.current.state.terminal ?? [];
    expect(terminal.find((l) => l.session_id === 'ses_demo')?.open).toBe(false);
    expect(terminal.find((l) => l.session_id === 'ses_other')?.open).toBe(true);

    act(() => result.current.applyEngineEvent({ type: 'error', message: 'all down' }));
    terminal = result.current.state.terminal ?? [];
    expect(terminal.every((l) => !l.open)).toBe(true);
  });

  it('ignores unattributable run_output events instead of attaching them to the active session', () => {
    const { result } = renderHook(() => useWorkspace(), { wrapper });
    const before = result.current.state.runs;
    act(() =>
      result.current.applyEngineEvent({
        type: 'run_output',
        run_id: 'run_unknown',
        stream: 'stdout',
        delta: 'orphan\n',
      }),
    );
    expect(result.current.state.runs).toBe(before);
  });

  it('clears terminal lines per session when a session id is given', () => {
    const { result } = renderHook(() => useWorkspace(), { wrapper });
    act(() => {
      result.current.applyEngineEvent({
        type: 'terminal_output',
        session_id: 'ses_demo',
        stream: 'stdout',
        delta: 'demo\n',
      });
      result.current.applyEngineEvent({
        type: 'terminal_output',
        session_id: 'ses_other',
        stream: 'stdout',
        delta: 'other\n',
      });
    });
    expect(result.current.state.terminal).toHaveLength(2);
    act(() => result.current.clearTerminal('ses_demo'));
    expect(result.current.state.terminal).toHaveLength(1);
    expect(result.current.state.terminal?.[0]?.session_id).toBe('ses_other');
    act(() => result.current.clearTerminal());
    expect(result.current.state.terminal).toEqual([]);
  });
});

describe('workspace persistence throttle and actual run source', () => {
  it(`writes localStorage at least once per ${PERSIST_THROTTLE_MS}ms during continuous streaming deltas`, () => {
    vi.useFakeTimers();
    try {
      window.localStorage.clear();
      const { result, unmount } = renderHook(() => useWorkspace(), { wrapper });
      act(() => {
        result.current.applyEngineEvent({
          type: 'message_start',
          message: {
            id: 'msg_persist',
            session_id: 'ses_demo',
            seq: 999,
            role: 'agent',
            agent_id: 'lead',
            content: '',
            status: 'streaming',
            created_at: ts,
          },
        });
      });
      for (let i = 0; i < 8; i += 1) {
        act(() => {
          vi.advanceTimersByTime(100);
          result.current.applyEngineEvent({
            type: 'message_delta',
            message_id: 'msg_persist',
            delta: String(i),
          });
        });
      }
      // 连续流式 800ms：旧 debounce 会一直被重置而从未写入；节流后 500ms 内已写盘。
      const mid = window.localStorage.getItem(STORAGE_KEY);
      expect(mid).not.toBeNull();
      expect(mid).toContain('msg_persist');
      act(() => {
        vi.advanceTimersByTime(PERSIST_THROTTLE_MS);
      });
      const finalSaved = window.localStorage.getItem(STORAGE_KEY);
      expect(finalSaved).not.toBeNull();
      expect(finalSaved).toContain('"content":"01234567"');
      unmount();
    } finally {
      vi.useRealTimers();
    }
  });

  it('records local file versions for mock-sourced events even when a remote endpoint is configured', () => {
    vi.stubEnv('VITE_AGUI_ENDPOINT', 'http://127.0.0.1:8080/api/ag-ui');
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockRejectedValue(new TypeError('Failed to fetch'));
    try {
      const { result } = renderHook(() => useWorkspace(), { wrapper });
      const mockFile: FileArtifact = {
        id: 'fil_mock_source',
        session_id: 'ses_demo',
        name: 'mock.md',
        path: 'docs/mock.md',
        language: 'markdown',
        size_bytes: 11,
        summary: 'mock',
        content: 'mock content',
        status: 'done',
        created_at: ts,
      };
      const remoteFile: FileArtifact = { ...mockFile, id: 'fil_remote_source' };
      act(() => {
        result.current.applyEngineEvent(
          { type: 'file_created', file: mockFile },
          { source: 'mock' },
        );
        result.current.applyEngineEvent(
          { type: 'file_created', file: remoteFile },
          { source: 'remote' },
        );
      });
      expect(
        result.current.state.file_versions?.some((v) => v.file_id === 'fil_mock_source'),
      ).toBe(true);
      expect(
        result.current.state.file_versions?.some((v) => v.file_id === 'fil_remote_source'),
      ).toBe(false);
    } finally {
      fetchSpy.mockRestore();
      vi.unstubAllEnvs();
    }
  });

  it('falls back to local file versions and reports degradation when the remote version request fails', async () => {
    vi.stubEnv('VITE_AGUI_ENDPOINT', 'http://127.0.0.1:8080/api/ag-ui');
    resetRemoteState();
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url.endsWith('/api/health')) {
        return json({ status: 'ok' });
      }
      if (url.endsWith('/api/projects') || url.endsWith('/api/sessions')) {
        return json([]);
      }
      if (url.includes('/api/files/fil_demo_research/versions/1')) {
        return json({ error: { code: 'internal_error', message: 'version down' } }, 500);
      }
      return json([]);
    });
    try {
      const { result } = renderHook(() => useWorkspace(), { wrapper });
      await waitFor(() => expect(result.current.remoteLoading).toBe(false));
      const version = await result.current.getFileVersion('fil_demo_research', 1);
      expect(version.content).toContain('建议先完成前端原型与核心对话流程');
      await waitFor(() => expect(result.current.remoteFallback).toBe('version down'));
    } finally {
      fetchSpy.mockRestore();
      vi.unstubAllEnvs();
      resetRemoteState();
    }
  });

  it('propagates 429/503 version list and detail rejections without falling back to stale local cache', async () => {
    vi.stubEnv('VITE_AGUI_ENDPOINT', 'http://127.0.0.1:8080/api/ag-ui');
    resetRemoteState();
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url.endsWith('/api/health')) {
        return json({ status: 'ok' });
      }
      if (url.endsWith('/api/projects') || url.endsWith('/api/sessions')) {
        return json([]);
      }
      if (url.endsWith('/api/files/fil_demo_research/versions')) {
        return json({ error: { code: 'rate_limited', message: '请求过于频繁' } }, 429);
      }
      if (url.endsWith('/api/files/fil_demo_research/versions/1')) {
        return json({ error: { code: 'unavailable', message: '版本服务暂不可用' } }, 503);
      }
      return json([]);
    });
    try {
      const { result } = renderHook(() => useWorkspace(), { wrapper });
      await waitFor(() => expect(result.current.remoteLoading).toBe(false));
      await expect(result.current.listFileVersions('fil_demo_research')).rejects.toThrow(
        '请求过于频繁',
      );
      await expect(result.current.getFileVersion('fil_demo_research', 1)).rejects.toThrow(
        '版本服务暂不可用',
      );
      // 业务拒绝不标记后端降级、不展示回退提示。
      expect(result.current.remoteFallback).toBeNull();
      expect(result.current.remoteFallbackTitle).toBeNull();
    } finally {
      fetchSpy.mockRestore();
      vi.unstubAllEnvs();
      resetRemoteState();
    }
  });

  it('reports 401 on version requests as an auth prompt and still rejects the caller', async () => {
    vi.stubEnv('VITE_AGUI_ENDPOINT', 'http://127.0.0.1:8080/api/ag-ui');
    resetRemoteState();
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url.endsWith('/api/health')) {
        return json({ status: 'ok' });
      }
      if (url.endsWith('/api/projects') || url.endsWith('/api/sessions')) {
        return json([]);
      }
      if (url.includes('/api/files/fil_demo_research/versions')) {
        return json({ error: { code: 'unauthorized', message: '缺少或无效的访问令牌' } }, 401);
      }
      return json([]);
    });
    try {
      const { result } = renderHook(() => useWorkspace(), { wrapper });
      await waitFor(() => expect(result.current.remoteLoading).toBe(false));
      await expect(result.current.listFileVersions('fil_demo_research')).rejects.toThrow();
      await waitFor(() => expect(result.current.remoteFallbackTitle).toBe('需要访问令牌'));
    } finally {
      fetchSpy.mockRestore();
      vi.unstubAllEnvs();
      resetRemoteState();
    }
  });
});

describe('workspace remote write recovery and conflicts', () => {
  const remoteProject: Project = {
    id: 'prj_unit_remote',
    name: '远端项目',
    description: '',
    instructions: '',
    created_at: ts,
    updated_at: ts,
  };
  const remoteSession: Session = {
    id: 'ses_unit_remote',
    project_id: remoteProject.id,
    title: '远端会话',
    status: 'done',
    created_at: ts,
    updated_at: ts,
  };

  function mockRemoteBackend() {
    const state = {
      projects: [remoteProject] as Project[],
      sessions: [remoteSession] as Session[],
      healthy: true,
      failProjectCreate: false,
      patchProjectStatus: 0,
    };
    const calls: Array<{ method: string; path: string }> = [];
    const spy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = new URL(String(input));
      const method = (init?.method ?? 'GET').toUpperCase();
      const path = url.pathname;
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ method, path });
      if (path === '/api/health') {
        return state.healthy
          ? json({ status: 'ok' })
          : json({ error: { code: 'internal_error', message: 'down' } }, 500);
      }
      if (path === '/api/projects' && method === 'GET') return json(state.projects);
      if (path === '/api/sessions' && method === 'GET') return json(state.sessions);
      if (path === '/api/projects' && method === 'POST') {
        if (state.failProjectCreate) {
          return json({ error: { code: 'internal_error', message: '写入暂时失败' } }, 500);
        }
        const created: Project = {
          id: (body?.id as string) ?? 'prj_created',
          name: body?.name as string,
          description: (body?.description as string) ?? '',
          instructions: '',
          created_at: ts,
          updated_at: ts,
        };
        state.projects = [created, ...state.projects];
        return json(created, 201);
      }
      if (path.startsWith('/api/projects/') && method === 'PATCH') {
        if (state.patchProjectStatus >= 400) {
          return json(
            {
              error: {
                code: state.patchProjectStatus === 409 ? 'conflict' : 'not_found',
                message: state.patchProjectStatus === 409 ? '项目已被他人修改' : '项目不存在',
              },
            },
            state.patchProjectStatus,
          );
        }
        const id = path.split('/').pop()!;
        const current = state.projects.find((p) => p.id === id);
        if (!current) return json({ error: { code: 'not_found', message: '项目不存在' } }, 404);
        const updated = { ...current, ...(body as Partial<Project>) };
        state.projects = state.projects.map((p) => (p.id === id ? updated : p));
        return json(updated);
      }
      if (path.startsWith('/api/projects/') && method === 'DELETE') {
        const id = path.split('/').pop()!;
        if (!state.projects.some((p) => p.id === id)) {
          return json({ error: { code: 'not_found', message: '项目不存在' } }, 404);
        }
        state.projects = state.projects.filter((p) => p.id !== id);
        state.sessions = state.sessions.filter((s) => s.project_id !== id);
        return new Response(null, { status: 204 });
      }
      if (path === '/api/sessions' && method === 'POST') {
        const created: Session = {
          id: (body?.id as string) ?? 'ses_created',
          project_id: body?.project_id as string,
          title: (body?.title as string) ?? '新的协作会话',
          status: 'idle',
          created_at: ts,
          updated_at: ts,
        };
        state.sessions = [created, ...state.sessions];
        return json(created, 201);
      }
      return json([]);
    });
    return { state, calls, spy };
  }

  beforeEach(() => {
    setupRemoteTestEnv();
  });

  afterEach(() => {
    teardownRemoteTestEnv();
  });

  it('replays a failed remote create on refresh without losing the local project and session', async () => {
    const backend = mockRemoteBackend();
    backend.state.failProjectCreate = true;
    const { result } = renderHook(() => useWorkspace(), { wrapper });
    await waitFor(() => expect(result.current.remoteLoading).toBe(false));

    let projectId = '';
    let sessionId = '';
    act(() => {
      const created = result.current.createProject('失败重放项目', '');
      projectId = created.id;
      sessionId = result.current.createSession(created.id, '失败重放会话', 'idle').id;
    });
    await waitFor(() => expect(result.current.remoteFallback).toBe('写入暂时失败'));
    expect(result.current.state.projects.some((p) => p.id === projectId)).toBe(true);
    expect(result.current.state.sessions.some((s) => s.id === sessionId)).toBe(true);

    backend.state.failProjectCreate = false;
    await act(async () => {
      await result.current.refreshRemoteWorkspace();
    });
    expect(backend.state.projects.some((p) => p.id === projectId)).toBe(true);
    expect(backend.state.sessions.some((s) => s.id === sessionId)).toBe(true);
    expect(result.current.state.projects.some((p) => p.id === projectId)).toBe(true);
    expect(result.current.state.sessions.some((s) => s.id === sessionId)).toBe(true);
    expect(result.current.remoteFallback).toBeNull();
  });

  it('reverts a local optimistic project edit when the remote update conflicts (409)', async () => {
    const backend = mockRemoteBackend();
    backend.state.patchProjectStatus = 409;
    const { result } = renderHook(() => useWorkspace(), { wrapper });
    await waitFor(() => expect(result.current.remoteLoading).toBe(false));

    act(() => result.current.updateProject(remoteProject.id, { name: '本地冲突修改' }));
    expect(result.current.state.projects.find((p) => p.id === remoteProject.id)?.name).toBe(
      '本地冲突修改',
    );
    await waitFor(() =>
      expect(result.current.state.projects.find((p) => p.id === remoteProject.id)?.name).toBe(
        '远端项目',
      ),
    );
    expect(result.current.remoteFallback).toBeNull();
  });

  it('keeps remote delete 404 idempotent without refetching or degrading', async () => {
    const backend = mockRemoteBackend();
    const { result } = renderHook(() => useWorkspace(), { wrapper });
    await waitFor(() => expect(result.current.remoteLoading).toBe(false));

    backend.state.projects = [];
    act(() => result.current.deleteProject(remoteProject.id));
    await waitFor(() =>
      expect(
        backend.calls.some(
          (c) => c.method === 'DELETE' && c.path === `/api/projects/${remoteProject.id}`,
        ),
      ).toBe(true),
    );
    await act(async () => {
      await result.current.waitForRemoteWrites();
    });
    expect(result.current.state.projects.some((p) => p.id === remoteProject.id)).toBe(false);
    expect(result.current.remoteFallback).toBeNull();
    expect(
      backend.calls.filter((c) => c.method === 'GET' && c.path === '/api/projects'),
    ).toHaveLength(1);
  });
});
