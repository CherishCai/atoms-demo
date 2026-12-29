import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  composeRunCommand,
  defaultRunCommand,
  fetchPreview,
  mockPreviewHtml,
  previewFrameUrl,
  runArtifact,
  runTerminalCommand,
  sandboxLabel,
  startPreview,
  stopPreview,
} from '@/lib/sandboxClient';
import type { EngineEvent, FileArtifact, RunRecord } from '@/lib/types';

const ts = '2026-01-01T00:00:00.000Z';

function file(overrides: Partial<FileArtifact> = {}): FileArtifact {
  return {
    id: 'fil_1',
    session_id: 'ses_demo',
    name: '调研报告.md',
    path: 'docs/调研报告.md',
    language: 'markdown',
    size_bytes: 10,
    summary: '',
    content: '# 报告\nline a\nline b',
    status: 'done',
    created_at: ts,
    ...overrides,
  };
}

function run(overrides: Partial<RunRecord> = {}): RunRecord {
  return {
    id: 'run_1',
    session_id: 'ses_demo',
    command: 'ls',
    status: 'success',
    output: '',
    exit_code: 0,
    runtime: 'podman',
    created_at: ts,
    ...overrides,
  };
}

describe('defaultRunCommand', () => {
  it('derives a command per artifact type using the workspace-relative path', () => {
    expect(defaultRunCommand(file({ name: 'models.rs', path: 'rust-backend/src/models.rs' }))).toBe(
      "rustc --crate-type bin -o /tmp/app 'rust-backend/src/models.rs' && /tmp/app",
    );
    expect(defaultRunCommand(file({ name: '调研报告.md', path: 'docs/调研报告.md' }))).toBe(
      "wc -l 'docs/调研报告.md' && head -n 20 'docs/调研报告.md'",
    );
    expect(defaultRunCommand(file({ name: 'todo.py', path: 'scripts/todo.py' }))).toBe(
      "python3 'scripts/todo.py'",
    );
    expect(defaultRunCommand(file({ name: 'index.js', path: 'web/index.js' }))).toBe(
      "node 'web/index.js'",
    );
    expect(defaultRunCommand(file({ name: 'tool.mjs', path: '../tools/tool.mjs' }))).toBe(
      "node 'tools/tool.mjs'",
    );
    expect(defaultRunCommand(file({ name: 'data.json', path: 'data.json' }))).toBe(
      "cat 'data.json' | head -n 40",
    );
    expect(defaultRunCommand(file({ name: 'notes.txt', path: 'notes/notes.txt' }))).toBe(
      "ls -la && head -n 30 'notes/notes.txt'",
    );
    // 路径穿越被剔除，缺失路径时回退到文件名。
    expect(defaultRunCommand(file({ name: 'x.txt', path: '../etc/passwd' }))).toBe(
      "ls -la && head -n 30 'etc/passwd'",
    );
    expect(defaultRunCommand(file({ name: 'plain', path: '' }))).toBe(
      "ls -la && head -n 30 'plain'",
    );
  });

  it("single-quote escapes paths containing ' the same way as the backend", () => {
    expect(defaultRunCommand(file({ name: "it's.py", path: "scripts/it's.py" }))).toBe(
      "python3 'scripts/it'\\''s.py'",
    );
    expect(defaultRunCommand(file({ name: "it's.md", path: "docs/it's.md" }))).toBe(
      "wc -l 'docs/it'\\''s.md' && head -n 20 'docs/it'\\''s.md'",
    );
    expect(defaultRunCommand(file({ name: "it's.rs", path: "src/it's.rs" }))).toBe(
      "rustc --crate-type bin -o /tmp/app 'src/it'\\''s.rs' && /tmp/app",
    );
    expect(defaultRunCommand(file({ name: 'notes.txt', path: "notes/a'b'c.txt" }))).toBe(
      "ls -la && head -n 30 'notes/a'\\''b'\\''c.txt'",
    );
  });
});

describe('composeRunCommand', () => {
  const py = file({ name: 'sales_stats.py', path: 'scripts/sales_stats.py', language: 'python' });

  it('appends trimmed arguments to the default command', () => {
    expect(composeRunCommand(py)).toBe("python3 'scripts/sales_stats.py'");
    expect(composeRunCommand(py, { args: '  data/sales.csv --top 10  ' })).toBe(
      "python3 'scripts/sales_stats.py' data/sales.csv --top 10",
    );
  });

  it('uses a full command override when provided', () => {
    expect(
      composeRunCommand(py, {
        args: 'ignored',
        command: "  python3 scripts/sales_stats.py data/sales.csv --category-col 品类  ",
      }),
    ).toBe('python3 scripts/sales_stats.py data/sales.csv --category-col 品类');
    // 仅空白命令视为未提供，回退默认命令 + 参数。
    expect(composeRunCommand(py, { command: '   ', args: '--help' })).toBe(
      "python3 'scripts/sales_stats.py' --help",
    );
  });
});

describe('sandboxLabel', () => {
  it('describes simulated, podman and docker runs', () => {
    expect(sandboxLabel(run({ runtime: 'simulated' }))).toBe('模拟运行（未检测到 podman / docker）');
    expect(sandboxLabel(run({ runtime: 'rejected', container_id: null }))).toBe('命令被沙箱拒绝');
    expect(sandboxLabel(run({ runtime: 'podman', container_id: 'atoms-sbx-sesdemo' }))).toBe(
      'Podman 容器 · atoms-sbx-sesdemo',
    );
    expect(sandboxLabel(run({ runtime: 'docker', container_id: null }))).toBe('Docker 容器');
    expect(sandboxLabel(run({ runtime: 'custom', container_id: 'c1' }))).toBe('custom 容器 · c1');
    expect(sandboxLabel(null)).toBe('Podman 容器');
    expect(sandboxLabel(null, 'docker')).toBe('Docker 容器');
  });
});

