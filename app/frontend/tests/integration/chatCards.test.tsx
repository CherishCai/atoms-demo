import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ClarificationCard } from '@/components/chat/ClarificationCard';
import { AssignmentCard } from '@/components/chat/AssignmentCard';
import { ToolCallList } from '@/components/chat/ToolCallList';
import type { Clarification, ToolCall } from '@/lib/types';

const ts = '2026-01-01T00:00:00.000Z';

const question: Clarification = {
  prompt: '初版希望优先交付什么？',
  options: [
    { id: 'opt_runnable', label: '先做可运行版本 + 设计文档' },
    { id: 'opt_prototype', label: '前端原型 + 后端代码' },
  ],
  allow_custom: true,
  status: 'waiting',
};

describe('ClarificationCard', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('renders options, custom input and keeps submit disabled until a choice is made', () => {
    render(<ClarificationCard question={question} />);
    expect(screen.getByText('初版希望优先交付什么？')).toBeInTheDocument();
    expect(screen.getAllByRole('radio')).toHaveLength(2);
    expect(screen.getByRole('button', { name: /下一个/ })).toBeDisabled();
    expect(screen.getByLabelText('其他答案')).toBeInTheDocument();
  });

  it('submits the selected option', () => {
    const onAnswer = vi.fn();
    render(<ClarificationCard question={question} onAnswer={onAnswer} />);
    fireEvent.click(screen.getByRole('radio', { name: '先做可运行版本 + 设计文档' }));
    expect(screen.getByRole('radio', { name: '先做可运行版本 + 设计文档' })).toHaveAttribute(
      'aria-checked',
      'true',
    );
    fireEvent.click(screen.getByRole('button', { name: /下一个/ }));
    expect(onAnswer).toHaveBeenCalledWith({ optionId: 'opt_runnable' });
  });

  it('submits custom text and clears the option selection', () => {
    const onAnswer = vi.fn();
    render(<ClarificationCard question={question} onAnswer={onAnswer} />);
    fireEvent.click(screen.getByRole('radio', { name: '先做可运行版本 + 设计文档' }));
    fireEvent.change(screen.getByLabelText('其他答案'), { target: { value: ' 先出原型  ' } });
    expect(screen.getByRole('radio', { name: '先做可运行版本 + 设计文档' })).toHaveAttribute(
      'aria-checked',
      'false',
    );
    fireEvent.click(screen.getByRole('button', { name: /下一个/ }));
    expect(onAnswer).toHaveBeenCalledWith({ customText: '先出原型' });
  });

  it('skips via 全部跳过', () => {
    const onAnswer = vi.fn();
    render(<ClarificationCard question={question} onAnswer={onAnswer} />);
    fireEvent.click(screen.getByRole('button', { name: /全部跳过/ }));
    expect(onAnswer).toHaveBeenCalledWith({ skip: true });
  });

  it('shows the countdown and auto-continues when it reaches zero', () => {
    const onAnswer = vi.fn();
    const autoContinueAt = new Date(Date.now() + 3000).toISOString();
    render(<ClarificationCard question={{ ...question, auto_continue_at: autoContinueAt }} onAnswer={onAnswer} />);
    expect(screen.getByText(/秒后自动继续/)).toBeInTheDocument();

    act(() => {
      vi.advanceTimersByTime(3500);
    });
    expect(onAnswer).toHaveBeenCalledWith({ skip: true, expired: true });
  });

  it('collapses into a summary once answered, skipped or expired', () => {
    const { rerender } = render(
      <ClarificationCard question={{ ...question, status: 'answered', selected_option_id: 'opt_runnable' }} />,
    );
    expect(screen.getByText('问题已确认：')).toBeInTheDocument();
    expect(screen.getByText('先做可运行版本 + 设计文档')).toBeInTheDocument();

    rerender(<ClarificationCard question={{ ...question, status: 'answered', custom_text: '自定义' }} />);
    expect(screen.getByText('其他：自定义')).toBeInTheDocument();

    rerender(<ClarificationCard question={{ ...question, status: 'expired' }} />);
    expect(screen.getByText('已自动继续（默认选项）')).toBeInTheDocument();

    rerender(<ClarificationCard question={{ ...question, status: 'skipped' }} />);
    expect(screen.getByText('已跳过')).toBeInTheDocument();
  });
});

