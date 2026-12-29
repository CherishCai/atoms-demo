import type { EngineEvent, FileArtifact, RunRecord } from './types';
import { AgUiDecoder } from './agui';
import { parseSse, RemoteHttpError } from './aguiClient';
import { remoteRejectedMessage } from './remoteData';
import { getAgUiEndpoint } from './config';
import { authHeaders } from './authToken';
import { authFetch } from './auth';
import { nowIso, uid } from './format';

/**
 * 沙箱运行与终端客户端：
 * - 配置了 AG-UI 端点时调用后端 `/api/sessions/{id}/run`、`/api/sessions/{id}/terminal`（SSE，CUSTOM 帧）；
 * - 后端不可用或未配置时使用本地 mock 运行流（同样经 `AgUiDecoder` 还原事件），保证 Preview 完整演示。
 */

import { apiBaseFromEndpoint, sleep } from './sandboxShared';

interface OutLine {
  stream: 'stdout' | 'stderr';
  text: string;
}

function mockContainerId(sessionId: string): string {
  const tail = sessionId.replace(/[^a-z0-9]/g, '').slice(-10) || 'demo';
  return `atoms-sbx-${tail}`;
}

function chunkText(text: string, size: number): string[] {
  const chars = Array.from(text);
  const out: string[] = [];
  for (let i = 0; i < chars.length; i += size) out.push(chars.slice(i, i + size).join(''));
  return out;
}

/** 把产物路径规范化为容器 `/workspace` 下的安全相对路径（与后端 `sandbox_rel_path` 保持一致）。 */
function sandboxRelPath(path: string): string {
  const parts = path
    .replace(/\\/g, '/')
    .split('/')
    .map((s) => s.trim())
    .filter((s) => s && s !== '.' && s !== '..');
  return parts.length ? parts.join('/') : 'artifact.txt';
}

/** 组合一次运行的完整命令：显式完整命令优先；否则在默认命令后追加参数。 */
export function composeRunCommand(
  file: FileArtifact,
  options: { args?: string; command?: string } = {},
): string {
  const command = options.command?.trim();
  if (command) return command;
  const base = defaultRunCommand(file);
  const args = options.args?.trim();
  return args ? `${base} ${args}` : base;
}

/** 单引号 shell 转义：把内部 `'` 写成 `'\''`（与后端 `sandbox::shell_single_quote` 保持一致）。 */
function shellSingleQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

/** 按产物类型推导默认运行命令（与后端 `sandbox::default_command_for` 保持一致）。 */
export function defaultRunCommand(file: FileArtifact): string {
  const rel = sandboxRelPath(file.path || file.name);
  const quoted = shellSingleQuote(rel);
  if (rel.endsWith('.rs')) return `rustc --crate-type bin -o /tmp/app ${quoted} && /tmp/app`;
  if (rel.endsWith('.py')) return `python3 ${quoted}`;
  if (rel.endsWith('.js') || rel.endsWith('.mjs') || rel.endsWith('.cjs')) return `node ${quoted}`;
  if (rel.endsWith('.md')) return `wc -l ${quoted} && head -n 20 ${quoted}`;
  if (rel.endsWith('.json')) return `cat ${quoted} | head -n 40`;
  return `ls -la && head -n 30 ${quoted}`;
}

function mockRunResult(file: FileArtifact, command: string): { lines: OutLine[]; code: number } {
  if (command.includes('fail') || file.content.includes('compile_error!')) {
    return {
      code: 1,
      lines: [
        { stream: 'stderr', text: 'error[E0425]: cannot find value `sandbox` in this scope' },
        { stream: 'stderr', text: ` --> ${file.name}:1:1` },
        { stream: 'stderr', text: `error: could not compile \`${file.name}\` due to 1 previous error` },
      ],
    };
  }
  if (file.name.endsWith('.rs')) {
    const struct = /pub struct (\w+)/.exec(file.content)?.[1];
    const fields = (file.content.match(/pub \w+:/g) ?? []).length;
    return {
      code: 0,
      lines: [
        { stream: 'stdout', text: `   Compiling ${file.name.replace(/\.rs$/, '')} v0.1.0 (/workspace)` },
        { stream: 'stdout', text: '    Finished `dev` profile [unoptimized + debuginfo] target(s) in 1.18s' },
        { stream: 'stdout', text: '     Running `/tmp/app`' },
        {
          stream: 'stdout',
          text: struct
            ? `[ok] 运行通过：${struct} 共 ${fields} 个字段，序列化 / 反序列化校验一致`
            : `[ok] 运行通过：${file.name} 编译并执行成功`,
        },
      ],
    };
  }
  if (file.name.endsWith('.md')) {
    const lines = file.content.split('\n');
    const head = lines.slice(0, Math.min(12, lines.length));
    return {
      code: 0,
      lines: [
        { stream: 'stdout', text: `${lines.length} ${file.name}` },
        ...head.map((t) => ({ stream: 'stdout' as const, text: t })),
      ],
    };
  }
  return {
    code: 0,
    lines: [
      { stream: 'stdout', text: 'total 12' },
      { stream: 'stdout', text: 'drwxr-xr-x 2 root root 4096 docs' },
      { stream: 'stdout', text: `-rw-r--r-- 1 root root 1024 ${file.name}` },
    ],
  };
}

