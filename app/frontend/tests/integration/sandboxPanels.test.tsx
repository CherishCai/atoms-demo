import { sonnerMock } from '../helpers/mocks';
import { jsonResponse } from '../helpers/http';
import { useState } from 'react';
import { act, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TerminalPanel } from '@/components/panel/TerminalPanel';
import { SandboxDock } from '@/components/panel/SandboxDock';
import { PreviewPanel } from '@/components/panel/PreviewPanel';
import type { FileArtifact, RunRecord, TerminalLine } from '@/lib/types';
import { useSandboxActions, type UseSandboxActionsOptions } from '@/pages/session/useSandboxActions';
import { hasActiveModal } from '@/hooks/useModalFocus';

const runArtifactMock = vi.hoisted(() =>
  vi.fn((_opts?: { onRemoteRejected?: (status: number, message: string) => void }) =>
    new Promise<void>(() => {}),
  ),
);
const runTerminalCommandMock = vi.hoisted(() =>
  vi.fn((_opts?: { onRemoteRejected?: (status: number, message: string) => void }) =>
    new Promise<void>(() => {}),
  ),
);
const toastMock = vi.hoisted(() => vi.fn());

vi.mock('@/lib/sandboxClient', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/sandboxClient')>();
  return {
    ...actual,
    runArtifact: runArtifactMock,
    runTerminalCommand: runTerminalCommandMock,
  };
});

vi.mock('@/components/ui/sonner', () => sonnerMock(toastMock));

const ts = '2026-01-01T00:00:00.000Z';

function run(overrides: Partial<RunRecord> = {}): RunRecord {
  return {
    id: 'run_1',
    session_id: 'ses_1',
    file_id: 'fil_1',
    command: "wc -l '调研报告.md' && head -n 20 '调研报告.md'",
    status: 'success',
    output: '3 调研报告.md\n# 调研报告\n',
    exit_code: 0,
    container_id: 'atoms-sbx-sesdemo',
    runtime: 'podman',
    created_at: ts,
    finished_at: ts,
    ...overrides,
  };
}

const lines: TerminalLine[] = [
  { id: 't1', stream: 'input', text: '$ ls\n' },
  { id: 't2', stream: 'stdout', text: 'docs/\nmodels.rs\n' },
  { id: 't3', stream: 'stderr', text: 'oops\n' },
];

const terminalBase = {
  lines,
  runtimeLabel: 'Podman 容器 · atoms-sbx-sesdemo',
  onSubmit: vi.fn(),
  onClear: vi.fn(),
  onClose: vi.fn(),
};

const runControlBase = {
  defaultCommand: "python3 'scripts/todo.py'",
  mode: 'args' as const,
  onModeChange: vi.fn(),
  args: '',
  onArgsChange: vi.fn(),
  command: '',
  onCommandChange: vi.fn(),
  onRun: vi.fn(),
};

