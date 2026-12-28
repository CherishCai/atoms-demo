import { act, renderHook } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { Message, ProcessStep, ToolCall } from '@/lib/types';
import { useCodePanelTabs, type UseCodePanelTabsOptions } from '@/pages/session/useCodePanelTabs';

const ts = '2026-01-01T00:00:00.000Z';

const message: Message = {
  id: 'msg_1',
  session_id: 'ses_a',
  seq: 1,
  role: 'agent',
  content: '执行中',
  status: 'done',
  created_at: ts,
  tools: [
    {
      id: 'tool_1',
      name: 'read_file',
      action: '读取文件',
      target: 'a.ts',
      status: 'done',
      started_at: ts,
    },
  ],
};

const tool: ToolCall = message.tools![0];

const step: ProcessStep = {
  id: 'stp_run1_decompose',
  session_id: 'ses_a',
  seq: 1,
  key: 'decompose',
  title: '拆解',
  detail: '拆解需求',
  agent_id: 'lead',
  status: 'done',
  created_at: ts,
  updated_at: ts,
};

function makeProps(overrides: Partial<UseCodePanelTabsOptions> = {}): UseCodePanelTabsOptions {
  return {
    sessionId: 'ses_a',
    editorSource: null,
    messages: [message],
    steps: [step],
    files: [],
    openFile: vi.fn(),
    closeFileTab: vi.fn(),
    closeEditor: vi.fn(),
    setActiveFile: vi.fn(),
    ...overrides,
  };
}

describe('useCodePanelTabs session scoping', () => {
  it('clears detail tabs and active detail when the session changes', () => {
    let props = makeProps();
    const { result, rerender, unmount } = renderHook(() => useCodePanelTabs(props));

    act(() => {
      result.current.openToolDetail('msg_1', tool);
      result.current.openStepDetail(step);
    });
    expect(result.current.codeTabs.map((tab) => tab.id)).toEqual([
      'tool:tool_1',
      'step:stp_run1_decompose',
    ]);
    expect(result.current.activeCodeTabId).toBe('step:stp_run1_decompose');

    props = makeProps({
      sessionId: 'ses_b',
      messages: [{ ...message, session_id: 'ses_b' }],
      steps: [],
    });
    rerender();
    expect(result.current.codeTabs).toEqual([]);
    expect(result.current.codePanelOpen).toBe(false);
    expect(result.current.activeCodeTabId).toBeNull();

    // 新会话重新打开详情标签正常累积，不携带旧会话引用。
    act(() => {
      result.current.openToolDetail('msg_1', tool);
    });
    expect(result.current.codeTabs.map((tab) => tab.id)).toEqual(['tool:tool_1']);
    unmount();
  });

  it('derives step detail content from messages matching the step run', () => {
    const runMessage: Message = {
      ...message,
      id: 'msg_run',
      content: '本轮交互内容',
      tools: undefined,
      run_ref: 'run1',
    };
    const otherRunMessage: Message = {
      ...runMessage,
      id: 'msg_other_run',
      content: '其他运行内容',
      run_ref: 'run2',
    };
    const props = makeProps({ messages: [runMessage, otherRunMessage] });
    const { result, unmount } = renderHook(() => useCodePanelTabs(props));

    act(() => {
      result.current.openStepDetail(step);
    });
    expect(result.current.codeTabs).toHaveLength(1);
    expect(result.current.codeTabs[0].content).toContain('本轮交互内容');
    expect(result.current.codeTabs[0].content).not.toContain('其他运行内容');
    unmount();
  });
});