export interface RunArtifactOptions {
  sessionId: string;
  file: FileArtifact;
  command?: string;
  emit: (event: EngineEvent) => void;
  /** Called when the configured remote backend is unreachable and the run falls back to the mock stream. */
  onFallback?: (reason: string) => void;
  /** Called when the remote backend rejects the run as a business error (HTTP 401 / 409 / 429 / 503, or 404 which continues locally) instead of being unreachable. */
  onRemoteRejected?: (status: number, message: string) => void;
  /** 取消标记（兼容现有 `{ cancelled }` 约定）。 */
  signal?: { cancelled: boolean };
  /** 标准取消信号：透传给 fetch / SSE 读取，abort 后立即停止且不再补发终止事件。 */
  abortSignal?: AbortSignal;
}

function isCancelled(opts: { signal?: { cancelled: boolean }; abortSignal?: AbortSignal }): boolean {
  return Boolean(opts.signal?.cancelled || opts.abortSignal?.aborted);
}

/** 把 `{ cancelled }` 轮询标记与标准 AbortSignal 统一桥接为一个 AbortController。 */
function linkAbort(opts: {
  signal?: { cancelled: boolean };
  abortSignal?: AbortSignal;
}): { controller: AbortController; dispose: () => void } {
  const controller = new AbortController();
  let watcher: number | null = null;
  let onExternal: (() => void) | null = null;
  if (opts.abortSignal) {
    if (opts.abortSignal.aborted) controller.abort();
    else {
      onExternal = () => controller.abort();
      opts.abortSignal.addEventListener('abort', onExternal, { once: true });
    }
  }
  if (opts.signal) {
    if (opts.signal.cancelled) controller.abort();
    else {
      watcher = window.setInterval(() => {
        if (opts.signal?.cancelled) controller.abort();
      }, 50);
    }
  }
  return {
    controller,
    dispose: () => {
      if (watcher !== null) window.clearInterval(watcher);
      if (opts.abortSignal && onExternal) {
        opts.abortSignal.removeEventListener('abort', onExternal);
      }
    },
  };
}

class RunRejected extends Error {}