describe('TerminalPanel run output and command controls', () => {
  it('shows success status, exit code, file name, runtime and merged output', () => {
    const onRerun = vi.fn();
    const runLines: TerminalLine[] = [
      { id: 'r1', stream: 'input', text: "$ wc -l '调研报告.md'\n" },
      { id: 'r2', stream: 'stdout', text: '3 调研报告.md\n# 调研报告\n' },
      { id: 'r3', stream: 'system', text: '运行成功 · 退出码 0\n' },
    ];
    render(
      <TerminalPanel
        {...terminalBase}
        lines={runLines}
        run={run()}
        runFileName="调研报告.md"
        onRerun={onRerun}
      />,
    );
    expect(screen.getByTestId('run-status')).toHaveTextContent('运行成功 · 退出码 0');
    expect(screen.getByTestId('terminal-runtime')).toHaveTextContent('Podman 容器 · atoms-sbx-sesdemo');
    expect(screen.getByTestId('terminal-output')).toHaveTextContent('3 调研报告.md');
    expect(screen.getByText('调研报告.md')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '重新运行' }));
    expect(onRerun).toHaveBeenCalled();
  });

  it('shows running state and disables rerun, prompt input and run controls', () => {
    render(
      <TerminalPanel
        {...terminalBase}
        run={run({ status: 'running', output: '', exit_code: null })}
        onRerun={vi.fn()}
        runControls={runControlBase}
      />,
    );
    expect(screen.getByTestId('run-status')).toHaveTextContent('运行中…');
    expect(screen.getByRole('button', { name: '重新运行' })).toBeDisabled();
    const input = screen.getByLabelText('终端命令输入');
    expect(input).toBeDisabled();
    expect(input).toHaveAttribute('placeholder', '运行中…');
    expect(screen.getByRole('button', { name: '按当前设置运行' })).toBeDisabled();
  });

  it('shows failed state with the exit code and a simulated runtime label', () => {
    render(
      <TerminalPanel
        {...terminalBase}
        runtimeLabel="模拟运行（未检测到 podman / docker）"
        run={run({ status: 'failed', exit_code: 1, runtime: 'simulated', container_id: null })}
      />,
    );
    expect(screen.getByTestId('run-status')).toHaveTextContent('运行失败 · 退出码 1');
    expect(screen.getByTestId('terminal-runtime')).toHaveTextContent('模拟运行（未检测到 podman / docker）');
    expect(screen.queryByRole('button', { name: '重新运行' })).not.toBeInTheDocument();
  });

  it('shows a busy run status before run_started and hides it when idle', () => {
    const { rerender } = render(<TerminalPanel {...terminalBase} lines={[]} runBusy />);
    expect(screen.getByTestId('run-status')).toHaveTextContent('运行中…');
    expect(screen.getByTestId('terminal-output')).toHaveTextContent('已连接到会话沙箱容器');

    rerender(<TerminalPanel {...terminalBase} lines={[]} run={null} runBusy={false} />);
    expect(screen.queryByTestId('run-status')).not.toBeInTheDocument();
    expect(screen.queryByTestId('run-bar')).not.toBeInTheDocument();
  });

  it('edits and submits appended arguments in args mode', () => {
    const onArgsChange = vi.fn();
    const onRun = vi.fn();
    render(
      <TerminalPanel
        {...terminalBase}
        run={run()}
        runControls={{ ...runControlBase, onArgsChange, onRun }}
      />,
    );
    expect(screen.getByTestId('run-command-bar')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '参数' })).toHaveAttribute('aria-pressed', 'true');
    const input = screen.getByLabelText('运行参数');
    expect(input).toHaveAttribute('title', "默认命令：python3 'scripts/todo.py'");
    fireEvent.change(input, { target: { value: 'data/sales.csv --top 3' } });
    expect(onArgsChange).toHaveBeenCalledWith('data/sales.csv --top 3');
    fireEvent.click(screen.getByRole('button', { name: '按当前设置运行' }));
    expect(onRun).toHaveBeenCalledTimes(1);
  });

  it('switches to full command mode, validates emptiness and disables while running', () => {
    const onModeChange = vi.fn();
    const onRun = vi.fn();
    const props = { ...runControlBase, onModeChange, onRun };
    const { rerender } = render(
      <TerminalPanel {...terminalBase} run={run()} runControls={{ ...props, mode: 'args' }} />,
    );

    fireEvent.click(screen.getByRole('button', { name: '完整命令' }));
    expect(onModeChange).toHaveBeenCalledWith('command');

    rerender(
      <TerminalPanel
        {...terminalBase}
        run={run()}
        runControls={{ ...props, mode: 'command', command: '' }}
      />,
    );
    expect(screen.getByLabelText('完整运行命令')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '按当前设置运行' })).toBeDisabled();

    rerender(
      <TerminalPanel
        {...terminalBase}
        run={run()}
        runControls={{ ...props, mode: 'command', command: "python3 'scripts/todo.py' list" }}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: '按当前设置运行' }));
    expect(onRun).toHaveBeenCalledTimes(1);

    rerender(
      <TerminalPanel
        {...terminalBase}
        run={run({ status: 'running', output: '', exit_code: null })}
        runControls={{ ...props, mode: 'command', command: "python3 'scripts/todo.py' list" }}
      />,
    );
    expect(screen.getByLabelText('完整运行命令')).toBeDisabled();
    expect(screen.getByRole('button', { name: '按当前设置运行' })).toBeDisabled();
  });
});

