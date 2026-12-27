import type { EngineEvent, FileArtifact, RunRecord } from './types';
import { AgUiDecoder } from './agui';
import { parseSse, RemoteHttpError } from './aguiClient';
import { getAgUiEndpoint } from './config';
import { nowIso, uid } from './format';

/**
 * 沙箱运行与终端客户端：
 * - 配置了 AG-UI 端点时调用后端 `/api/sessions/{id}/run`、`/api/sessions/{id}/terminal`（SSE，CUSTOM 帧）；
 * - 后端不可用或未配置时使用本地 mock 运行流（同样经 `AgUiDecoder` 还原事件），保证 Preview 完整演示。
 */

const sleep = (ms: number) => new Promise<void>((resolve) => window.setTimeout(resolve, ms));

interface OutLine {
  stream: 'stdout' | 'stderr';
  text: string;
}

function apiBaseFromEndpoint(endpoint: string): string {
  return endpoint.replace(/\/ag-ui\/?$/, '');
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

/** 按产物类型推导默认运行命令（与后端 `sandbox::default_command_for` 保持一致）。 */
export function defaultRunCommand(file: FileArtifact): string {
  const rel = sandboxRelPath(file.path || file.name);
  if (rel.endsWith('.rs')) return `rustc --crate-type bin -o /tmp/app '${rel}' && /tmp/app`;
  if (rel.endsWith('.py')) return `python3 '${rel}'`;
  if (rel.endsWith('.js') || rel.endsWith('.mjs') || rel.endsWith('.cjs')) return `node '${rel}'`;
  if (rel.endsWith('.md')) return `wc -l '${rel}' && head -n 20 '${rel}'`;
  if (rel.endsWith('.json')) return `cat '${rel}' | head -n 40`;
  return `ls -la && head -n 30 '${rel}'`;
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
  /** Called when the remote backend rejects the run as a business error (HTTP 404 / 409) instead of being unreachable. */
  onRemoteRejected?: (status: number, message: string) => void;
  signal?: { cancelled: boolean };
}

class RunRejected extends Error {}

/** 在沙箱内对产物执行构建 / 运行命令；流式回传 `run_started` → `run_output` → `run_finished`。 */
export async function runArtifact(opts: RunArtifactOptions): Promise<void> {
  const endpoint = getAgUiEndpoint();
  if (endpoint) {
    let startedRun: RunRecord | null = null;
    let emittedStart = false;
    let emittedAny = false;
    const emit = (event: EngineEvent) => {
      emittedAny = true;
      if (event.type === 'run_started') {
        emittedStart = true;
        startedRun = event.run;
      }
      opts.emit(event);
    };
    try {
      await runArtifactRemote({ ...opts, emit }, endpoint);
      if (opts.signal?.cancelled) return;
      if (emittedAny) return;
      opts.onFallback?.('后端未返回运行输出，已回退本地演示');
    } catch (err) {
      if (opts.signal?.cancelled) return;
      if (err instanceof RunRejected) {
        const command = opts.command ?? defaultRunCommand(opts.file);
        const now = nowIso();
        opts.emit({ type: 'terminal_output', session_id: opts.sessionId, stream: 'stderr', delta: `${err.message}\n` });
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
            output: `${err.message}\n`,
            exit_code: 1,
            container_id: null,
            runtime: 'rejected',
            created_at: now,
            finished_at: now,
          },
        });
        return;
      }
      if (err instanceof RemoteHttpError && (err.status === 404 || err.status === 409)) {
        // 404 / 409 是业务错误（远端会话不存在 / 正在运行），不是「后端不可用」：提示原因、不触发回退提示条。
        const message = err.status === 409 ? '会话正在运行，请稍候' : '远端无此会话，已按本地演示处理';
        opts.onRemoteRejected?.(err.status, message);
        if (err.status === 409) return;
      } else if (emittedStart && startedRun) {
        const failed: RunRecord = {
          ...(startedRun as RunRecord),
          status: 'failed',
          exit_code: 1,
          output: `${(startedRun as RunRecord).output}${(startedRun as RunRecord).output ? '\n' : ''}[error] 沙箱请求失败：${err instanceof Error ? err.message : '连接失败'}\n`,
          finished_at: nowIso(),
        };
        opts.emit({ type: 'run_finished', run: failed });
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
  const response = await fetch(`${base}/sessions/${encodeURIComponent(opts.sessionId)}/run`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream' },
    body: JSON.stringify({ file_id: opts.file.id, command: opts.command ?? null }),
  });
  if (response.status === 400) {
    const body = await response.json().catch(() => null);
    const msg = (body as { error?: { message?: string } } | null)?.error?.message ?? '运行命令被沙箱拒绝';
    throw new RunRejected(msg);
  }
  if (!response.ok || !response.body) {
    throw new RemoteHttpError(response.status, `运行接口返回 HTTP ${response.status}`);
  }
  for await (const event of parseSse(response.body)) {
    if (opts.signal?.cancelled) break;
    for (const mapped of decoder.push(event)) opts.emit(mapped);
  }
}