describe('AssignmentCard', () => {
  it('renders status labels for pending, accepted and done', () => {
    const { rerender } = render(
      <AssignmentCard
        assignment={{ from: 'lead', to: 'research', title: '调研背景', detail: '梳理目标与约束', status: 'pending' }}
      />,
    );
    expect(screen.getByTestId('assignment-card')).toHaveAttribute('data-assignment-status', 'pending');
    expect(screen.getByText('待接手')).toBeInTheDocument();
    expect(screen.getByText('调研背景')).toBeInTheDocument();
    expect(screen.getByText('梳理目标与约束')).toBeInTheDocument();
    expect(screen.getByText(/指派：Mike → 调研/)).toBeInTheDocument();

    rerender(
      <AssignmentCard
        assignment={{ from: 'lead', to: 'coder', title: '实现模块', status: 'accepted' }}
      />,
    );
    expect(screen.getByText('已接手')).toBeInTheDocument();

    rerender(
      <AssignmentCard
        assignment={{ from: 'lead', to: 'reviewer', title: '评审', status: 'done' }}
      />,
    );
    expect(screen.getByText('已完成')).toBeInTheDocument();
  });

  it('shows the related task button and invokes onOpenTask', () => {
    const onOpenTask = vi.fn();
    render(
      <AssignmentCard
        assignment={{ from: 'lead', to: 'coder', title: '实现模块', task_ref: 'tsk_1', status: 'done' }}
        onOpenTask={onOpenTask}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: /查看关联任务/ }));
    expect(onOpenTask).toHaveBeenCalledWith('tsk_1');
  });

  it('hides the task button without task_ref or handler', () => {
    render(<AssignmentCard assignment={{ from: 'lead', to: 'coder', title: 't', status: 'done' }} />);
    expect(screen.queryByRole('button', { name: /查看关联任务/ })).not.toBeInTheDocument();
  });
});

describe('ToolCallList', () => {
  const tool = (i: number, overrides: Partial<ToolCall> = {}): ToolCall => ({
    id: `tool_${i}`,
    name: 'read_file',
    action: '读取文件',
    target: `file_${i}.md`,
    note: `说明 ${i}`,
    input: `{"path":"file_${i}.md"}`,
    output: `结果 ${i}`,
    status: 'done',
    started_at: ts,
    ...overrides,
  });

  it('returns nothing for an empty list', () => {
    const { container } = render(<ToolCallList tools={[]} />);
    expect(container).toBeEmptyDOMElement();
  });

  it('expands a tool card to show input and output', () => {
    render(<ToolCallList tools={[tool(1)]} />);
    expect(screen.getByText('说明 1')).toBeInTheDocument();
    expect(screen.queryByText('入参 · read_file')).not.toBeInTheDocument();

    const btn = screen.getByRole('button', { name: '查看 读取文件 file_1.md 详情' });
    fireEvent.click(btn);
    expect(btn).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByText('入参 · read_file')).toBeInTheDocument();
    expect(screen.getByText('{"path":"file_1.md"}')).toBeInTheDocument();
    expect(screen.getByText('结果')).toBeInTheDocument();
    expect(screen.getByText('结果 1')).toBeInTheDocument();
  });

  it('shows status text and output placeholder for running and failed tools', () => {
    render(
      <ToolCallList
        tools={[
          tool(1, { status: 'running', output: undefined }),
          tool(2, { status: 'error', output: 'boom' }),
        ]}
      />,
    );
    expect(screen.getByText('执行中')).toBeInTheDocument();
    expect(screen.getByText('失败')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '查看 读取文件 file_1.md 详情' }));
    expect(screen.getByText('等待返回…')).toBeInTheDocument();
  });

  it('collapses tools beyond visibleCount behind 显示 N 个更多', () => {
    const tools = [tool(1), tool(2), tool(3), tool(4), tool(5)];
    render(<ToolCallList tools={tools} />);
    expect(screen.getAllByRole('listitem')).toHaveLength(3);
    const more = screen.getByRole('button', { name: /显示 2 个更多/ });
    fireEvent.click(more);
    expect(screen.getAllByRole('listitem')).toHaveLength(5);
    expect(screen.getByRole('button', { name: /收起/ })).toBeInTheDocument();
  });

  it('calls onOpenTool from the detail button and the card header', () => {
    const onOpenTool = vi.fn();
    render(<ToolCallList tools={[tool(1)]} messageId="msg_1" onOpenTool={onOpenTool} />);
    fireEvent.click(screen.getByRole('button', { name: '查看 读取文件 file_1.md 详情' }));
    expect(onOpenTool).toHaveBeenCalledWith('msg_1', expect.objectContaining({ id: 'tool_1' }));
    fireEvent.click(screen.getByRole('button', { name: /在代码面板查看/ }));
    expect(onOpenTool).toHaveBeenCalledTimes(2);
  });
});