describe('TerminalPanel', () => {
  const baseProps = {
    lines,
    runtimeLabel: 'Podman 容器 · atoms-sbx-sesdemo',
    onSubmit: vi.fn(),
    onClear: vi.fn(),
    onClose: vi.fn(),
  };

  it('renders lines with stream styles and the runtime label', () => {
    const { container } = render(<TerminalPanel {...baseProps} />);
    expect(screen.getByTestId('terminal-runtime')).toHaveTextContent('Podman 容器 · atoms-sbx-sesdemo');
    expect(screen.getByTestId('terminal-output')).toHaveTextContent('docs/');
    expect(screen.getByTestId('terminal-output')).toHaveTextContent('oops');
    const pres = container.querySelectorAll('[data-testid="terminal-output"] pre');
    expect(pres).toHaveLength(3);
    expect(pres[0].className).toContain('text-[#7fb3ff]');
    expect(pres[2].className).toContain('text-[#f48771]');
  });

  it('shows the empty state when there are no lines', () => {
    render(<TerminalPanel {...baseProps} lines={[]} />);
    expect(screen.getByText(/已连接到会话沙箱容器/)).toBeInTheDocument();
  });

  it('submits a trimmed command on button click and Enter, ignoring empty input', () => {
    const onSubmit = vi.fn();
    render(<TerminalPanel {...baseProps} onSubmit={onSubmit} />);
    const input = screen.getByLabelText('终端命令输入');
    expect(screen.getByRole('button', { name: '执行命令' })).toBeDisabled();

    fireEvent.change(input, { target: { value: '  ls  ' } });
    fireEvent.click(screen.getByRole('button', { name: '执行命令' }));
    expect(onSubmit).toHaveBeenCalledWith('ls');
    expect(input).toHaveValue('');

    fireEvent.change(input, { target: { value: 'pwd' } });
    fireEvent.submit(input.closest('form')!);
    expect(onSubmit).toHaveBeenCalledWith('pwd');
  });

  it('disables submit and shows the busy placeholder while executing', () => {
    const onSubmit = vi.fn();
    render(<TerminalPanel {...baseProps} busy onSubmit={onSubmit} />);
    const input = screen.getByLabelText('终端命令输入');
    expect(input).toHaveAttribute('placeholder', '命令执行中…');
    fireEvent.change(input, { target: { value: 'ls' } });
    fireEvent.submit(input.closest('form')!);
    expect(onSubmit).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: '执行命令' })).toBeDisabled();
  });

  it('wires clear and close buttons', () => {
    const onClear = vi.fn();
    const onClose = vi.fn();
    render(<TerminalPanel {...baseProps} onClear={onClear} onClose={onClose} />);
    fireEvent.click(screen.getByRole('button', { name: '清屏' }));
    fireEvent.click(screen.getByRole('button', { name: '关闭终端' }));
    expect(onClear).toHaveBeenCalled();
    expect(onClose).toHaveBeenCalled();
  });

  it('shows the fullscreen hint, marks data-fullscreen and focuses the input', () => {
    render(<TerminalPanel {...baseProps} fullscreen />);
    expect(screen.getByTestId('terminal-panel')).toHaveAttribute('data-fullscreen', 'true');
    expect(screen.getByText('全屏模式 · 按 Esc 退出')).toBeInTheDocument();
    expect(screen.getByLabelText('终端命令输入')).toHaveFocus();
  });

  it('walks through the command history with ArrowUp / ArrowDown and restores the draft', () => {
    const onSubmit = vi.fn();
    const { rerender } = render(<TerminalPanel {...baseProps} onSubmit={onSubmit} />);
    const input = screen.getByLabelText('终端命令输入');

    // Execute a new command: it joins the history derived from the transcript.
    fireEvent.change(input, { target: { value: 'pwd' } });
    fireEvent.submit(input.closest('form')!);
    const withHistory = [
      ...lines,
      { id: 't4', stream: 'input' as const, text: '$ pwd\n' },
      { id: 't5', stream: 'stdout' as const, text: '/workspace\n' },
    ];
    rerender(<TerminalPanel {...baseProps} lines={withHistory} onSubmit={onSubmit} />);

    fireEvent.change(input, { target: { value: 'dr' } });
    fireEvent.keyDown(input, { key: 'ArrowUp' });
    expect(input).toHaveValue('pwd');
    fireEvent.keyDown(input, { key: 'ArrowUp' });
    expect(input).toHaveValue('ls');
    // Already at the oldest entry: stays there.
    fireEvent.keyDown(input, { key: 'ArrowUp' });
    expect(input).toHaveValue('ls');
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    expect(input).toHaveValue('pwd');
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    expect(input).toHaveValue('dr');
    expect(onSubmit).toHaveBeenCalledTimes(1);
  });

  it('suggests commands and files, completes with Tab and applies clicked suggestions', () => {
    const onSubmit = vi.fn();
    render(
      <TerminalPanel
        {...baseProps}
        onSubmit={onSubmit}
        fileNames={['调研报告.md', 'docs/调研报告.md', 'models.rs']}
      />,
    );
    const input = screen.getByLabelText('终端命令输入');

    // Command prefix suggestions.
    fireEvent.change(input, { target: { value: 'he' } });
    expect(screen.getByRole('listbox', { name: '命令建议' })).toBeInTheDocument();
    expect(screen.getByRole('option', { name: 'help' })).toBeInTheDocument();
    fireEvent.keyDown(input, { key: 'Tab' });
    expect(input).toHaveValue('help');
    expect(screen.queryByRole('listbox', { name: '命令建议' })).not.toBeInTheDocument();

    // File argument suggestions for cat, applied by click.
    fireEvent.change(input, { target: { value: 'cat 调' } });
    fireEvent.click(screen.getByRole('option', { name: 'cat 调研报告.md' }));
    expect(input).toHaveValue('cat 调研报告.md');
    expect(input).toHaveFocus();

    fireEvent.submit(input.closest('form')!);
    expect(onSubmit).toHaveBeenCalledWith('cat 调研报告.md');
  });

  it('hides suggestions while a command is running', () => {
    render(<TerminalPanel {...baseProps} busy fileNames={['models.rs']} />);
    const input = screen.getByLabelText('终端命令输入');
    fireEvent.change(input, { target: { value: 'c' } });
    expect(screen.queryByRole('listbox', { name: '命令建议' })).not.toBeInTheDocument();
  });

  it('clears prompt input, draft and history cursor when the session changes', () => {
    const sessionLines: TerminalLine[] = [
      { id: 'h1', session_id: 'ses_a', stream: 'input', text: '$ ls\n' },
      { id: 'h2', session_id: 'ses_a', stream: 'input', text: '$ pwd\n' },
    ];
    const { rerender } = render(
      <TerminalPanel {...baseProps} lines={sessionLines} sessionId="ses_a" />,
    );
    const input = screen.getByLabelText('终端命令输入');
    fireEvent.change(input, { target: { value: 'draft-a' } });
    fireEvent.keyDown(input, { key: 'ArrowUp' });
    expect(input).toHaveValue('pwd');
    fireEvent.keyDown(input, { key: 'ArrowUp' });
    expect(input).toHaveValue('ls');

    // 切换到会话 B：输入、历史游标与草稿都应重置。
    rerender(<TerminalPanel {...baseProps} lines={sessionLines} sessionId="ses_b" />);
    expect(input).toHaveValue('');
    fireEvent.keyDown(input, { key: 'ArrowUp' });
    expect(input).toHaveValue('pwd');
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    expect(input).toHaveValue('');
  });
});