/** 在沙箱内对产物执行构建 / 运行命令；流式回传 `run_started` → `run_output` → `run_finished`。 */
export async function runArtifact(opts: RunArtifactOptions): Promise<void> {
  if (isCancelled(opts)) return;
  const endpoint = getAgUiEndpoint();
  if (endpoint) {
    let startedRun: RunRecord | null = null;
    let emittedStart = false;
    let emittedAny = false;
    let terminal = false;
    let streamedOutput = '';
    const emit = (event: EngineEvent) => {
      emittedAny = true;
      if (event.type === 'run_started') {
        emittedStart = true;
        startedRun = event.run;
      } else if (event.type === 'run_output') {
        streamedOutput += event.delta;
      } else if (event.type === 'run_finished' || event.type === 'error') {
        terminal = true;
      }
      opts.emit(event);
    };
    const buildFailedRun = (reason: string, exitCode = 1): RunRecord => {
      const started = startedRun as RunRecord | null;
      const now = nowIso();
      const command = started?.command ?? opts.command ?? defaultRunCommand(opts.file);
      const base: RunRecord = started ?? {
        id: uid('run'),
        session_id: opts.sessionId,
        file_id: opts.file.id,
        command,
        status: 'running',
        output: '',
        exit_code: null,
        container_id: null,
        runtime: 'podman',
        created_at: now,
        finished_at: null,
      };
      const existing = `${base.output ?? ''}${streamedOutput}`;
      const separator = existing && !existing.endsWith('\n') ? '\n' : '';
      const tag = exitCode === 130 ? '[cancelled]' : '[error]';
      return {
        ...base,
        status: 'failed',
        exit_code: exitCode,
        output: `${existing}${separator}${tag} ${reason}\n`,
        finished_at: now,
      };
    };
    /** 远端运行已被取消且已有输出时补发取消终态，避免 RunRecord 永久停留在 running。 */
    const emitCancelledRun = () => {
      if (!emittedAny || terminal) return;
      opts.emit({
        type: 'run_finished',
        run: buildFailedRun('运行已取消', 130),
      });
    };
    const emitRejectedRun = (message: string) => {
      const command = opts.command ?? defaultRunCommand(opts.file);
      const now = nowIso();
      opts.emit({ type: 'terminal_output', session_id: opts.sessionId, stream: 'stderr', delta: `${message}\n` });
      opts.emit({
        type: 'terminal_done',
        session_id: opts.sessionId,
        command,
        exit_code: 1,
      });
      opts.emit({
        type: 'run_finished',
        run: {
          id: uid('run'),
          session_id: opts.sessionId,
          file_id: opts.file.id,
          command,
          status: 'failed',
          output: `${message}\n`,
          exit_code: 1,
          container_id: null,
          runtime: 'rejected',
          created_at: now,
          finished_at: now,
        },
      });
    };
    try {
      await runArtifactRemote({ ...opts, emit }, endpoint);
      if (isCancelled(opts)) {
        emitCancelledRun();
        return;
      }
      if (emittedAny) {
        if (!terminal) {
          // 远端流提前结束但未收到 run_finished / error（服务端异常或连接被截断）：
          // 补发失败终态收尾 RunRecord，避免永久停留在 running 阻塞重跑与终端输入。
          opts.emit({
            type: 'run_finished',
            run: buildFailedRun('运行输出提前结束（未收到完成信号）'),
          });
        }
        return;
      }
      opts.onFallback?.('后端未返回运行输出，已回退本地演示');
    } catch (err) {
      if (isCancelled(opts)) {
        emitCancelledRun();
        return;
      }
      if (err instanceof RunRejected) {
        emitRejectedRun(err.message);
        return;
      }
      if (
        err instanceof RemoteHttpError &&
        (err.status === 401 || err.status === 409 || err.status === 429 || err.status === 503)
      ) {
        // 业务拒绝：补齐终端输出/完成与失败 RunRecord，避免先写入的 `$ cmd` 行永久停留在 open 状态。
        const message = remoteRejectedMessage(err.status);
        emitRejectedRun(message);
        opts.onRemoteRejected?.(err.status, message);
        return;
      }
      if (err instanceof RemoteHttpError && err.status === 404) {
        // 404 是业务错误（本地演示会话在远端不存在）：提示原因、不触发回退提示条，继续本地演示。
        opts.onRemoteRejected?.(404, '远端无此会话，已按本地演示处理');
      } else if (emittedStart && startedRun) {
        opts.emit({
          type: 'run_finished',
          run: buildFailedRun(`沙箱请求失败：${err instanceof Error ? err.message : '连接失败'}`),
        });
        return;
      } else if (emittedAny) {
        opts.emit({
          type: 'error',
          message: err instanceof Error ? err.message : '沙箱请求失败',
          session_id: opts.sessionId,
        });
        return;
      } else {
        opts.onFallback?.(err instanceof Error ? err.message : '沙箱接口连接失败');
      }
    }
  }
  await runArtifactMock(opts);
}

