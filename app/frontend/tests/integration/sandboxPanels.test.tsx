import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { RunPanel } from '@/components/panel/RunPanel';
import { TerminalPanel } from '@/components/panel/TerminalPanel';
import { SandboxDock } from '@/components/panel/SandboxDock';
import type { RunRecord, TerminalLine } from '@/lib/types';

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

describe('RunPanel', () => {
  it('shows success status, exit code, sandbox label and output', () => {
    render(<RunPanel run={run()} fileName="调研报告.md" onClose={vi.fn()} onRerun={vi.fn()} />);
    expect(screen.getByTestId('run-status')).toHaveTextContent('运行成功 · 退出码 0');
    expect(screen.getByTestId('run-sandbox')).toHaveTextContent('Podman 容器 · atoms-sbx-sesdemo');
    expect(screen.getByTestId('run-output')).toHaveTextContent('3 调研报告.md');
    expect(screen.getByText('调研报告.md')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '重新运行' })).toBeEnabled();
  });

  it('shows running state and disables rerun', () => {
    render(<RunPanel run={run({ status: 'running', output: '', exit_code: null })} onClose={vi.fn()} onRerun={vi.fn()} />);
    expect(screen.getByTestId('run-status')).toHaveTextContent('运行中…');
    expect(screen.getByRole('button', { name: '重新运行' })).toBeDisabled();
  });

  it('shows failed state with the exit code and a simulated label', () => {
    render(
      <RunPanel
        run={run({ status: 'failed', exit_code: 1, runtime: 'simulated', container_id: null })}
        onClose={vi.fn()}
      />,
    );
    expect(screen.getByTestId('run-status')).toHaveTextContent('运行失败 · 退出码 1');
    expect(screen.getByTestId('run-sandbox')).toHaveTextContent('模拟运行（未检测到 podman / docker）');
    expect(screen.queryByRole('button', { name: '重新运行' })).not.toBeInTheDocument();
  });

  it('shows empty and busy hints, and wires close/rerun callbacks', () => {
    const onClose = vi.fn();
    const onRerun = vi.fn();
    const { rerender } = render(
      <RunPanel run={null} busy={false} onClose={onClose} onRerun={onRerun} />,
    );
    expect(screen.getByTestId('run-output')).toHaveTextContent('尚未运行');
    expect(screen.getByTestId('run-sandbox')).toHaveTextContent('Podman 容器 · 等待创建');

    rerender(<RunPanel run={null} busy onClose={onClose} onRerun={onRerun} />);
    expect(screen.getByText('正在准备沙箱容器并启动运行…')).toBeInTheDocument();
    expect(screen.getByTestId('run-status')).toHaveTextContent('运行中…');

    fireEvent.click(screen.getByRole('button', { name: '关闭运行面板' }));
    expect(onClose).toHaveBeenCalled();
    rerender(<RunPanel run={run()} onClose={onClose} onRerun={onRerun} />);
    fireEvent.click(screen.getByRole('button', { name: '重新运行' }));
    expect(onRerun).toHaveBeenCalled();
  });
});

describe('RunPanel command controls', () => {
  const base = {
    defaultCommand: "python3 'scripts/todo.py'",
    mode: 'args' as const,
    onModeChange: vi.fn(),
    args: '',
    onArgsChange: vi.fn(),
    command: '',
    onCommandChange: vi.fn(),
    onRun: vi.fn(),
  };

  it('edits and submits appended arguments in args mode', () => {
    const onArgsChange = vi.fn();
    const onRun = vi.fn();
    render(
      <RunPanel
        run={run()}
        onClose={vi.fn()}
        controls={{ ...base, onArgsChange, onRun }}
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
    const props = { ...base, onModeChange, onRun };
    const { rerender } = render(
      <RunPanel run={run()} onClose={vi.fn()} controls={{ ...props, mode: 'args' }} />,
    );

    fireEvent.click(screen.getByRole('button', { name: '完整命令' }));
    expect(onModeChange).toHaveBeenCalledWith('command');

    rerender(
      <RunPanel run={run()} onClose={vi.fn()} controls={{ ...props, mode: 'command', command: '' }} />,
    );
    expect(screen.getByLabelText('完整运行命令')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '按当前设置运行' })).toBeDisabled();

    rerender(
      <RunPanel
        run={run()}
        onClose={vi.fn()}
        controls={{ ...props, mode: 'command', command: "python3 'scripts/todo.py' list" }}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: '按当前设置运行' }));
    expect(onRun).toHaveBeenCalledTimes(1);

    rerender(
      <RunPanel
        run={run({ status: 'running', output: '', exit_code: null })}
        onClose={vi.fn()}
        controls={{ ...props, mode: 'command', command: "python3 'scripts/todo.py' list" }}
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
});

describe('SandboxDock', () => {
  const baseProps = {
    tab: 'run' as const,
    onTabChange: vi.fn(),
    onClose: vi.fn(),
    runs: [run()],
    fileNameForRun: () => '调研报告.md',
    onRerun: vi.fn(),
    terminalLines: lines,
    onTerminalSubmit: vi.fn(),
    onTerminalClear: vi.fn(),
  };

  it('renders the run tab with count and switches tabs', () => {
    const onTabChange = vi.fn();
    render(<SandboxDock {...baseProps} onTabChange={onTabChange} />);
    const runTab = screen.getByRole('tab', { name: /运行输出/ });
    const terminalTab = screen.getByRole('tab', { name: /终端/ });
    expect(runTab).toHaveAttribute('aria-selected', 'true');
    expect(runTab).toHaveTextContent('1');
    expect(screen.getByTestId('run-panel')).toBeInTheDocument();
    expect(screen.queryByTestId('terminal-panel')).not.toBeInTheDocument();

    fireEvent.click(terminalTab);
    expect(onTabChange).toHaveBeenCalledWith('terminal');
  });

  it('renders the terminal tab when selected and shows the running pulse', () => {
    render(
      <SandboxDock
        {...baseProps}
        tab="terminal"
        runs={[run({ status: 'running' })]}
      />,
    );
    expect(screen.getByTestId('terminal-panel')).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: /终端/ })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('tab', { name: /运行输出/ }).querySelector('.animate-pulse')).toBeTruthy();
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

  it('hides the fullscreen button when no handler is provided', () => {
    render(<SandboxDock {...baseProps} />);
    expect(screen.queryByRole('button', { name: '全屏显示' })).not.toBeInTheDocument();
  });
});