describe('useSandboxActions session isolation', () => {
  const file: FileArtifact = {
    id: 'fil_1',
    session_id: 'ses_a',
    name: 'main.py',
    path: 'main.py',
    language: 'python',
    size_bytes: 10,
    summary: '',
    content: 'print(1)',
    status: 'done',
    created_at: ts,
  };

  function makeOptions(sessionId: string): UseSandboxActionsOptions {
    return {
      sessionId,
      files: [file],
      runsSource: [],
      terminalSource: [],
      applyEngineEvent: vi.fn(),
      handleBackendFallback: vi.fn(),
      setMobilePanel: vi.fn(),
      setDockTab: vi.fn(),
    };
  }

  it('resets run options, busy flags and terminal state when sessionId changes', () => {
    runArtifactMock.mockClear();
    runTerminalCommandMock.mockClear();
    const { result, rerender } = renderHook((props) => useSandboxActions(props), {
      initialProps: makeOptions('ses_a'),
    });

    act(() => {
      result.current.setRunArgs('--top 3');
      result.current.handleRunModeChange('command');
      result.current.setRunCustomCommand('python3 main.py');
    });
    expect(result.current.runArgs).toBe('--top 3');
    expect(result.current.runCommandMode).toBe('command');
    expect(result.current.runCustomCommand).toBe('python3 main.py');

    act(() => {
      result.current.handleRunWithOptions();
      result.current.handleTerminalSubmit('ls');
    });
    expect(result.current.runBusy).toBe(true);
    expect(result.current.terminalBusy).toBe(true);
    expect(runArtifactMock).toHaveBeenCalledTimes(1);
    expect(runTerminalCommandMock).toHaveBeenCalledTimes(1);

    rerender(makeOptions('ses_b'));

    expect(result.current.runArgs).toBe('');
    expect(result.current.runCommandMode).toBe('args');
    expect(result.current.runCustomCommand).toBe('');
    expect(result.current.runBusy).toBe(false);
    expect(result.current.terminalBusy).toBe(false);
  });

  it('maps remote rejection statuses for run and terminal to toast titles with the server message', async () => {
    const cases: Array<[number, string]> = [
      [401, '需要访问令牌'],
      [403, '远端请求被拒绝'],
      [404, '远端无此会话'],
      [409, '会话正在运行'],
      [429, '请求过于频繁'],
      [503, '服务暂不可用'],
      [418, '远端请求被拒绝'],
    ];
    toastMock.mockClear();
    runArtifactMock.mockImplementationOnce(async (opts) => {
      for (const [status] of cases) opts?.onRemoteRejected?.(status, `run-${status}`);
    });
    runTerminalCommandMock.mockImplementationOnce(async (opts) => {
      for (const [status] of cases) opts?.onRemoteRejected?.(status, `terminal-${status}`);
    });
    const { result, unmount } = renderHook(() => useSandboxActions(makeOptions('ses_a')));

    act(() => {
      result.current.handleRunWithOptions();
    });
    await waitFor(() => expect(result.current.runBusy).toBe(false));
    for (const [status, title] of cases) {
      expect(toastMock).toHaveBeenCalledWith(title, { description: `run-${status}` });
    }

    toastMock.mockClear();
    act(() => {
      result.current.handleTerminalSubmit('ls');
    });
    await waitFor(() => expect(result.current.terminalBusy).toBe(false));
    for (const [status, title] of cases) {
      expect(toastMock).toHaveBeenCalledWith(title, { description: `terminal-${status}` });
    }
    unmount();
  });
});

