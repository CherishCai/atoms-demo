import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ClarificationCard } from '@/components/chat/ClarificationCard';
import { AssignmentCard } from '@/components/chat/AssignmentCard';
import { ToolCallList } from '@/components/chat/ToolCallList';
import { MessageBubble } from '@/components/chat/MessageBubble';
import { ChatTimeline } from '@/components/chat/ChatTimeline';
import type { Clarification, Message, ToolCall } from '@/lib/types';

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

  it('auto-continues exactly once when mounted already past the deadline', () => {
    const onAnswer = vi.fn();
    const expiredAt = new Date(Date.now() - 2000).toISOString();
    const { rerender } = render(
      <ClarificationCard
        question={{ ...question, auto_continue_at: expiredAt }}
        onAnswer={onAnswer}
      />,
    );
    expect(onAnswer).toHaveBeenCalledTimes(1);
    expect(onAnswer).toHaveBeenCalledWith({ skip: true, expired: true });
    rerender(
      <ClarificationCard
        question={{ ...question, auto_continue_at: expiredAt }}
        onAnswer={onAnswer}
      />,
    );
    expect(onAnswer).toHaveBeenCalledTimes(1);
  });

  const multiQuestion: Clarification = {
    questions: [
      {
        id: 'q1', prompt: '初版优先交付什么？', header: '范围', multi_select: false,
        options: [
          { id: 'opt_1', label: '可运行版本', description: '含代码与文档' },
          { id: 'opt_2', label: '仅原型', description: '只做界面' },
        ],
      },
      {
        id: 'q2', prompt: '需要哪些能力？', header: '能力', multi_select: true,
        options: [
          { id: 'opt_1', label: '导出', description: '支持导出文件' },
          { id: 'opt_2', label: '预览', description: '在线预览' },
        ],
      },
    ],
    allow_custom: true, status: 'waiting',
  };

  it('renders multi questions with descriptions and multiSelect checkboxes', () => {
    render(<ClarificationCard question={multiQuestion} />);
    expect(screen.getByText('初版优先交付什么？')).toBeInTheDocument();
    expect(screen.getByText('含代码与文档')).toBeInTheDocument();
    expect(screen.getByRole('radio', { name: /可运行版本/ })).toBeInTheDocument();
    expect(screen.getAllByRole('checkbox')).toHaveLength(2);
    expect(screen.getByRole('button', { name: '提交' })).toBeDisabled();
  });

  it('submits multi answers with single, multiSelect and custom text', () => {
    const onAnswer = vi.fn();
    render(<ClarificationCard question={multiQuestion} onAnswer={onAnswer} />);
    fireEvent.click(screen.getByRole('radio', { name: /可运行版本/ }));
    fireEvent.click(screen.getByRole('checkbox', { name: /导出/ }));
    fireEvent.click(screen.getByRole('checkbox', { name: /预览/ }));
    fireEvent.click(screen.getByRole('button', { name: '提交' }));
    expect(onAnswer).toHaveBeenCalledWith({
      answers: [
        { question_id: 'q1', selected_option_ids: ['opt_1'], custom_text: null },
        { question_id: 'q2', selected_option_ids: ['opt_1', 'opt_2'], custom_text: null },
      ],
    });
  });

  it('submits multi answers with per-question custom text', () => {
    const onAnswer = vi.fn();
    render(<ClarificationCard question={multiQuestion} onAnswer={onAnswer} />);
    fireEvent.click(screen.getByRole('radio', { name: /仅原型/ }));
    fireEvent.change(screen.getByLabelText('其他答案-q1'), { target: { value: '  先出文档  ' } });
    fireEvent.click(screen.getByRole('checkbox', { name: /导出/ }));
    fireEvent.click(screen.getByRole('button', { name: '提交' }));
    expect(onAnswer).toHaveBeenCalledWith({
      answers: [
        { question_id: 'q1', selected_option_ids: [], custom_text: '先出文档' },
        { question_id: 'q2', selected_option_ids: ['opt_1'], custom_text: null },
      ],
    });
  });

  it('summarizes answered multi questions per item', () => {
    render(<ClarificationCard question={{
      ...multiQuestion, status: 'answered',
      answers: [
        { question_id: 'q1', selected_option_ids: ['opt_1'], custom_text: null },
        { question_id: 'q2', selected_option_ids: ['opt_2'], custom_text: null },
      ],
    }} />);
    expect(screen.getByText(/可运行版本/)).toBeInTheDocument();
    expect(screen.getByText(/预览/)).toBeInTheDocument();
  });

  it('summarizes custom, expired and skipped multi questions', () => {
    const { rerender } = render(<ClarificationCard question={{
      ...multiQuestion, status: 'answered',
      answers: [
        { question_id: 'q1', selected_option_ids: [], custom_text: '自定义方案' },
        { question_id: 'q2', selected_option_ids: ['opt_1'], custom_text: null },
      ],
    }} />);
    expect(screen.getByText(/其他：自定义方案/)).toBeInTheDocument();

    rerender(<ClarificationCard question={{ ...multiQuestion, status: 'expired' }} />);
    expect(screen.getAllByText(/已自动继续（默认选项）/)).toHaveLength(2);

    rerender(<ClarificationCard question={{ ...multiQuestion, status: 'skipped' }} />);
    expect(screen.getAllByText(/已跳过/)).toHaveLength(2);
  });

  it('skips multi questions via 全部跳过', () => {
    const onAnswer = vi.fn();
    render(<ClarificationCard question={multiQuestion} onAnswer={onAnswer} />);
    fireEvent.click(screen.getByRole('button', { name: /全部跳过/ }));
    expect(onAnswer).toHaveBeenCalledWith({ skip: true });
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
  it('renders status labels for pending, accepted, done and cancelled', () => {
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

    rerender(
      <AssignmentCard
        assignment={{ from: 'lead', to: 'coder', title: '实现模块', status: 'cancelled' }}
      />,
    );
    expect(screen.getByTestId('assignment-card')).toHaveAttribute('data-assignment-status', 'cancelled');
    expect(screen.getByText('已取消')).toBeInTheDocument();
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

  it('expands from the card header without opening the code panel, and opens it from the detail button', () => {
    const onOpenTool = vi.fn();
    render(<ToolCallList tools={[tool(1)]} messageId="msg_1" onOpenTool={onOpenTool} />);
    const header = screen.getByRole('button', { name: '查看 读取文件 file_1.md 详情' });
    fireEvent.click(header);
    expect(header).toHaveAttribute('aria-expanded', 'true');
    expect(onOpenTool).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: /在代码面板查看/ }));
    expect(onOpenTool).toHaveBeenCalledTimes(1);
    expect(onOpenTool).toHaveBeenCalledWith('msg_1', expect.objectContaining({ id: 'tool_1' }));
  });
});