describe('runArtifact (mock stream)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  async function runToCompletion(
    opts: Omit<Parameters<typeof runArtifact>[0], 'emit'>,
  ): Promise<EngineEvent[]> {
    const events: EngineEvent[] = [];
    const promise = runArtifact({ ...opts, emit: (e) => events.push(e) });
    await vi.advanceTimersByTimeAsync(30_000);
    await promise;
    return events;
  }

  it('streams run_started → run_output → run_finished for a markdown file', async () => {
    const events = await runToCompletion({ sessionId: 'ses_demo', file: file() });
    expect(events[0]).toMatchObject({
      type: 'run_started',
      run: {
        status: 'running',
        runtime: 'podman',
        container_id: 'atoms-sbx-sesdemo',
        command: "wc -l 'docs/调研报告.md' && head -n 20 'docs/调研报告.md'",
      },
    });
    const outputs = events.filter((e) => e.type === 'run_output');
    expect(outputs.length).toBeGreaterThan(1);
    expect(events[events.length - 1]).toMatchObject({
      type: 'run_finished',
      run: { status: 'success', exit_code: 0 },
    });
    const finished = events[events.length - 1];
    if (finished.type === 'run_finished') {
      expect(finished.run.output).toContain('3 调研报告.md');
      expect(finished.run.output).toContain('# 报告');
    }
  });

  it('compiles a Rust file and reports the struct field count', async () => {
    const rs = file({
      name: 'models.rs',
      path: 'rust-backend/src/models.rs',
      language: 'rust',
      content: 'pub struct Task {\n    pub id: String,\n    pub seq: i64,\n}',
    });
    const events = await runToCompletion({ sessionId: 'ses_demo', file: rs });
    const finished = events[events.length - 1];
    expect(finished).toMatchObject({ type: 'run_finished', run: { status: 'success', exit_code: 0 } });
    if (finished.type === 'run_finished') {
      expect(finished.run.output).toContain('Compiling models v0.1.0');
      expect(finished.run.output).toContain('运行通过：Task 共 2 个字段');
    }
  });

  it('fails with exit code 1 when the file contains compile_error!', async () => {
    const rs = file({
      name: 'broken.rs',
      language: 'rust',
      content: 'compile_error!("nope");',
    });
    const events = await runToCompletion({ sessionId: 'ses_demo', file: rs });
    const finished = events[events.length - 1];
    expect(finished).toMatchObject({
      type: 'run_finished',
      run: { status: 'failed', exit_code: 1 },
    });
    if (finished.type === 'run_finished') {
      expect(finished.run.output).toContain('error: could not compile');
    }
  });

  it('fails when a custom command contains fail', async () => {
    const events = await runToCompletion({
      sessionId: 'ses_demo',
      file: file(),
      command: 'run-fail',
    });
    expect(events[events.length - 1]).toMatchObject({
      type: 'run_finished',
      run: { status: 'failed', exit_code: 1, command: 'run-fail' },
    });
  });
});

describe('runTerminalCommand (mock stream)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  async function runCommand(
    command: string,
    files: FileArtifact[] = [file()],
  ): Promise<EngineEvent[]> {
    const events: EngineEvent[] = [];
    const promise = runTerminalCommand({
      sessionId: 'ses_demo',
      command,
      files,
      emit: (e) => events.push(e),
    });
    await vi.advanceTimersByTimeAsync(30_000);
    await promise;
    return events;
  }

  function finalText(events: EngineEvent[]): string {
    return events
      .filter((e) => e.type === 'terminal_output')
      .map((e) => (e.type === 'terminal_output' ? e.delta : ''))
      .join('');
  }

  it('answers pwd, whoami and ls from the mock shell', async () => {
    const pwd = await runCommand('pwd');
    expect(finalText(pwd)).toContain('/workspace');
    expect(pwd[pwd.length - 1]).toMatchObject({
      type: 'terminal_done',
      command: 'pwd',
      exit_code: 0,
    });

    const ls = await runCommand('ls');
    expect(finalText(ls)).toContain('docs/');
    expect(finalText(ls)).toContain('docs/调研报告.md');
    expect(ls[ls.length - 1]).toMatchObject({ type: 'terminal_done', exit_code: 0 });
  });

  it('reads a known file and reports missing files with exit code 1', async () => {
    const cat = await runCommand('cat 调研报告.md');
    expect(finalText(cat)).toContain('# 报告');
    expect(cat[cat.length - 1]).toMatchObject({ type: 'terminal_done', exit_code: 0 });

    const missing = await runCommand('cat missing.md');
    const outputs = missing.filter((e) => e.type === 'terminal_output');
    expect(outputs.some((e) => e.type === 'terminal_output' && e.stream === 'stderr')).toBe(true);
    expect(finalText(missing)).toContain('No such file or directory');
    expect(missing[missing.length - 1]).toMatchObject({ type: 'terminal_done', exit_code: 1 });
  });

  it('reports unknown commands with exit code 127', async () => {
    const events = await runCommand('foobar');
    expect(finalText(events)).toContain('sh: 1: foobar: not found');
    expect(events[events.length - 1]).toMatchObject({
      type: 'terminal_done',
      command: 'foobar',
      exit_code: 127,
    });
  });

  it('supports echo, wc and rustc', async () => {
    const echo = await runCommand('echo hello world');
    expect(finalText(echo)).toBe('hello world\n');

    const wc = await runCommand('wc -l 调研报告.md');
    expect(finalText(wc)).toBe('3 调研报告.md\n');

    const rustc = await runCommand('rustc models.rs');
    expect(finalText(rustc)).toContain('Compiling models.rs v0.1.0');
    expect(rustc[rustc.length - 1]).toMatchObject({ type: 'terminal_done', exit_code: 0 });
  });
});