describe('SandboxDock', () => {
  const baseProps = {
    tab: 'terminal' as const,
    onTabChange: vi.fn(),
    onClose: vi.fn(),
    runs: [run()],
    fileNameForRun: () => '调研报告.md',
    onRerun: vi.fn(),
    terminalLines: lines,
    onTerminalSubmit: vi.fn(),
    onTerminalClear: vi.fn(),
  };

  it('renders the merged terminal tab with run status and switches to preview', () => {
    const onTabChange = vi.fn();
    render(<SandboxDock {...baseProps} onTabChange={onTabChange} />);
    const terminalTab = screen.getByRole('tab', { name: /终端/ });
    const previewTab = screen.getByRole('tab', { name: /预览/ });
    expect(terminalTab).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByTestId('terminal-panel')).toBeInTheDocument();
    expect(screen.getByTestId('run-status')).toHaveTextContent('运行成功 · 退出码 0');
    expect(screen.queryByTestId('preview-panel')).not.toBeInTheDocument();
    expect(screen.queryByRole('tab', { name: /运行输出/ })).not.toBeInTheDocument();

    fireEvent.click(previewTab);
    expect(onTabChange).toHaveBeenCalledWith('preview');
  });

  it('shows the running pulse on the terminal tab while a run is active', () => {
    render(
      <SandboxDock
        {...baseProps}
        tab="terminal"
        runs={[run({ status: 'running' })]}
      />,
    );
    expect(screen.getByTestId('terminal-panel')).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: /终端/ })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('tab', { name: /终端/ }).querySelector('.animate-pulse')).toBeTruthy();
    expect(screen.getByTestId('run-status')).toHaveTextContent('运行中…');
  });

  it('toggles fullscreen and close via the toolbar buttons', () => {
    const onToggleFullscreen = vi.fn();
    const onClose = vi.fn();
    const { rerender } = render(
      <SandboxDock {...baseProps} onToggleFullscreen={onToggleFullscreen} onClose={onClose} />,
    );
    const fsBtn = screen.getByRole('button', { name: '全屏显示' });
    expect(fsBtn).toHaveAttribute('aria-pressed', 'false');
    fireEvent.click(fsBtn);
    expect(onToggleFullscreen).toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: '收起运行与终端面板' }));
    expect(onClose).toHaveBeenCalled();

    rerender(<SandboxDock {...baseProps} fullscreen onToggleFullscreen={onToggleFullscreen} />);
    expect(screen.getByTestId('sandbox-dock')).toHaveAttribute('data-fullscreen', 'true');
    const exitBtn = screen.getByRole('button', { name: '退出全屏' });
    expect(exitBtn).toHaveAttribute('aria-pressed', 'true');
    fireEvent.click(exitBtn);
    expect(onToggleFullscreen).toHaveBeenCalledTimes(2);
  });

  it('fills the column between header and composer while open, and expands to fullscreen', () => {
    const { rerender } = render(<SandboxDock {...baseProps} onToggleFullscreen={vi.fn()} />);
    const dock = screen.getByTestId('sandbox-dock');
    expect(dock).toHaveAttribute('data-dock-layout', 'fill');
    expect(dock.className).toContain('flex-1');
    expect(dock.className).toContain('min-h-0');
    expect(dock.className).not.toContain('52vh');
    expect(dock.className).not.toContain('max-h-');
    expect(dock.className).not.toContain('shrink-0');

    rerender(<SandboxDock {...baseProps} fullscreen onToggleFullscreen={vi.fn()} />);
    const fullDock = screen.getByTestId('sandbox-dock');
    expect(fullDock).toHaveAttribute('data-dock-layout', 'fullscreen');
    expect(fullDock.className).toContain('fixed inset-0');
  });

  it('exposes fullscreen as a modal dialog with focus trap and focus restoration', () => {
    function FullscreenHarness() {
      const [fullscreen, setFullscreen] = useState(false);
      return (
        <SandboxDock
          {...baseProps}
          fullscreen={fullscreen}
          onToggleFullscreen={() => setFullscreen((v) => !v)}
        />
      );
    }

    render(<FullscreenHarness />);
    const dock = screen.getByTestId('sandbox-dock');
    expect(dock).toHaveAttribute('aria-label', '运行与终端');
    expect(dock).not.toHaveAttribute('role');
    expect(dock).not.toHaveAttribute('aria-modal');

    const fullscreenButton = screen.getByRole('button', { name: '全屏显示' });
    fullscreenButton.focus();
    fireEvent.click(fullscreenButton);

    const dialog = screen.getByRole('dialog', { name: '全屏终端' });
    expect(dialog).toHaveAttribute('aria-modal', 'true');
    expect(dialog).toHaveAttribute('data-fullscreen', 'true');
    // 全屏终端纳入全局弹层栈。
    expect(hasActiveModal()).toBe(true);
    // The terminal prompt keeps initial focus instead of being overridden by the dock.
    expect(screen.getByLabelText('终端命令输入')).toHaveFocus();

    const focusables = Array.from(
      dialog.querySelectorAll<HTMLElement>('button:not([disabled]), input:not([disabled])'),
    );
    expect(focusables.length).toBeGreaterThan(0);
    const first = focusables[0];
    const last = focusables[focusables.length - 1];
    last.focus();
    fireEvent.keyDown(window, { key: 'Tab' });
    expect(document.activeElement).toBe(first);
    first.focus();
    fireEvent.keyDown(window, { key: 'Tab', shiftKey: true });
    expect(document.activeElement).toBe(last);

    fireEvent.click(screen.getByRole('button', { name: '退出全屏' }));
    const restored = screen.getByTestId('sandbox-dock');
    expect(restored).not.toHaveAttribute('aria-modal');
    expect(restored).not.toHaveAttribute('role');
    expect(restored).toHaveAttribute('aria-label', '运行与终端');
    expect(hasActiveModal()).toBe(false);
    expect(screen.getByRole('button', { name: '全屏显示' })).toHaveFocus();
  });

  it('exits fullscreen on Escape and restores focus to the trigger', () => {
    function FullscreenHarness() {
      const [fullscreen, setFullscreen] = useState(false);
      return (
        <SandboxDock
          {...baseProps}
          fullscreen={fullscreen}
          onToggleFullscreen={() => setFullscreen((v) => !v)}
        />
      );
    }

    render(<FullscreenHarness />);
    const fullscreenButton = screen.getByRole('button', { name: '全屏显示' });
    fullscreenButton.focus();
    fireEvent.click(fullscreenButton);
    expect(screen.getByRole('dialog', { name: '全屏终端' })).toBeInTheDocument();
    expect(hasActiveModal()).toBe(true);

    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByRole('dialog', { name: '全屏终端' })).not.toBeInTheDocument();
    expect(hasActiveModal()).toBe(false);
    expect(screen.getByRole('button', { name: '全屏显示' })).toHaveFocus();
  });

  it('labels fullscreen preview correctly and keeps focus inside the dock across tab switches', () => {
    function FullscreenTabHarness() {
      const [fullscreen, setFullscreen] = useState(false);
      const [tab, setTab] = useState<'terminal' | 'preview'>('terminal');
      return (
        <SandboxDock
          {...baseProps}
          tab={tab}
          onTabChange={setTab}
          sessionId="ses_1"
          fullscreen={fullscreen}
          onToggleFullscreen={() => setFullscreen((v) => !v)}
        />
      );
    }
    render(<FullscreenTabHarness />);
    fireEvent.click(screen.getByRole('button', { name: '全屏显示' }));
    expect(screen.getByRole('dialog', { name: '全屏终端' })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('tab', { name: /预览/ }));
    const previewDialog = screen.getByRole('dialog', { name: '全屏预览' });
    expect(previewDialog).toHaveAttribute('aria-modal', 'true');
    expect(screen.getByTestId('preview-panel').contains(document.activeElement)).toBe(true);
    expect(document.activeElement).not.toBe(screen.getByRole('tab', { name: /预览/ }));

    fireEvent.click(screen.getByRole('tab', { name: /终端/ }));
    expect(screen.getByRole('dialog', { name: '全屏终端' })).toBeInTheDocument();
  });

  it('hides the fullscreen button when no handler is provided', () => {
    render(<SandboxDock {...baseProps} />);
    expect(screen.queryByRole('button', { name: '全屏显示' })).not.toBeInTheDocument();
  });

  it('renders the preview tab and switches to it', () => {
    const onTabChange = vi.fn();
    render(
      <SandboxDock
        {...baseProps}
        tab="preview"
        sessionId="ses_1"
        onTabChange={onTabChange}
      />,
    );
    expect(screen.getByTestId('preview-panel')).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: /预览/ })).toHaveAttribute('aria-selected', 'true');
    fireEvent.click(screen.getByRole('tab', { name: /终端/ }));
    expect(onTabChange).toHaveBeenCalledWith('terminal');
  });
});