describe('MessageBubble ordered output', () => {
  const tool = (overrides: Partial<ToolCall> = {}): ToolCall => ({
    id: 'tool_ordered',
    name: 'read_file',
    action: '读取文件',
    target: 'a.md',
    note: '读取前说明',
    input: '{"path":"a.md"}',
    output: 'ok',
    status: 'done',
    started_at: ts,
    ...overrides,
  });

  const message: Message = {
    id: 'msg_ordered',
    session_id: 'ses_demo',
    seq: 1,
    role: 'agent',
    agent_id: 'lead',
    content: '第一段后续',
    status: 'done',
    kind: 'normal',
    created_at: ts,
    segments: [
      { id: 'seg_1', type: 'thinking', content: '先分析需求，再读取文件，确认现有约束与交付范围，最后整理成结构化的结论与后续步骤。' },
      { id: 'seg_2', type: 'message', content: '第一段' },
      { id: 'seg_3', type: 'tool', tool: tool() },
      { id: 'seg_4', type: 'message', content: '后续' },
    ],
  };

  it('renders thinking, message and tool cards in segment order with collapsible thinking', () => {
    render(<MessageBubble message={message} />);
    const thinking = screen.getByTestId('thinking-block');
    const first = screen.getByText('第一段');
    const toolCard = screen.getByTestId('tool-call-list');
    const second = screen.getByText('后续');

    expect(thinking.compareDocumentPosition(first) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(first.compareDocumentPosition(toolCard) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(toolCard.compareDocumentPosition(second) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    const toggle = screen.getByRole('button', { name: /思考过程/ });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByTestId('thinking-content')).not.toBeInTheDocument();
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByTestId('thinking-content')).toHaveTextContent(
      '先分析需求，再读取文件，确认现有约束与交付范围，最后整理成结构化的结论与后续步骤。',
    );
  });

  it('collapses process segments beyond the first 3 tools and keeps the final reply visible', () => {
    const manyTools: Message = {
      ...message,
      content: '最终回复',
      segments: [
        { id: 't0', type: 'thinking', content: '先思考' },
        { id: 's1', type: 'tool', tool: tool({ id: 'tool_1', target: 'a.md' }) },
        { id: 's2', type: 'tool', tool: tool({ id: 'tool_2', target: 'b.md' }) },
        { id: 's3', type: 'tool', tool: tool({ id: 'tool_3', target: 'c.md' }) },
        { id: 's4', type: 'tool', tool: tool({ id: 'tool_4', target: 'd.md' }) },
        { id: 's5', type: 'tool', tool: tool({ id: 'tool_5', target: 'e.md' }) },
        { id: 's6', type: 'message', content: '最终回复' },
      ],
    };
    render(<MessageBubble message={manyTools} />);
    expect(screen.getByText('最终回复')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '查看 读取文件 a.md 详情' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '查看 读取文件 c.md 详情' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '查看 读取文件 d.md 详情' })).not.toBeInTheDocument();

    const toggle = screen.getByTestId('process-toggle');
    expect(toggle).toHaveTextContent('显示 2 个更多');
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    const toolD = screen.getByRole('button', { name: '查看 读取文件 d.md 详情' });
    const toolE = screen.getByRole('button', { name: '查看 读取文件 e.md 详情' });
    expect(toolD).toBeInTheDocument();
    expect(toolE).toBeInTheDocument();
    expect(toggle).toHaveTextContent('收起');
    expect(toolE.compareDocumentPosition(toggle) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(toggle.compareDocumentPosition(screen.getByText('最终回复')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    fireEvent.click(toggle);
    expect(screen.queryByRole('button', { name: '查看 读取文件 e.md 详情' })).not.toBeInTheDocument();
  });

  it('pins the active trailing thinking process and shows it even when collapsed', () => {
    const activeThinking: Message = {
      ...message,
      content: '',
      status: 'streaming',
      segments: [
        { id: 'p1', type: 'tool', tool: tool({ id: 'tool_1', target: 'a.md' }) },
        { id: 'p2', type: 'tool', tool: tool({ id: 'tool_2', target: 'b.md' }) },
        { id: 'p3', type: 'tool', tool: tool({ id: 'tool_3', target: 'c.md' }) },
        { id: 'p4', type: 'tool', tool: tool({ id: 'tool_4', target: 'd.md' }) },
        { id: 'p5', type: 'tool', tool: tool({ id: 'tool_5', target: 'e.md' }) },
        { id: 'p6', type: 'thinking', content: '正在分析下一步操作' },
      ],
    };
    render(<MessageBubble message={activeThinking} />);
    expect(screen.getByText('思考中')).toBeInTheDocument();
    const thinking = screen.getByTestId('thinking-block');
    expect(thinking).toHaveAttribute('data-active', 'true');
    expect(screen.getByText('正在分析下一步操作')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '查看 读取文件 e.md 详情' })).not.toBeInTheDocument();

    const toggle = screen.getByTestId('process-toggle');
    expect(toggle).toHaveTextContent('显示 2 个更多');
    expect(thinking.compareDocumentPosition(toggle) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    fireEvent.click(toggle);
    expect(screen.getByRole('button', { name: '查看 读取文件 e.md 详情' })).toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: '查看 读取文件 e.md 详情' }).compareDocumentPosition(thinking) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  it('falls back to tools-then-message order for legacy messages without segments', () => {
    const legacy: Message = {
      ...message,
      segments: undefined,
      tools: [tool()],
      content: '最终回复',
    };
    render(<MessageBubble message={legacy} />);
    const toolCard = screen.getByTestId('tool-call-list');
    const reply = screen.getByText('最终回复');
    expect(toolCard.compareDocumentPosition(reply) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('renders fenced code blocks with language label and highlighted tokens', () => {
    const codeMessage: Message = {
      ...message,
      segments: [
        {
          id: 'seg_code',
          type: 'message',
          content: '示例代码：\n\n```ts\nconst answer: number = 42;\n```',
        },
      ],
    };
    render(<MessageBubble message={codeMessage} />);
    const block = screen.getByTestId('code-block');
    expect(block).toHaveAttribute('data-language', 'typescript');
    expect(block).toHaveTextContent('TypeScript');
    expect(block).toHaveTextContent('const answer: number = 42;');
    expect(block.querySelector('pre code')).toBeTruthy();
    expect(screen.getByRole('button', { name: '复制代码' })).toBeInTheDocument();
  });

  it('parses markdown and highlights code while streaming, then keeps it when finished', () => {
    const baseMessage: Message = {
      ...message,
      content: '示例代码：\n\n```ts\nconst answer: number = 42;',
      status: 'streaming',
      segments: [
        {
          id: 'seg_code_stream',
          type: 'message',
          content: '示例代码：\n\n```ts\nconst answer: number = 42;',
        },
      ],
    };
    const { rerender } = render(<MessageBubble message={baseMessage} />);
    expect(screen.getByText('输出中')).toBeInTheDocument();
    const streamingBlock = screen.getByTestId('code-block');
    expect(streamingBlock).toHaveAttribute('data-language', 'typescript');
    expect(streamingBlock).toHaveTextContent('const answer: number = 42;');
    expect(streamingBlock.querySelector('span[style]')).not.toBeNull();

    rerender(<MessageBubble message={{ ...baseMessage, status: 'done' }} />);
    const block = screen.getByTestId('code-block');
    expect(block).toHaveAttribute('data-language', 'typescript');
    expect(block).toHaveTextContent('const answer: number = 42;');
  });
});

describe('ChatTimeline question split', () => {
  const base = { session_id: 'ses_demo', seq: 1, role: 'agent' as const, agent_id: 'lead' as const, created_at: ts };

  it('hides empty finished agent placeholders but keeps the question card and split reply', () => {
    const messages: Message[] = [
      { ...base, id: 'm_empty', seq: 1, content: '', status: 'done', kind: 'normal' },
      {
        ...base,
        id: 'm_question',
        seq: 2,
        content: '',
        status: 'done',
        kind: 'question',
        question: { ...question, status: 'answered', selected_option_id: 'opt_runnable' },
      },
      { ...base, id: 'm_reply', seq: 3, content: '已按你的选择继续实现。', status: 'done', kind: 'normal' },
    ];
    render(<ChatTimeline messages={messages} />);
    expect(screen.getAllByText('主控调度')).toHaveLength(2);
    expect(screen.getByText('已按你的选择继续实现。')).toBeInTheDocument();
    expect(screen.getByText(/问题已确认/)).toBeInTheDocument();
  });
});

describe('ChatTimeline sticky scroll', () => {
  const base = { session_id: 'ses_demo', role: 'agent' as const, agent_id: 'lead' as const, created_at: ts };

  it('tracks user scroll after the first message mounts and stops forcing bottom when scrolled up', () => {
    const first: Message = { ...base, id: 'm_1', seq: 1, content: '第一条回复', status: 'done', kind: 'normal' };
    const second: Message = { ...base, id: 'm_2', seq: 2, content: '第二条回复', status: 'done', kind: 'normal' };
    const third: Message = { ...base, id: 'm_3', seq: 3, content: '第三条回复', status: 'done', kind: 'normal' };

    const { rerender } = render(<ChatTimeline messages={[]} />);
    expect(screen.getByText('还没有对话')).toBeInTheDocument();

    rerender(<ChatTimeline messages={[first]} />);
    const scroller = screen.getByLabelText('会话消息时间线');
    Object.defineProperty(scroller, 'scrollHeight', { configurable: true, value: 1000 });
    Object.defineProperty(scroller, 'clientHeight', { configurable: true, value: 200 });

    // 用户向上滚动远离底部：之后的新消息不应再强制滚到底部。
    scroller.scrollTop = 100;
    fireEvent.scroll(scroller);
    rerender(<ChatTimeline messages={[first, second]} />);
    expect(scroller.scrollTop).toBe(100);

    // 用户滚回底部附近：重新恢复 sticky 滚动。
    scroller.scrollTop = 850;
    fireEvent.scroll(scroller);
    rerender(<ChatTimeline messages={[first, second, third]} />);
    expect(scroller.scrollTop).toBe(1000);
  });
});

describe('ChatTimeline long-list windowing', () => {
  const base = { session_id: 'ses_demo', role: 'agent' as const, agent_id: 'lead' as const, created_at: ts };
  const makeMessages = (count: number): Message[] =>
    Array.from({ length: count }, (_, i) => ({
      ...base,
      id: `m_${i + 1}`,
      seq: i + 1,
      content: `消息 ${i + 1}`,
      status: 'done' as const,
      kind: 'normal' as const,
    }));

  it('renders only a window of a 200-message list and follows scroll to bottom and top', async () => {
    const messages = makeMessages(200);
    render(<ChatTimeline messages={messages} />);
    const scroller = screen.getByLabelText('会话消息时间线');
    expect(scroller).toHaveAttribute('data-virtualized', 'true');

    const renderedIds = () =>
      Array.from(scroller.querySelectorAll<HTMLElement>('[data-message-id]')).map((el) =>
        el.getAttribute('data-message-id'),
      );

    expect(renderedIds().length).toBeGreaterThan(0);
    expect(renderedIds().length).toBeLessThan(30);
    expect(screen.getByText('消息 1')).toBeInTheDocument();
    expect(screen.queryByText('消息 200')).not.toBeInTheDocument();
    expect(scroller.querySelector('[data-testid="timeline-spacer-bottom"]')).not.toBeNull();

    Object.defineProperty(scroller, 'clientHeight', { configurable: true, value: 600 });
    Object.defineProperty(scroller, 'scrollHeight', { configurable: true, value: 31980 });

    // 滚动到底部：末尾消息进入窗口，顶部消息被裁掉。
    scroller.scrollTop = 31980 - 600;
    fireEvent.scroll(scroller);
    await act(async () => {
      await new Promise((resolve) => window.setTimeout(resolve, 32));
    });
    expect(screen.getByText('消息 200')).toBeInTheDocument();
    expect(screen.queryByText('消息 1')).not.toBeInTheDocument();
    expect(renderedIds().length).toBeLessThan(30);

    // 滚动回顶部：首条消息重新渲染。
    scroller.scrollTop = 0;
    fireEvent.scroll(scroller);
    await act(async () => {
      await new Promise((resolve) => window.setTimeout(resolve, 32));
    });
    expect(screen.getByText('消息 1')).toBeInTheDocument();
    expect(screen.queryByText('消息 200')).not.toBeInTheDocument();
  });

  it('keeps sticky auto-scroll to the newest message on append and updates in place', async () => {
    const messages = makeMessages(200);
    const { rerender } = render(<ChatTimeline messages={messages} />);
    const scroller = screen.getByLabelText('会话消息时间线');
    Object.defineProperty(scroller, 'clientHeight', { configurable: true, value: 600 });
    Object.defineProperty(scroller, 'scrollHeight', { configurable: true, value: 31980, writable: true });

    rerender(<ChatTimeline messages={[...messages, { ...makeMessages(201)[200]! }]} />);
    expect(scroller.scrollTop).toBe(31980);
    await act(async () => {
      await new Promise((resolve) => window.setTimeout(resolve, 0));
    });
    expect(screen.getByText('消息 201')).toBeInTheDocument();
    expect(screen.queryByText('消息 1')).not.toBeInTheDocument();

    // 更新末条消息内容：窗口内就地刷新，不新增渲染项。
    const updated = messages.map((m, i) => (i === 199 ? { ...m, content: '消息 200 已更新' } : m));
    rerender(<ChatTimeline messages={updated} />);
    expect(screen.getByText('消息 200 已更新')).toBeInTheDocument();
  });

  it('keeps small conversations fully rendered with empty state unchanged', () => {
    const { rerender } = render(<ChatTimeline messages={[]} />);
    expect(screen.getByText('还没有对话')).toBeInTheDocument();

    const small = makeMessages(3);
    rerender(<ChatTimeline messages={small} />);
    const scroller = screen.getByLabelText('会话消息时间线');
    expect(scroller).toHaveAttribute('data-virtualized', 'false');
    expect(scroller.querySelectorAll('[data-message-id]')).toHaveLength(3);
    expect(screen.getByText('消息 1')).toBeInTheDocument();
    expect(screen.getByText('消息 3')).toBeInTheDocument();
  });
});