async function runArtifactRemote(opts: RunArtifactOptions, endpoint: string): Promise<void> {
  const base = apiBaseFromEndpoint(endpoint);
  const decoder = new AgUiDecoder({ sessionId: opts.sessionId, nextSeq: 0 });
  const { controller, dispose } = linkAbort(opts);
  try {
    const url = `${base}/sessions/${encodeURIComponent(opts.sessionId)}/run`;
    const response = await authFetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'text/event-stream',
        ...authHeaders(url),
      },
      body: JSON.stringify({ file_id: opts.file.id, command: opts.command ?? null }),
      signal: controller.signal,
    });
    if (response.status === 400) {
      const body = await response.json().catch(() => null);
      const msg = (body as { error?: { message?: string } } | null)?.error?.message ?? '运行命令被沙箱拒绝';
      throw new RunRejected(msg);
    }
    if (!response.ok || !response.body) {
      throw new RemoteHttpError(response.status, `运行接口返回 HTTP ${response.status}`);
    }
    for await (const event of parseSse(response.body, { signal: controller.signal })) {
      if (isCancelled(opts)) break;
      for (const mapped of decoder.push(event)) {
        if (isCancelled(opts)) return;
        opts.emit(mapped);
      }
    }
  } finally {
    dispose();
  }
}

async function runArtifactMock(opts: RunArtifactOptions): Promise<void> {
  if (isCancelled(opts)) return;
  const command = opts.command ?? defaultRunCommand(opts.file);
  const run: RunRecord = {
    id: uid('run'),
    session_id: opts.sessionId,
    file_id: opts.file.id,
    command,
    status: 'running',
    output: '',
    exit_code: null,
    container_id: mockContainerId(opts.sessionId),
    runtime: 'podman',
    created_at: nowIso(),
    finished_at: null,
  };
  opts.emit({ type: 'run_started', run });
  const { lines, code } = mockRunResult(opts.file, command);
  let output = '';
  let cancelled = false;
  outer: for (const line of lines) {
    if (isCancelled(opts)) {
      cancelled = true;
      break;
    }
    for (const chunk of chunkText(`${line.text}\n`, 26)) {
      if (isCancelled(opts)) {
        cancelled = true;
        break outer;
      }
      output += chunk;
      opts.emit({ type: 'run_output', run_id: run.id, stream: line.stream, delta: chunk });
      await sleep(36);
      if (isCancelled(opts)) {
        cancelled = true;
        break outer;
      }
    }
  }
  if (cancelled) {
    // 取消也要收尾 RunRecord，避免状态一直停在 running 阻塞后续运行。
    opts.emit({
      type: 'run_finished',
      run: {
        ...run,
        status: 'failed',
        output: `${output}${output && !output.endsWith('\n') ? '\n' : ''}[已取消]\n`,
        exit_code: 130,
        finished_at: nowIso(),
      },
    });
    return;
  }
  const done: RunRecord = {
    ...run,
    status: code === 0 ? 'success' : 'failed',
    output,
    exit_code: code,
    finished_at: nowIso(),
  };
  opts.emit({ type: 'run_finished', run: done });
}

function ok(lines: string[]): { lines: OutLine[]; code: number } {
  return { code: 0, lines: lines.map((text) => ({ stream: 'stdout' as const, text })) };
}

function fail(lines: string[], code: number): { lines: OutLine[]; code: number } {
  return { code, lines: lines.map((text) => ({ stream: 'stderr' as const, text })) };
}