describe('PreviewPanel', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it('auto-loads the mock preview iframe and exposes toolbar actions', async () => {
    const onClose = vi.fn();
    render(<PreviewPanel sessionId="ses_1" onClose={onClose} />);
    const iframe = await screen.findByTestId('preview-frame');
    expect(screen.getByTestId('preview-status')).toHaveTextContent('预览就绪');
    expect(iframe).toHaveAttribute('title', '应用预览');
    expect(iframe).toHaveAttribute('sandbox', 'allow-scripts allow-forms allow-modals');
    expect(iframe.getAttribute('sandbox')).not.toContain('allow-same-origin');
    expect(iframe.getAttribute('srcdoc')).toContain('React 应用预览');
    expect(screen.getByRole('button', { name: '刷新预览' })).toBeEnabled();
    expect(screen.getByRole('button', { name: '新窗口打开预览' })).toBeDisabled();
    expect(screen.getByText('构建日志')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '关闭预览面板' }));
    expect(onClose).toHaveBeenCalled();
  });

  it('polls while the backend reports a build in progress', async () => {
    vi.stubEnv('VITE_AGUI_ENDPOINT', 'http://127.0.0.1:8080/api/ag-ui');
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            session_id: 'ses_1',
            status: 'building',
            kind: '',
            entry: null,
            log: '',
            error: null,
            runtime: 'podman',
          }),
          { status: 200 },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            session_id: 'ses_1',
            status: 'ready',
            kind: 'react',
            entry: 'index.html',
            log: 'vite build ok',
            error: null,
            runtime: 'podman',
          }),
          { status: 200 },
        ),
      );

    render(<PreviewPanel sessionId="ses_1" onClose={vi.fn()} />);
    expect(await screen.findByTestId('preview-status')).toHaveTextContent('构建中');
    const iframe = await screen.findByTestId('preview-frame', undefined, { timeout: 5_000 });
    expect(screen.getByTestId('preview-status')).toHaveTextContent('预览就绪');
    expect(iframe).toHaveAttribute(
      'src',
      'http://127.0.0.1:8080/api/sessions/ses_1/preview/',
    );
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('polls after POST returns building until the background build is ready', async () => {
    vi.stubEnv('VITE_AGUI_ENDPOINT', 'http://127.0.0.1:8080/api/ag-ui');
    let getCalls = 0;
    const status = (value: string) => ({
      session_id: 'ses_1',
      status: value,
      kind: '',
      entry: null,
      log: '',
      error: null,
      runtime: 'podman',
    });
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.endsWith('/preview') && init?.method === 'POST') {
        return jsonResponse(status('building'));
      }
      if (url.endsWith('/preview')) {
        getCalls += 1;
        return jsonResponse(status(getCalls === 1 ? 'idle' : getCalls === 2 ? 'building' : 'ready'));
      }
      return new Response(null, { status: 404 });
    });

    render(<PreviewPanel sessionId="ses_1" onClose={vi.fn()} />);
    const iframe = await screen.findByTestId('preview-frame', undefined, { timeout: 10_000 });
    expect(iframe).toHaveAttribute('src', 'http://127.0.0.1:8080/api/sessions/ses_1/preview/');
    expect(screen.getByTestId('preview-status')).toHaveTextContent('预览就绪');
  });


  it('discards a stale preview response after switching sessions', async () => {
    vi.stubEnv('VITE_AGUI_ENDPOINT', 'http://127.0.0.1:8080/api/ag-ui');
    const pending = new Map<string, (response: Response) => void>();
    vi.spyOn(globalThis, 'fetch').mockImplementation((input) => {
      const url = String(input);
      const key = url.includes('/sessions/ses_1/') ? 'ses_1' : 'ses_2';
      return new Promise<Response>((resolve) => {
        pending.set(key, resolve);
      });
    });

    const { rerender } = render(<PreviewPanel sessionId="ses_1" onClose={vi.fn()} />);
    await waitFor(() => expect(pending.has('ses_1')).toBe(true));

    rerender(<PreviewPanel sessionId="ses_2" onClose={vi.fn()} />);
    await waitFor(() => expect(pending.has('ses_2')).toBe(true));

    await act(async () => {
      pending.get('ses_2')?.(
        new Response(
          JSON.stringify({
            session_id: 'ses_2',
            status: 'ready',
            kind: 'react',
            entry: 'index.html',
            log: 'ok',
            error: null,
            runtime: 'podman',
          }),
          { status: 200 },
        ),
      );
    });
    const iframe = await screen.findByTestId('preview-frame');
    expect(iframe).toHaveAttribute('src', 'http://127.0.0.1:8080/api/sessions/ses_2/preview/');

    await act(async () => {
      pending.get('ses_1')?.(
        new Response(
          JSON.stringify({
            session_id: 'ses_1',
            status: 'failed',
            kind: '',
            entry: null,
            log: '',
            error: '旧会话响应失败',
            runtime: 'podman',
          }),
          { status: 200 },
        ),
      );
      await Promise.resolve();
    });
    expect(screen.getByTestId('preview-status')).toHaveTextContent('预览就绪');
    expect(screen.queryByText('旧会话响应失败')).not.toBeInTheDocument();
    expect(screen.getByTestId('preview-frame')).toHaveAttribute(
      'src',
      'http://127.0.0.1:8080/api/sessions/ses_2/preview/',
    );
  });

  it('shows a build failure with retry and can stop a ready preview', async () => {
    const endpoint = 'http://127.0.0.1:8080/api/ag-ui';
    vi.stubEnv('VITE_AGUI_ENDPOINT', endpoint);
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            session_id: 'ses_1',
            status: 'failed',
            kind: '',
            entry: null,
            log: 'npm ERR! network',
            error: '预览构建失败（退出码 1）',
            runtime: 'podman',
          }),
          { status: 200 },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            session_id: 'ses_1',
            status: 'ready',
            kind: 'react',
            entry: 'index.html',
            log: 'vite build ok',
            error: null,
            runtime: 'podman',
          }),
          { status: 200 },
        ),
      )
      .mockResolvedValueOnce(new Response(null, { status: 204 }));

    render(<PreviewPanel sessionId="ses_1" onClose={vi.fn()} />);
    expect(await screen.findByText('预览构建失败（退出码 1）')).toBeInTheDocument();
    expect(screen.getByText(/npm ERR! network/)).toBeInTheDocument();
    expect(screen.getByTestId('preview-status')).toHaveTextContent('构建失败');

    fireEvent.click(screen.getByRole('button', { name: '重试构建' }));
    const iframe = await screen.findByTestId('preview-frame');
    expect(screen.getByTestId('preview-status')).toHaveTextContent('预览就绪');
    expect(iframe).toHaveAttribute(
      'src',
      'http://127.0.0.1:8080/api/sessions/ses_1/preview/',
    );

    fireEvent.click(screen.getByRole('button', { name: '停止预览' }));
    await waitFor(() => expect(screen.getByText('尚未构建预览')).toBeInTheDocument());
    expect(fetchMock).toHaveBeenCalledWith(
      'http://127.0.0.1:8080/api/sessions/ses_1/preview',
      expect.objectContaining({ method: 'DELETE' }),
    );
    vi.unstubAllEnvs();
  });
});