describe('remote backend unavailable fallback', () => {
  const ENDPOINT = 'http://127.0.0.1:8080/api/ag-ui';

  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubEnv('VITE_AGUI_ENDPOINT', ENDPOINT);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('falls back to the mock run stream and notifies onFallback when the endpoint is unreachable', async () => {
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new TypeError('Failed to fetch'));
    const events: EngineEvent[] = [];
    const onFallback = vi.fn();
    const promise = runArtifact({
      sessionId: 'ses_demo',
      file: file(),
      emit: (e) => events.push(e),
      onFallback,
    });
    await vi.advanceTimersByTimeAsync(30_000);
    await promise;

    expect(onFallback).toHaveBeenCalledTimes(1);
    expect(onFallback.mock.calls[0][0]).toContain('Failed to fetch');
    expect(events[0]).toMatchObject({ type: 'run_started', run: { runtime: 'podman' } });
    expect(events[events.length - 1]).toMatchObject({
      type: 'run_finished',
      run: { status: 'success', exit_code: 0 },
    });
  });

  it('falls back to the mock run stream when the endpoint answers with an HTTP error', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('nope', { status: 500 }));
    const events: EngineEvent[] = [];
    const onFallback = vi.fn();
    const promise = runArtifact({
      sessionId: 'ses_demo',
      file: file(),
      emit: (e) => events.push(e),
      onFallback,
    });
    await vi.advanceTimersByTimeAsync(30_000);
    await promise;

    expect(onFallback).toHaveBeenCalledTimes(1);
    expect(onFallback.mock.calls[0][0]).toContain('HTTP 500');
    expect(events[events.length - 1]).toMatchObject({ type: 'run_finished', run: { status: 'success' } });
  });

  it('treats a remote run HTTP 404 as a business rejection and continues with the mock stream', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ error: { message: '会话不存在' } }), { status: 404 }),
    );
    const events: EngineEvent[] = [];
    const onFallback = vi.fn();
    const onRemoteRejected = vi.fn();
    const promise = runArtifact({
      sessionId: 'ses_demo',
      file: file(),
      emit: (e) => events.push(e),
      onFallback,
      onRemoteRejected,
    });
    await vi.advanceTimersByTimeAsync(30_000);
    await promise;

    expect(onFallback).not.toHaveBeenCalled();
    expect(onRemoteRejected).toHaveBeenCalledWith(404, '远端无此会话，已按本地演示处理');
    expect(events[0]).toMatchObject({ type: 'run_started' });
    expect(events[events.length - 1]).toMatchObject({
      type: 'run_finished',
      run: { status: 'success', exit_code: 0 },
    });
  });

  it('treats a remote run HTTP 409 as a business rejection without falling back', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ error: { message: '会话正在运行' } }), { status: 409 }),
    );
    const events: EngineEvent[] = [];
    const onFallback = vi.fn();
    const onRemoteRejected = vi.fn();
    await runArtifact({
      sessionId: 'ses_demo',
      file: file(),
      emit: (e) => events.push(e),
      onFallback,
      onRemoteRejected,
    });

    expect(onFallback).not.toHaveBeenCalled();
    expect(onRemoteRejected).toHaveBeenCalledWith(409, '会话正在运行，请稍候');
    expect(events.map((e) => e.type)).toEqual(['terminal_output', 'terminal_done', 'run_finished']);
    expect(events[2]).toMatchObject({
      type: 'run_finished',
      run: { status: 'failed', exit_code: 1, runtime: 'rejected', output: '会话正在运行，请稍候\n' },
    });
  });

  it.each([
    [429, '请求过于频繁，请稍后重试'],
    [503, '服务暂不可用或正在关闭，请稍后重试'],
  ] as const)(
    'treats a remote run HTTP %i as a business rejection without falling back',
    async (status, message) => {
      vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('rejected', { status }));
      const events: EngineEvent[] = [];
      const onFallback = vi.fn();
      const onRemoteRejected = vi.fn();
      await runArtifact({
        sessionId: 'ses_demo',
        file: file(),
        emit: (e) => events.push(e),
        onFallback,
        onRemoteRejected,
      });

      expect(onFallback).not.toHaveBeenCalled();
      expect(onRemoteRejected).toHaveBeenCalledWith(status, message);
      expect(events.map((e) => e.type)).toEqual(['terminal_output', 'terminal_done', 'run_finished']);
      expect(events[2]).toMatchObject({
        type: 'run_finished',
        run: { status: 'failed', exit_code: 1, runtime: 'rejected', output: `${message}\n` },
      });
    },
  );

  it('does not fall back when the remote run rejects the command with HTTP 400', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ error: { message: '命令 `curl` 不在白名单内' } }), { status: 400 }),
    );
    const events: EngineEvent[] = [];
    const onFallback = vi.fn();
    await runArtifact({
      sessionId: 'ses_demo',
      file: file(),
      command: 'curl http://example.com',
      emit: (e) => events.push(e),
      onFallback,
    });

    expect(onFallback).not.toHaveBeenCalled();
    expect(events[0]).toMatchObject({
      type: 'terminal_output',
      session_id: 'ses_demo',
      stream: 'stderr',
      delta: '命令 `curl` 不在白名单内\n',
    });
    expect(events).toContainEqual(
      expect.objectContaining({
        type: 'terminal_done',
        command: 'curl http://example.com',
        exit_code: 1,
      }),
    );
    expect(events[events.length - 1]).toMatchObject({
      type: 'run_finished',
      run: {
        session_id: 'ses_demo',
        file_id: 'fil_1',
        command: 'curl http://example.com',
        status: 'failed',
        output: '命令 `curl` 不在白名单内\n',
        exit_code: 1,
        runtime: 'rejected',
      },
    });
  });

  it('treats a remote terminal HTTP 404 as a business rejection and continues with the mock shell', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ error: { message: '会话不存在' } }), { status: 404 }),
    );
    const events: EngineEvent[] = [];
    const onFallback = vi.fn();
    const onRemoteRejected = vi.fn();
    const promise = runTerminalCommand({
      sessionId: 'ses_demo',
      command: 'pwd',
      files: [file()],
      emit: (e) => events.push(e),
      onFallback,
      onRemoteRejected,
    });
    await vi.advanceTimersByTimeAsync(30_000);
    await promise;

    expect(onFallback).not.toHaveBeenCalled();
    expect(onRemoteRejected).toHaveBeenCalledWith(404, '远端无此会话，已按本地演示处理');
    expect(events[events.length - 1]).toMatchObject({ type: 'terminal_done', exit_code: 0 });
  });

  it('treats a remote terminal HTTP 409 as a business rejection without falling back', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ error: { message: '会话正在运行' } }), { status: 409 }),
    );
    const events: EngineEvent[] = [];
    const onFallback = vi.fn();
    const onRemoteRejected = vi.fn();
    await runTerminalCommand({
      sessionId: 'ses_demo',
      command: 'pwd',
      files: [file()],
      emit: (e) => events.push(e),
      onFallback,
      onRemoteRejected,
    });

    expect(onFallback).not.toHaveBeenCalled();
    expect(onRemoteRejected).toHaveBeenCalledWith(409, '会话正在运行，请稍候');
    expect(events.map((e) => e.type)).toEqual(['terminal_output', 'terminal_done']);
    expect(events[1]).toMatchObject({ type: 'terminal_done', command: 'pwd', exit_code: 1 });
  });

  it.each([
    [429, '请求过于频繁，请稍后重试'],
    [503, '服务暂不可用或正在关闭，请稍后重试'],
  ] as const)(
    'treats a remote terminal HTTP %i as a business rejection without falling back',
    async (status, message) => {
      vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('rejected', { status }));
      const events: EngineEvent[] = [];
      const onFallback = vi.fn();
      const onRemoteRejected = vi.fn();
      await runTerminalCommand({
        sessionId: 'ses_demo',
        command: 'pwd',
        files: [file()],
        emit: (e) => events.push(e),
        onFallback,
        onRemoteRejected,
      });

      expect(onFallback).not.toHaveBeenCalled();
      expect(onRemoteRejected).toHaveBeenCalledWith(status, message);
      expect(events.map((e) => e.type)).toEqual(['terminal_output', 'terminal_done']);
      expect(events[1]).toMatchObject({ type: 'terminal_done', command: 'pwd', exit_code: 1 });
    },
  );

  it('falls back to the mock shell when the terminal endpoint is unreachable', async () => {
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new TypeError('Failed to fetch'));
    const events: EngineEvent[] = [];
    const onFallback = vi.fn();
    const promise = runTerminalCommand({
      sessionId: 'ses_demo',
      command: 'pwd',
      files: [file()],
      emit: (e) => events.push(e),
      onFallback,
    });
    await vi.advanceTimersByTimeAsync(30_000);
    await promise;

    expect(onFallback).toHaveBeenCalledTimes(1);
    const text = events
      .filter((e) => e.type === 'terminal_output')
      .map((e) => (e.type === 'terminal_output' ? e.delta : ''))
      .join('');
    expect(text).toContain('/workspace');
    expect(events[events.length - 1]).toMatchObject({ type: 'terminal_done', exit_code: 0 });
  });

  it('does not fall back when the remote terminal rejects a command with HTTP 400', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ error: { message: '命令不在白名单内' } }), { status: 400 }),
    );
    const events: EngineEvent[] = [];
    const onFallback = vi.fn();
    await runTerminalCommand({
      sessionId: 'ses_demo',
      command: 'rm -rf /',
      files: [file()],
      emit: (e) => events.push(e),
      onFallback,
    });

    expect(onFallback).not.toHaveBeenCalled();
    expect(events[0]).toMatchObject({
      type: 'terminal_output',
      stream: 'stderr',
    });
    expect(events[events.length - 1]).toMatchObject({ type: 'terminal_done', exit_code: 1 });
  });

  it('keeps a working remote terminal stream and never calls onFallback', async () => {
    const encoder = new TextEncoder();
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(
          encoder.encode(
            'data: {"type":"CUSTOM","name":"terminal_output","value":{"sessionId":"ses_demo","stream":"stdout","delta":"ok\\n"}}\n\n',
          ),
        );
        controller.enqueue(
          encoder.encode(
            'data: {"type":"CUSTOM","name":"terminal_done","value":{"sessionId":"ses_demo","command":"pwd","exitCode":0}}\n\n',
          ),
        );
        controller.close();
      },
    });
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(body, { status: 200 }));
    const events: EngineEvent[] = [];
    const onFallback = vi.fn();
    await runTerminalCommand({
      sessionId: 'ses_demo',
      command: 'pwd',
      files: [file()],
      emit: (e) => events.push(e),
      onFallback,
    });

    expect(onFallback).not.toHaveBeenCalled();
    expect(events.some((e) => e.type === 'terminal_done' && e.exit_code === 0)).toBe(true);
  });
});