function mockTerminalResult(command: string, files: FileArtifact[]): { lines: OutLine[]; code: number } {
  const parts = command.trim().split(/\s+/);
  const head = parts[0] ?? '';
  const rest = parts.slice(1);
  const arg = rest[rest.length - 1]?.replace(/^['"]|['"]$/g, '') ?? '';
  const find = (name: string) => files.find((f) => f.name === name || f.path === name || f.path.endsWith(`/${name}`));
  switch (head) {
    case 'pwd':
      return ok(['/workspace']);
    case 'ls':
      return ok(['docs/', ...files.map((f) => f.path).sort()]);
    case 'whoami':
      return ok(['root']);
    case 'uname':
      return ok(['Linux sandbox 6.8.0-atoms #1 SMP x86_64 GNU/Linux']);
    case 'echo':
      return ok([rest.join(' ')]);
    case 'cat': {
      const f = find(arg);
      if (!f) return fail([`cat: ${arg}: No such file or directory`], 1);
      return ok(f.content.split('\n').slice(0, 40));
    }
    case 'head': {
      const f = find(arg);
      if (!f) return fail([`head: cannot open '${arg}' for reading: No such file or directory`], 1);
      return ok(f.content.split('\n').slice(0, 20));
    }
    case 'wc': {
      const f = find(arg);
      if (!f) return fail([`wc: ${arg}: No such file or directory`], 1);
      return ok([`${f.content.split('\n').length} ${f.name}`]);
    }
    case 'rustc':
      return ok([
        `   Compiling ${arg || 'artifact'} v0.1.0 (/workspace)`,
        '    Finished `dev` profile [unoptimized + debuginfo] target(s) in 0.92s',
        '     Running `/tmp/app`',
        '[ok] 运行通过（沙箱演示模式）',
      ]);
    case 'cargo':
      return ok([
        '   Compiling workspace v0.1.0 (/workspace)',
        '    Finished `dev` profile [unoptimized + debuginfo] target(s) in 1.05s',
      ]);
    case 'help':
      return ok([
        '可用命令：ls / pwd / cat <文件> / head <文件> / wc -l <文件> / echo / whoami / uname / rustc / cargo',
        '示例：ls · cat 调研报告.md · wc -l models.rs · rustc models.rs',
      ]);
    default:
      return fail([`sh: 1: ${head}: not found`], 127);
  }
}

export interface TerminalOptions {
  sessionId: string;
  command: string;
  files: FileArtifact[];
  emit: (event: EngineEvent) => void;
  /** Called when the configured remote backend is unreachable and the command falls back to the mock shell. */
  onFallback?: (reason: string) => void;
  /** Called when the remote backend rejects the command as a business error (HTTP 401 / 409 / 429 / 503, or 404 which continues locally) instead of being unreachable. */
  onRemoteRejected?: (status: number, message: string) => void;
  /** 取消标记（兼容现有 `{ cancelled }` 约定）。 */
  signal?: { cancelled: boolean };
  /** 标准取消信号：透传给 fetch / SSE 读取，abort 后立即停止且不再补发终止事件。 */
  abortSignal?: AbortSignal;
}

/** 在会话容器内执行终端命令；流式回传 `terminal_output` → `terminal_done`。 */
export async function runTerminalCommand(opts: TerminalOptions): Promise<void> {
  if (isCancelled(opts)) return;
  const endpoint = getAgUiEndpoint();
  if (endpoint) {
    let emittedAny = false;
    let terminalDone = false;
    let observedSessionId = opts.sessionId;
    let observedCommand = opts.command;
    const emit = (event: EngineEvent) => {
      emittedAny = true;
      if (event.type === 'terminal_output') {
        observedSessionId = event.session_id || observedSessionId;
      } else if (event.type === 'terminal_done') {
        terminalDone = true;
        observedSessionId = event.session_id || observedSessionId;
        observedCommand = event.command || observedCommand;
      }
      opts.emit(event);
    };
    /** 远端终端流已被取消且已有输出时补齐 [cancelled] 与终态，避免终端行永久 open。 */
    const emitCancelledTerminal = () => {
      if (!emittedAny || terminalDone) return;
      opts.emit({
        type: 'terminal_output',
        session_id: observedSessionId,
        stream: 'stderr',
        delta: '[cancelled]\n',
      });
      opts.emit({
        type: 'terminal_done',
        session_id: observedSessionId,
        command: observedCommand,
        exit_code: 130,
      });
    };
    try {
      await terminalRemote({ ...opts, emit }, endpoint);
      if (isCancelled(opts)) {
        emitCancelledTerminal();
        return;
      }
      if (emittedAny) {
        if (!terminalDone) {
          // 远端终端流提前结束但未收到 terminal_done：补发结束事件关闭终端行并恢复 busy 状态。
          opts.emit({
            type: 'terminal_output',
            session_id: observedSessionId,
            stream: 'stderr',
            delta: '[error] 终端输出提前结束（未收到完成信号）\n',
          });
          opts.emit({
            type: 'terminal_done',
            session_id: observedSessionId,
            command: observedCommand,
            exit_code: 1,
          });
        }
        return;
      }
      opts.onFallback?.('后端未返回终端输出，已回退本地演示');
    } catch (err) {
      if (isCancelled(opts)) {
        emitCancelledTerminal();
        return;
      }
      if (err instanceof TerminalRejected) {
        opts.emit({ type: 'terminal_output', session_id: opts.sessionId, stream: 'stderr', delta: `${err.message}\n` });
        opts.emit({ type: 'terminal_done', session_id: opts.sessionId, command: opts.command, exit_code: 1 });
        return;
      }
      if (
        err instanceof RemoteHttpError &&
        (err.status === 401 || err.status === 409 || err.status === 429 || err.status === 503)
      ) {
        // 业务拒绝：补齐 stderr 与 terminal_done，避免先写入的 `$ cmd` 行永久停留在 open 状态。
        const message = remoteRejectedMessage(err.status);
        opts.emit({ type: 'terminal_output', session_id: opts.sessionId, stream: 'stderr', delta: `${message}\n` });
        opts.emit({ type: 'terminal_done', session_id: opts.sessionId, command: opts.command, exit_code: 1 });
        opts.onRemoteRejected?.(err.status, message);
        return;
      }
      if (err instanceof RemoteHttpError && err.status === 404) {
        // 404 是业务错误（本地演示会话在远端不存在）：提示原因、不触发回退提示条，继续本地演示。
        opts.onRemoteRejected?.(404, '远端无此会话，已按本地演示处理');
      } else if (emittedAny) {
        opts.emit({
          type: 'error',
          message: err instanceof Error ? err.message : '终端接口连接失败',
          session_id: opts.sessionId,
        });
        return;
      } else {
        opts.onFallback?.(err instanceof Error ? err.message : '终端接口连接失败');
      }
    }
  }
  await terminalMock(opts);
}

class TerminalRejected extends Error {}

async function terminalRemote(opts: TerminalOptions, endpoint: string): Promise<void> {
  const base = apiBaseFromEndpoint(endpoint);
  const decoder = new AgUiDecoder({ sessionId: opts.sessionId, nextSeq: 0 });
  const { controller, dispose } = linkAbort(opts);
  try {
    const url = `${base}/sessions/${encodeURIComponent(opts.sessionId)}/terminal`;
    const response = await authFetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'text/event-stream',
        ...authHeaders(url),
      },
      body: JSON.stringify({ command: opts.command }),
      signal: controller.signal,
    });
    if (response.status === 400) {
      const body = await response.json().catch(() => null);
      const msg = (body as { error?: { message?: string } } | null)?.error?.message ?? '命令被沙箱拒绝';
      throw new TerminalRejected(msg);
    }
    if (!response.ok || !response.body) {
      throw new RemoteHttpError(response.status, `终端接口返回 HTTP ${response.status}`);
    }
    for await (const event of parseSse(response.body, { signal: controller.signal })) {
      if (isCancelled(opts)) break;
      for (const mapped of decoder.push(event)) {
        if (isCancelled(opts)) return;
        opts.emit(mapped);
      }
    }
  } finally {
    dispose();
  }
}