async function runArtifactMock(opts: RunArtifactOptions): Promise<void> {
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
  for (const line of lines) {
    for (const chunk of chunkText(`${line.text}\n`, 26)) {
      if (opts.signal?.cancelled) break;
      output += chunk;
      opts.emit({ type: 'run_output', run_id: run.id, stream: line.stream, delta: chunk });
      await sleep(36);
    }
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
  /** Called when the remote backend rejects the command as a business error (HTTP 404 / 409) instead of being unreachable. */
  onRemoteRejected?: (status: number, message: string) => void;
  signal?: { cancelled: boolean };
}

/** 在会话容器内执行终端命令；流式回传 `terminal_output` → `terminal_done`。 */
export async function runTerminalCommand(opts: TerminalOptions): Promise<void> {
  const endpoint = getAgUiEndpoint();
  if (endpoint) {
    let emittedAny = false;
    const emit = (event: EngineEvent) => {
      emittedAny = true;
      opts.emit(event);
    };
    try {
      await terminalRemote({ ...opts, emit }, endpoint);
      if (opts.signal?.cancelled) return;
      if (emittedAny) return;
      opts.onFallback?.('后端未返回终端输出，已回退本地演示');
    } catch (err) {
      if (opts.signal?.cancelled) return;
      if (err instanceof TerminalRejected) {
        opts.emit({ type: 'terminal_output', session_id: opts.sessionId, stream: 'stderr', delta: `${err.message}\n` });
        opts.emit({ type: 'terminal_done', session_id: opts.sessionId, command: opts.command, exit_code: 1 });
        return;
      }
      if (err instanceof RemoteHttpError && (err.status === 404 || err.status === 409)) {
        // 404 / 409 是业务错误（远端会话不存在 / 正在运行），不是「后端不可用」：提示原因、不触发回退提示条。
        const message = err.status === 409 ? '会话正在运行，请稍候' : '远端无此会话，已按本地演示处理';
        opts.onRemoteRejected?.(err.status, message);
        if (err.status === 409) return;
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
  const response = await fetch(`${base}/sessions/${encodeURIComponent(opts.sessionId)}/terminal`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream' },
    body: JSON.stringify({ command: opts.command }),
  });
  if (response.status === 400) {
    const body = await response.json().catch(() => null);
    const msg = (body as { error?: { message?: string } } | null)?.error?.message ?? '命令被沙箱拒绝';
    throw new TerminalRejected(msg);
  }
  if (!response.ok || !response.body) {
    throw new RemoteHttpError(response.status, `终端接口返回 HTTP ${response.status}`);
  }
  for await (const event of parseSse(response.body)) {
    if (opts.signal?.cancelled) break;
    for (const mapped of decoder.push(event)) opts.emit(mapped);
  }
}

async function terminalMock(opts: TerminalOptions): Promise<void> {
  const { lines, code } = mockTerminalResult(opts.command, opts.files);
  for (const line of lines) {
    for (const chunk of chunkText(`${line.text}\n`, 30)) {
      if (opts.signal?.cancelled) break;
      opts.emit({ type: 'terminal_output', session_id: opts.sessionId, stream: line.stream, delta: chunk });
      await sleep(28);
    }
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

/** 应用静态预览状态（路线 A）：idle | building | ready | failed；kind: react | static | mock。 */
export interface PreviewStatus {
  session_id: string;
  status: 'idle' | 'building' | 'ready' | 'failed';
  kind: string;
  entry?: string | null;
  log: string;
  error?: string | null;
  runtime: string;
  updated_at?: string;
}

function mockPreviewStatus(sessionId: string, status: PreviewStatus['status'] = 'ready'): PreviewStatus {
  return {
    session_id: sessionId,
    status,
    kind: 'mock',
    entry: null,
    log: status === 'ready' ? '演示预览：未配置后端，展示本地占位页面。' : '',
    error: null,
    runtime: 'mock',
    updated_at: nowIso(),
  };
}

/** 预览 iframe 的同源地址（/api/sessions/{id}/preview/）。 */
export function previewFrameUrl(sessionId: string): string {
  const endpoint = getAgUiEndpoint();
  const base = endpoint ? apiBaseFromEndpoint(endpoint) : '/api';
  return `${base}/sessions/${encodeURIComponent(sessionId)}/preview/`;
}

/** 未配置后端（本地演示模式）时的占位预览页。 */
export function mockPreviewHtml(): string {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<style>
  body { margin: 0; font-family: system-ui, -apple-system, 'Segoe UI', sans-serif; background: #f6f7fb; color: #1f2937; }
  main { max-width: 720px; margin: 0 auto; padding: 32px 24px; }
  h1 { font-size: 24px; margin: 10px 0 8px; }
  p { color: #6b7280; margin: 0 0 24px; line-height: 1.6; }
  .tag { font-size: 11px; color: #2563eb; background: #eff6ff; padding: 3px 9px; border-radius: 999px; }
  .card { background: #fff; border: 1px solid #e5e7eb; border-radius: 14px; padding: 20px; box-shadow: 0 8px 24px rgba(15,23,42,.06); }
  ul { list-style: none; padding: 0; margin: 14px 0 0; display: grid; gap: 8px; }
  li { display: flex; justify-content: space-between; padding: 10px 12px; background: #f9fafb; border-radius: 10px; font-size: 14px; }
</style>
</head>
<body>
<main>
  <span class="tag">演示预览 · 未连接后端时展示</span>
  <h1>React 应用预览</h1>
  <p>这是本地 mock 模式下的占位预览页；连接后端后，这里会展示由会话产物经 Vite 构建的同源静态应用。</p>
  <div class="card">
    <strong>React 待办示例</strong>
    <ul>
      <li><span>拆分任务并分派给子 Agent</span><span>✓</span></li>
      <li><span>生成 React 组件并构建预览</span><span>✓</span></li>
      <li><span>在沙箱内运行与验证</span><span>进行中</span></li>
    </ul>
  </div>
</main>
</body>
</html>`;
}

async function previewRemote(
  sessionId: string,
  method: 'GET' | 'POST' | 'DELETE',
): Promise<PreviewStatus> {
  const endpoint = getAgUiEndpoint();
  const base = apiBaseFromEndpoint(endpoint);
  const response = await fetch(`${base}/sessions/${encodeURIComponent(sessionId)}/preview`, {
    method,
    headers: { Accept: 'application/json' },
  });
  if (response.status === 204) {
    return mockPreviewStatus(sessionId, 'idle');
  }
  if (!response.ok) {
    const body = (await response.json().catch(() => null)) as { error?: { message?: string } } | null;
    throw new RemoteHttpError(
      response.status,
      body?.error?.message ?? `预览接口返回 HTTP ${response.status}`,
    );
  }
  return (await response.json()) as PreviewStatus;
}

/** 读取会话当前预览状态；未配置后端时返回本地 mock 就绪状态。 */
export async function fetchPreview(sessionId: string): Promise<PreviewStatus> {
  if (!getAgUiEndpoint()) return mockPreviewStatus(sessionId);
  return previewRemote(sessionId, 'GET');
}

/** 构建预览（React 场景会在启网的沙箱内执行 npm install && vite build，耗时较长）。 */
export async function startPreview(sessionId: string): Promise<PreviewStatus> {
  if (!getAgUiEndpoint()) {
    await sleep(450);
    return mockPreviewStatus(sessionId);
  }
  return previewRemote(sessionId, 'POST');
}

/** 停止预览并清理构建产物。 */
export async function stopPreview(sessionId: string): Promise<void> {
  if (!getAgUiEndpoint()) return;
  await previewRemote(sessionId, 'DELETE');
}