describe('remote stream premature end recovery', () => {
  const ENDPOINT = 'http://127.0.0.1:8080/api/ag-ui';

  beforeEach(() => {
    vi.stubEnv('VITE_AGUI_ENDPOINT', ENDPOINT);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  function customSse(name: string, value: unknown): string {
    return `data: ${JSON.stringify({ type: 'CUSTOM', name, value })}\n\n`;
  }

  function sseBody(frames: string[]): ReadableStream<Uint8Array> {
    const encoder = new TextEncoder();
    return new ReadableStream<Uint8Array>({
      start(controller) {
        for (const frame of frames) controller.enqueue(encoder.encode(frame));
        controller.close();
      },
    });
  }

  function remoteRun(overrides: Partial<RunRecord> = {}): RunRecord {
    return {
      id: 'run_remote',
      session_id: 'ses_demo',
      file_id: 'fil_1',
      command: "wc -l 'docs/调研报告.md'",
      status: 'running',
      output: '',
      exit_code: null,
      container_id: 'ctr_1',
      runtime: 'podman',
      created_at: ts,
      finished_at: null,
      ...overrides,
    };
  }

  it('preserves streamed output when the remote run stream errors mid-flight', async () => {
    const started = remoteRun();
    const encoder = new TextEncoder();
    let sent = false;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (!sent) {
          sent = true;
          controller.enqueue(
            encoder.encode(
              customSse('run_started', { run: started }) +
                customSse('run_output', {
                  runId: started.id,
                  stream: 'stdout',
                  delta: 'partial output\n',
                }),
            ),
          );
          return;
        }
        controller.error(new Error('network dropped'));
      },
    });
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(body, { status: 200 }));
    const events: EngineEvent[] = [];
    const onFallback = vi.fn();
    await runArtifact({
      sessionId: 'ses_demo',
      file: file(),
      command: started.command,
      emit: (e) => events.push(e),
      onFallback,
      abortSignal: new AbortController().signal,
    });

    expect(onFallback).not.toHaveBeenCalled();
    expect(events.map((e) => e.type)).toEqual(['run_started', 'run_output', 'run_finished']);
    const finished = events[events.length - 1];
    if (finished.type === 'run_finished') {
      expect(finished.run.output).toContain('partial output\n');
      expect(finished.run.output).toContain('沙箱请求失败：network dropped');
    }
  });

  it('treats HTTP 401 on remote run and terminal as auth rejection without mock fallback', async () => {
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response('unauthorized', { status: 401 }))
      .mockResolvedValueOnce(new Response('unauthorized', { status: 401 }));
    const runEvents: EngineEvent[] = [];
    const runRejected = vi.fn();
    const runFallback = vi.fn();
    await runArtifact({
      sessionId: 'ses_demo',
      file: file(),
      emit: (e) => runEvents.push(e),
      onFallback: runFallback,
      onRemoteRejected: runRejected,
    });
    expect(runFallback).not.toHaveBeenCalled();
    expect(runRejected).toHaveBeenCalledWith(401, '需要访问令牌：请在「连接设置」中保存访问令牌');
    expect(runEvents.map((e) => e.type)).toEqual(['terminal_output', 'terminal_done', 'run_finished']);
    expect(runEvents[2]).toMatchObject({
      type: 'run_finished',
      run: { status: 'failed', exit_code: 1, runtime: 'rejected' },
    });

    const terminalEvents: EngineEvent[] = [];
    const terminalRejected = vi.fn();
    const terminalFallback = vi.fn();
    await runTerminalCommand({
      sessionId: 'ses_demo',
      command: 'pwd',
      files: [file()],
      emit: (e) => terminalEvents.push(e),
      onFallback: terminalFallback,
      onRemoteRejected: terminalRejected,
    });
    expect(terminalFallback).not.toHaveBeenCalled();
    expect(terminalRejected).toHaveBeenCalledWith(
      401,
      '需要访问令牌：请在「连接设置」中保存访问令牌',
    );
    expect(terminalEvents.map((e) => e.type)).toEqual(['terminal_output', 'terminal_done']);
    expect(terminalEvents[1]).toMatchObject({ type: 'terminal_done', command: 'pwd', exit_code: 1 });
  });

  it('settles a remote run as failed when the stream ends after run_started/run_output without run_finished', async () => {
    const started = remoteRun();
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        sseBody([
          customSse('run_started', { run: started }),
          customSse('run_output', { runId: started.id, stream: 'stdout', delta: 'partial output\n' }),
        ]),
        { status: 200 },
      ),
    );
    const events: EngineEvent[] = [];
    const onFallback = vi.fn();
    await runArtifact({
      sessionId: 'ses_demo',
      file: file(),
      command: started.command,
      emit: (e) => events.push(e),
      onFallback,
    });

    expect(onFallback).not.toHaveBeenCalled();
    expect(events.map((e) => e.type)).toEqual(['run_started', 'run_output', 'run_finished']);
    const finished = events[events.length - 1];
    expect(finished).toMatchObject({
      type: 'run_finished',
      run: {
        id: started.id,
        session_id: 'ses_demo',
        file_id: 'fil_1',
        command: started.command,
        status: 'failed',
        exit_code: 1,
        container_id: 'ctr_1',
        runtime: 'podman',
        created_at: ts,
        finished_at: expect.any(String),
      },
    });
    if (finished.type === 'run_finished') {
      expect(finished.run.output).toContain('partial output\n');
      expect(finished.run.output).toContain('[error] 运行输出提前结束（未收到完成信号）');
      expect(finished.run.output.startsWith('partial output\n')).toBe(true);
    }
  });

  it('does not append a duplicate run_finished when the remote run stream completes normally', async () => {
    const started = remoteRun();
    const done = remoteRun({ status: 'success', output: 'ok\n', exit_code: 0, finished_at: ts });
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        sseBody([
          customSse('run_started', { run: started }),
          customSse('run_output', { runId: started.id, stream: 'stdout', delta: 'ok\n' }),
          customSse('run_finished', { run: done }),
        ]),
        { status: 200 },
      ),
    );
    const events: EngineEvent[] = [];
    const onFallback = vi.fn();
    await runArtifact({
      sessionId: 'ses_demo',
      file: file(),
      command: started.command,
      emit: (e) => events.push(e),
      onFallback,
    });

    expect(onFallback).not.toHaveBeenCalled();
    expect(events.map((e) => e.type)).toEqual(['run_started', 'run_output', 'run_finished']);
    const finished = events[events.length - 1];
    expect(finished).toMatchObject({
      type: 'run_finished',
      run: { status: 'success', exit_code: 0, output: 'ok\n' },
    });
  });

  it('settles a cancelled remote run with a cancelled terminal state when output was already emitted', async () => {
    const started = remoteRun();
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        sseBody([
          customSse('run_started', { run: started }),
          customSse('run_output', { runId: started.id, stream: 'stdout', delta: 'partial\n' }),
        ]),
        { status: 200 },
      ),
    );
    const signal = { cancelled: false };
    const events: EngineEvent[] = [];
    const onFallback = vi.fn();
    await runArtifact({
      sessionId: 'ses_demo',
      file: file(),
      command: started.command,
      signal,
      emit: (e) => {
        events.push(e);
        if (e.type === 'run_output') signal.cancelled = true;
      },
      onFallback,
    });

    expect(onFallback).not.toHaveBeenCalled();
    expect(events.some((e) => e.type === 'run_output')).toBe(true);
    const finished = events[events.length - 1];
    expect(finished).toMatchObject({
      type: 'run_finished',
      run: {
        id: started.id,
        session_id: 'ses_demo',
        file_id: 'fil_1',
        command: started.command,
        status: 'failed',
        exit_code: 130,
      },
    });
    if (finished.type === 'run_finished') {
      expect(finished.run.output).toContain('partial\n');
      expect(finished.run.output).toContain('运行已取消');
    }
  });

  it('settles a cancelled remote run even when only run_started was emitted', async () => {
    const started = remoteRun();
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(sseBody([customSse('run_started', { run: started })]), { status: 200 }),
    );
    const signal = { cancelled: false };
    const events: EngineEvent[] = [];
    const onFallback = vi.fn();
    await runArtifact({
      sessionId: 'ses_demo',
      file: file(),
      command: started.command,
      signal,
      emit: (e) => {
        events.push(e);
        if (e.type === 'run_started') signal.cancelled = true;
      },
      onFallback,
    });

    expect(onFallback).not.toHaveBeenCalled();
    expect(events.map((e) => e.type)).toEqual(['run_started', 'run_finished']);
    expect(events[1]).toMatchObject({
      type: 'run_finished',
      run: { id: started.id, status: 'failed', exit_code: 130 },
    });
  });

  it('closes a remote terminal stream that ends after terminal_output without terminal_done', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        sseBody([
          customSse('terminal_output', { sessionId: 'ses_demo', stream: 'stdout', delta: 'partial\n' }),
        ]),
        { status: 200 },
      ),
    );
    const events: EngineEvent[] = [];
    const onFallback = vi.fn();
    await runTerminalCommand({
      sessionId: 'ses_demo',
      command: 'pwd',
      files: [file()],
      emit: (e) => events.push(e),
      onFallback,
    });

    expect(onFallback).not.toHaveBeenCalled();
    expect(events.some((e) => e.type === 'terminal_output' && e.delta === 'partial\n')).toBe(true);
    const doneEvents = events.filter((e) => e.type === 'terminal_done');
    expect(doneEvents).toHaveLength(1);
    expect(doneEvents[0]).toMatchObject({
      type: 'terminal_done',
      session_id: 'ses_demo',
      command: 'pwd',
      exit_code: 1,
    });
    expect(events[events.length - 1]?.type).toBe('terminal_done');
    // 未回退到 mock shell（不会出现 mock 的 /workspace 输出）。
    expect(
      events.some((e) => e.type === 'terminal_output' && e.delta.includes('/workspace')),
    ).toBe(false);
  });

  it('does not append a duplicate terminal_done when the remote terminal stream completes normally', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        sseBody([
          customSse('terminal_output', { sessionId: 'ses_demo', stream: 'stdout', delta: 'ok\n' }),
          customSse('terminal_done', { sessionId: 'ses_demo', command: 'pwd', exitCode: 0 }),
        ]),
        { status: 200 },
      ),
    );
    const events: EngineEvent[] = [];
    const onFallback = vi.fn();
    await runTerminalCommand({
      sessionId: 'ses_demo',
      command: 'pwd',
      files: [file()],
      emit: (e) => events.push(e),
      onFallback,
    });

    expect(onFallback).not.toHaveBeenCalled();
    const doneEvents = events.filter((e) => e.type === 'terminal_done');
    expect(doneEvents).toHaveLength(1);
    expect(doneEvents[0]).toMatchObject({
      type: 'terminal_done',
      session_id: 'ses_demo',
      command: 'pwd',
      exit_code: 0,
    });
  });

  it('closes a cancelled remote terminal stream with a [cancelled] line and exit code 130', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        sseBody([
          customSse('terminal_output', { sessionId: 'ses_demo', stream: 'stdout', delta: 'partial\n' }),
        ]),
        { status: 200 },
      ),
    );
    const signal = { cancelled: false };
    const events: EngineEvent[] = [];
    const onFallback = vi.fn();
    await runTerminalCommand({
      sessionId: 'ses_demo',
      command: 'pwd',
      files: [file()],
      signal,
      emit: (e) => {
        events.push(e);
        if (e.type === 'terminal_output' && e.delta === 'partial\n') signal.cancelled = true;
      },
      onFallback,
    });

    expect(onFallback).not.toHaveBeenCalled();
    expect(events.some((e) => e.type === 'terminal_output' && e.delta === 'partial\n')).toBe(true);
    expect(events).toContainEqual(
      expect.objectContaining({
        type: 'terminal_output',
        stream: 'stderr',
        delta: '[cancelled]\n',
      }),
    );
    const doneEvents = events.filter((e) => e.type === 'terminal_done');
    expect(doneEvents).toHaveLength(1);
    expect(doneEvents[0]).toMatchObject({
      type: 'terminal_done',
      session_id: 'ses_demo',
      command: 'pwd',
      exit_code: 130,
    });
    expect(events[events.length - 1]?.type).toBe('terminal_done');
  });
});