async function terminalMock(opts: TerminalOptions): Promise<void> {
  if (isCancelled(opts)) return;
  const { lines, code } = mockTerminalResult(opts.command, opts.files);
  let cancelled = false;
  outer: for (const line of lines) {
    if (isCancelled(opts)) {
      cancelled = true;
      break;
    }
    for (const chunk of chunkText(`${line.text}\n`, 30)) {
      if (isCancelled(opts)) {
        cancelled = true;
        break outer;
      }
      opts.emit({ type: 'terminal_output', session_id: opts.sessionId, stream: line.stream, delta: chunk });
      await sleep(28);
      if (isCancelled(opts)) {
        cancelled = true;
        break outer;
      }
    }
  }
  if (cancelled) {
    opts.emit({
      type: 'terminal_done',
      session_id: opts.sessionId,
      command: opts.command,
      exit_code: 130,
    });
    return;
  }
  opts.emit({
    type: 'terminal_done',
    session_id: opts.sessionId,
    command: opts.command,
    exit_code: code,
  });
}

/** 运行 / 终端面板展示用的沙箱描述。 */
export function sandboxLabel(run: RunRecord | null, fallbackRuntime = 'podman'): string {
  const runtime = run?.runtime ?? fallbackRuntime;
  if (runtime === 'simulated') return '模拟运行（未检测到 podman / docker）';
  if (runtime === 'rejected') return '命令被沙箱拒绝';
  const name = runtime === 'podman' ? 'Podman' : runtime === 'docker' ? 'Docker' : runtime;
  const container = run?.container_id ? ` · ${run.container_id}` : '';
  return `${name} 容器${container}`;
}


export * from './sandboxPreview';
