import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentPromptsSection } from '@/components/settings/AgentPromptsSection';
import type { AgentPromptEntry } from '@/lib/remoteData';
import {
  resetConnectionOverrideCache,
  saveConnectionOverride,
} from '@/lib/config';
import { resetRemoteState } from '@/lib/remoteData';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

const DEFAULT_PROMPT = '你是主控调度 Agent。';

function defaultPrompts(): AgentPromptEntry[] {
  return [
    {
      id: 'lead',
      name: '主控调度',
      role: 'Lead Orchestrator',
      description: '理解需求、拆解任务并分派给子 Agent。',
      default_prompt: DEFAULT_PROMPT,
      prompt: '已保存的自定义提示词',
      customized: true,
      updated_at: '2026-12-27T00:00:00.000Z',
    },
    {
      id: 'research',
      name: '调研',
      role: 'Researcher',
      description: '收集背景信息与风险。',
      default_prompt: '你是调研 Agent。',
      prompt: '你是调研 Agent。',
      customized: false,
      updated_at: null,
    },
  ];
}

describe('AgentPromptsSection restore default confirmation', () => {
  beforeEach(() => {
    resetRemoteState();
    resetConnectionOverrideCache();
    window.localStorage.clear();
    vi.stubEnv('VITE_AGUI_ENDPOINT', '');
    vi.stubEnv('VITE_API_BASE_URL', '');
    saveConnectionOverride('http://127.0.0.1:8080');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    window.localStorage.clear();
    resetConnectionOverrideCache();
    resetRemoteState();
  });

  function mockFetchWithPrompts() {
    let prompts = defaultPrompts();
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      const method = (init?.method ?? 'GET').toUpperCase();
      if (url === 'http://127.0.0.1:8080/api/settings/agent-prompts' && method === 'GET') {
        return jsonResponse(prompts);
      }
      if (url === 'http://127.0.0.1:8080/api/settings/agent-prompts/lead' && method === 'DELETE') {
        const current = prompts.find((item) => item.id === 'lead')!;
        const reset: AgentPromptEntry = {
          ...current,
          prompt: current.default_prompt,
          customized: false,
          updated_at: null,
        };
        prompts = prompts.map((item) => (item.id === 'lead' ? reset : item));
        return jsonResponse(reset);
      }
      return jsonResponse({ error: { code: 'not_found', message: `unexpected ${method} ${url}` } }, 404);
    });
    return fetchMock;
  }

  it('does not send DELETE when the user cancels restoring over an unsaved draft', async () => {
    const fetchMock = mockFetchWithPrompts();
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(false);

    render(<AgentPromptsSection />);
    const textarea = (await screen.findByLabelText('主控调度 系统提示词')) as HTMLTextAreaElement;
    expect(textarea.value).toBe('已保存的自定义提示词');

    fireEvent.change(textarea, { target: { value: '尚未保存的草稿' } });
    expect(screen.getByText('有未保存的修改')).toBeInTheDocument();

    const resetButton = screen.getByRole('button', { name: '恢复默认 主控调度 提示词' });
    fireEvent.click(resetButton);

    expect(confirmSpy).toHaveBeenCalledTimes(1);
    expect(confirmSpy.mock.calls[0]?.[0]).toContain('未保存的修改');
    expect(confirmSpy.mock.calls[0]?.[0]).toContain('恢复默认');
    await waitFor(() => {
      expect(
        fetchMock.mock.calls.filter(
          ([url, init]) =>
            String(url).endsWith('/api/settings/agent-prompts/lead') &&
            (init as RequestInit | undefined)?.method === 'DELETE',
        ),
      ).toHaveLength(0);
    });
    expect(textarea.value).toBe('尚未保存的草稿');
    expect(screen.getByTestId('agent-prompt-status-lead')).toHaveTextContent('已自定义');
  });

  it('sends DELETE after confirmation and restores the default prompt', async () => {
    const fetchMock = mockFetchWithPrompts();
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(true);

    render(<AgentPromptsSection />);
    const textarea = (await screen.findByLabelText('主控调度 系统提示词')) as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: '尚未保存的草稿' } });

    fireEvent.click(screen.getByRole('button', { name: '恢复默认 主控调度 提示词' }));

    expect(confirmSpy).toHaveBeenCalledTimes(1);
    await waitFor(() => {
      expect(screen.getByTestId('agent-prompt-status-lead')).toHaveTextContent('默认');
    });
    expect(textarea.value).toBe(DEFAULT_PROMPT);
    expect(screen.queryByText('有未保存的修改')).not.toBeInTheDocument();
    expect(
      fetchMock.mock.calls.filter(
        ([url, init]) =>
          String(url).endsWith('/api/settings/agent-prompts/lead') &&
          (init as RequestInit | undefined)?.method === 'DELETE',
      ),
    ).toHaveLength(1);
  });

  it('restores a customized prompt without confirmation when there is no unsaved draft', async () => {
    mockFetchWithPrompts();
    const confirmSpy = vi.spyOn(window, 'confirm');

    render(<AgentPromptsSection />);
    const testarea = (await screen.findByLabelText('主控调度 系统提示词')) as HTMLTextAreaElement;
    expect(testarea.value).toBe('已保存的自定义提示词');

    fireEvent.click(screen.getByRole('button', { name: '恢复默认 主控调度 提示词' }));

    expect(confirmSpy).not.toHaveBeenCalled();
    await waitFor(() => {
      expect(screen.getByTestId('agent-prompt-status-lead')).toHaveTextContent('默认');
    });
    expect(testarea.value).toBe(DEFAULT_PROMPT);
  });
});