describe('preview client', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('returns a local demo preview when no backend endpoint is configured', async () => {
    const fetched = await fetchPreview('ses_demo');
    expect(fetched).toMatchObject({ session_id: 'ses_demo', status: 'ready', kind: 'mock' });
    const started = await startPreview('ses_demo');
    expect(started.status).toBe('ready');
    await expect(stopPreview('ses_demo')).resolves.toBeUndefined();
    expect(mockPreviewHtml()).toContain('React 应用预览');
    expect(previewFrameUrl('ses_demo')).toBe('/api/sessions/ses_demo/preview/');
  });

  it('builds, reads and stops previews against the remote backend', async () => {
    const endpoint = 'http://127.0.0.1:8080/api/ag-ui';
    vi.stubEnv('VITE_AGUI_ENDPOINT', endpoint);
    const payload = {
      session_id: 'ses_demo',
      status: 'ready',
      kind: 'react',
      entry: 'index.html',
      log: 'vite build ok',
      error: null,
      runtime: 'podman',
    };
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async () => new Response(JSON.stringify(payload), { status: 200 }));

    const built = await startPreview('ses_demo');
    expect(built).toMatchObject({ status: 'ready', kind: 'react', entry: 'index.html' });
    expect(fetchMock).toHaveBeenCalledWith(
      'http://127.0.0.1:8080/api/sessions/ses_demo/preview',
      expect.objectContaining({ method: 'POST' }),
    );

    const current = await fetchPreview('ses_demo');
    expect(current.status).toBe('ready');
    expect(fetchMock).toHaveBeenLastCalledWith(
      'http://127.0.0.1:8080/api/sessions/ses_demo/preview',
      expect.objectContaining({ method: 'GET' }),
    );

    await stopPreview('ses_demo');
    expect(fetchMock).toHaveBeenLastCalledWith(
      'http://127.0.0.1:8080/api/sessions/ses_demo/preview',
      expect.objectContaining({ method: 'DELETE' }),
    );
    expect(previewFrameUrl('ses_demo')).toBe('http://127.0.0.1:8080/api/sessions/ses_demo/preview/');
  });


  it('times out and aborts a hanging preview request', async () => {
    vi.stubEnv('VITE_AGUI_ENDPOINT', 'http://127.0.0.1:8080/api/ag-ui');
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(() => new Promise<Response>(() => {}));

    await expect(fetchPreview('ses_demo', { timeoutMs: 20 })).rejects.toThrow('预览请求超时');
    expect(fetchMock).toHaveBeenCalledWith(
      'http://127.0.0.1:8080/api/sessions/ses_demo/preview',
      expect.objectContaining({ method: 'GET', signal: expect.any(AbortSignal) }),
    );
  });

  it('forwards an abort signal and rejects when the caller cancels a preview request', async () => {
    vi.stubEnv('VITE_AGUI_ENDPOINT', 'http://127.0.0.1:8080/api/ag-ui');
    const controller = new AbortController();
    let capturedSignal: AbortSignal | undefined;
    vi.spyOn(globalThis, 'fetch').mockImplementation((_url, init) => {
      capturedSignal = init?.signal as AbortSignal | undefined;
      return new Promise<Response>((_resolve, reject) => {
        capturedSignal?.addEventListener('abort', () =>
          reject(new DOMException('Aborted', 'AbortError')),
        );
      });
    });

    const pending = fetchPreview('ses_demo', { signal: controller.signal });
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect(capturedSignal?.aborted).toBe(true);
  });

  it('surfaces the backend error message when preview start is rejected', async () => {
    vi.stubEnv('VITE_AGUI_ENDPOINT', 'http://127.0.0.1:8080/api/ag-ui');
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ error: { code: 'conflict', message: 'preview is already building' } }), {
        status: 409,
      }),
    );
    await expect(startPreview('ses_demo')).rejects.toThrow('preview is already building');
  });

  it('accepts 204 from the stop endpoint', async () => {
    vi.stubEnv('VITE_AGUI_ENDPOINT', 'http://127.0.0.1:8080/api/ag-ui');
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null, { status: 204 }));
    await expect(stopPreview('ses_demo')).resolves.toBeUndefined();
  });
});

describe('sandbox cancellation handling', () => {
  const ENDPOINT = 'http://127.0.0.1:8080/api/ag-ui';

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('stops the mock run stream on cancellation and settles the run as failed/cancelled', async () => {
    vi.useFakeTimers();
    const signal = { cancelled: false };
    const events: EngineEvent[] = [];
    const promise = runArtifact({
      sessionId: 'ses_demo',
      file: file(),
      signal,
      emit: (event) => {
        events.push(event);
        if (event.type === 'run_output') signal.cancelled = true;
      },
    });
    await vi.advanceTimersByTimeAsync(30_000);
    await promise;
    expect(events.some((e) => e.type === 'run_output')).toBe(true);
    const finished = events.find((e) => e.type === 'run_finished');
    expect(finished).toMatchObject({
      type: 'run_finished',
      run: { status: 'failed', exit_code: 130 },
    });
    // 取消后不再继续产出输出事件。
    expect(events[events.length - 1]?.type).toBe('run_finished');
  });

  it('stops the mock terminal stream on cancellation and emits terminal_done with exit 130', async () => {
    vi.useFakeTimers();
    const signal = { cancelled: false };
    const events: EngineEvent[] = [];
    const promise = runTerminalCommand({
      sessionId: 'ses_demo',
      command: 'echo hello',
      files: [file()],
      signal,
      emit: (event) => {
        events.push(event);
        if (event.type === 'terminal_output') signal.cancelled = true;
      },
    });
    await vi.advanceTimersByTimeAsync(30_000);
    await promise;
    expect(events.some((e) => e.type === 'terminal_output')).toBe(true);
    expect(events[events.length - 1]).toMatchObject({
      type: 'terminal_done',
      exit_code: 130,
    });
  });

  it('passes an AbortSignal to remote run requests and returns without fallback when aborted', async () => {
    vi.stubEnv('VITE_AGUI_ENDPOINT', ENDPOINT);
    const controller = new AbortController();
    let capturedSignal: AbortSignal | undefined;
    vi.spyOn(globalThis, 'fetch').mockImplementation((_url, init) => {
      capturedSignal = init?.signal as AbortSignal | undefined;
      return new Promise<Response>((_, reject) => {
        capturedSignal?.addEventListener('abort', () => {
          reject(new DOMException('Aborted', 'AbortError'));
        });
      });
    });
    const events: EngineEvent[] = [];
    const onFallback = vi.fn();
    const pending = runArtifact({
      sessionId: 'ses_demo',
      file: file(),
      emit: (event) => events.push(event),
      onFallback,
      abortSignal: controller.signal,
    });
    expect(capturedSignal).toBeDefined();
    controller.abort();
    await pending;
    expect(capturedSignal?.aborted).toBe(true);
    expect(onFallback).not.toHaveBeenCalled();
    expect(events).toEqual([]);
  });

  it('passes an AbortSignal to remote terminal requests and returns without fallback when aborted', async () => {
    vi.stubEnv('VITE_AGUI_ENDPOINT', ENDPOINT);
    const controller = new AbortController();
    let capturedSignal: AbortSignal | undefined;
    vi.spyOn(globalThis, 'fetch').mockImplementation((_url, init) => {
      capturedSignal = init?.signal as AbortSignal | undefined;
      return new Promise<Response>((_, reject) => {
        capturedSignal?.addEventListener('abort', () => {
          reject(new DOMException('Aborted', 'AbortError'));
        });
      });
    });
    const events: EngineEvent[] = [];
    const onFallback = vi.fn();
    const pending = runTerminalCommand({
      sessionId: 'ses_demo',
      command: 'pwd',
      files: [file()],
      emit: (event) => events.push(event),
      onFallback,
      abortSignal: controller.signal,
    });
    expect(capturedSignal).toBeDefined();
    controller.abort();
    await pending;
    expect(capturedSignal?.aborted).toBe(true);
    expect(onFallback).not.toHaveBeenCalled();
    expect(events).toEqual([]);
  });

  it('aborts the in-flight remote request when the legacy cancelled flag flips', async () => {
    vi.useFakeTimers();
    vi.stubEnv('VITE_AGUI_ENDPOINT', ENDPOINT);
    const signal = { cancelled: false };
    let capturedSignal: AbortSignal | undefined;
    vi.spyOn(globalThis, 'fetch').mockImplementation((_url, init) => {
      capturedSignal = init?.signal as AbortSignal | undefined;
      return new Promise<Response>((_, reject) => {
        capturedSignal?.addEventListener('abort', () => {
          reject(new DOMException('Aborted', 'AbortError'));
        });
      });
    });
    const onFallback = vi.fn();
    const pending = runTerminalCommand({
      sessionId: 'ses_demo',
      command: 'pwd',
      files: [file()],
      emit: () => {},
      onFallback,
      signal,
    });
    signal.cancelled = true;
    await vi.advanceTimersByTimeAsync(100);
    await pending;
    expect(capturedSignal?.aborted).toBe(true);
    expect(onFallback).not.toHaveBeenCalled();
  });
});
