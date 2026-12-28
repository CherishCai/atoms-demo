import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import SettingsPage from '@/pages/SettingsPage';
import { WorkspaceProvider } from '@/lib/workspace';
import { ComingSoonProvider } from '@/components/common/ComingSoon';
import { CONNECTION_OVERRIDE_KEY, resetConnectionOverrideCache, saveConnectionOverride } from '@/lib/config';
import { resetRemoteState, type AgentPromptEntry } from '@/lib/remoteData';
import { AUTH_TOKEN_KEY, resetAuthTokenCache } from '@/lib/authToken';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

const DEFAULT_PROMPTS: AgentPromptEntry[] = [
  {
    id: 'lead',
    name: '主控调度',
    role: 'Lead Orchestrator',
    description: '理解需求、拆解任务并分派给子 Agent。',
    default_prompt: '你是主控调度 Agent。',
    prompt: '你是主控调度 Agent。',
    customized: false,
    updated_at: null,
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
  {
    id: 'writer',
    name: '写作',
    role: 'Writer',
    description: '撰写文档与方案。',
    default_prompt: '你是写作 Agent。',
    prompt: '你是写作 Agent。',
    customized: false,
    updated_at: null,
  },
  {
    id: 'coder',
    name: '编码',
    role: 'Engineer',
    description: '产出工程代码与脚本。',
    default_prompt: '你是编码 Agent。',
    prompt: '你是编码 Agent。',
    customized: false,
    updated_at: null,
  },
  {
    id: 'reviewer',
    name: '评审',
    role: 'Reviewer',
    description: '检查产出质量与风险。',
    default_prompt: '你是评审 Agent。',
    prompt: '你是评审 Agent。',
    customized: false,
    updated_at: null,
  },
];

function clonePrompts(): AgentPromptEntry[] {
  return DEFAULT_PROMPTS.map((item) => ({ ...item }));
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

/** 远端工作区水合所需的公共接口响应；其它请求返回 null 交给用例处理。 */
function workspaceResponse(url: string): Response | null {
  if (url.endsWith('/api/health')) {
    return jsonResponse({ status: 'ok', service: 'multiagent-backend' });
  }
  if (url.endsWith('/api/projects') || url.endsWith('/api/sessions')) {
    return jsonResponse([]);
  }
  return null;
}

function renderSettings() {
  render(
    <MemoryRouter initialEntries={['/settings']}>
      <WorkspaceProvider>
        <ComingSoonProvider>
          <Routes>
            <Route path="/settings" element={<SettingsPage />} />
          </Routes>
        </ComingSoonProvider>
      </WorkspaceProvider>
    </MemoryRouter>,
  );
  return within(screen.getByRole('main'));
}

describe('SettingsPage connection settings', () => {
  beforeEach(() => {
    resetRemoteState();
    resetConnectionOverrideCache();
    resetAuthTokenCache();
    window.localStorage.clear();
    vi.stubEnv('VITE_AGUI_ENDPOINT', '');
    vi.stubEnv('VITE_API_BASE_URL', '');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    window.localStorage.clear();
    resetConnectionOverrideCache();
    resetAuthTokenCache();
    resetRemoteState();
  });

  it('shows the default local mock state and the backend address field', () => {
    const main = renderSettings();

    expect(main.getByRole('heading', { name: '连接设置' })).toBeInTheDocument();
    expect(main.getByTestId('connection-mode')).toHaveTextContent('本地演示（mock）');
    expect(main.getByTestId('remote-sync-state')).toHaveTextContent('未开启');
    expect(main.getByTestId('current-endpoint')).toHaveTextContent('未配置（使用本地 mock 事件流）');

    const input = main.getByLabelText('后端地址') as HTMLInputElement;
    expect(input.value).toBe('');
    expect(input).toHaveAttribute('placeholder', 'http://127.0.0.1:8080');
    expect(main.getByRole('button', { name: '测试连接' })).toBeInTheDocument();
    expect(main.getByRole('button', { name: '保存并应用' })).toBeInTheDocument();
    expect(main.getByRole('button', { name: '恢复默认' })).toBeInTheDocument();
  });

  it('saves the backend address, switches to remote mode and clears it again', () => {
    const main = renderSettings();
    const input = main.getByLabelText('后端地址');

    fireEvent.change(input, { target: { value: 'http://127.0.0.1:8080/' } });
    expect(main.getByText('有未保存的修改')).toBeInTheDocument();

    fireEvent.click(main.getByRole('button', { name: '保存并应用' }));
    expect(window.localStorage.getItem(CONNECTION_OVERRIDE_KEY)).toBe('http://127.0.0.1:8080');
    expect(main.getByTestId('connection-mode')).toHaveTextContent('远端后端');
    expect(main.getByTestId('remote-sync-state')).toHaveTextContent('已开启');
    expect(main.getByTestId('current-endpoint')).toHaveTextContent(
      'http://127.0.0.1:8080/api/ag-ui',
    );
    expect(main.getByText('本地连接设置（已覆盖环境变量）')).toBeInTheDocument();
    expect((input as HTMLInputElement).value).toBe('http://127.0.0.1:8080');
    expect(main.queryByText('有未保存的修改')).not.toBeInTheDocument();

    fireEvent.click(main.getByRole('button', { name: '恢复默认' }));
    expect(window.localStorage.getItem(CONNECTION_OVERRIDE_KEY)).toBeNull();
    expect(main.getByTestId('connection-mode')).toHaveTextContent('本地演示（mock）');
    expect(main.getByTestId('remote-sync-state')).toHaveTextContent('未开启');
    expect((input as HTMLInputElement).value).toBe('');
  });

  it('rejects an invalid backend address without saving', () => {
    const main = renderSettings();
    const input = main.getByLabelText('后端地址');

    fireEvent.change(input, { target: { value: '127.0.0.1:8080' } });
    fireEvent.click(main.getByRole('button', { name: '保存并应用' }));

    expect(main.getByRole('alert')).toHaveTextContent('请输入以 http:// 或 https:// 开头的后端地址');
    expect(window.localStorage.getItem(CONNECTION_OVERRIDE_KEY)).toBeNull();
    expect(input).toHaveAttribute('aria-invalid', 'true');
  });

  it('tests the connection and shows llm_mode and sandbox_runtime on success', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      jsonResponse({
        status: 'ok',
        service: 'multiagent-backend',
        llm_mode: 'mock',
        llm_model: null,
        sandbox_runtime: 'none',
        sandbox_image: 'rust:latest',
        sandbox_enabled: true,
      }),
    );

    const main = renderSettings();
    fireEvent.change(main.getByLabelText('后端地址'), {
      target: { value: 'http://127.0.0.1:8080' },
    });
    fireEvent.click(main.getByRole('button', { name: '测试连接' }));

    const result = await main.findByTestId('connection-result');
    expect(result).toHaveAttribute('data-status', 'ok');
    expect(result).toHaveTextContent('连接成功');
    expect(result).toHaveTextContent('mock');
    expect(result).toHaveTextContent('none');
    expect(result).toHaveTextContent('rust:latest');
    expect(fetchMock).toHaveBeenCalledWith(
      'http://127.0.0.1:8080/api/health',
      expect.objectContaining({ headers: { Accept: 'application/json' } }),
    );

    // Testing alone does not persist the address.
    expect(window.localStorage.getItem(CONNECTION_OVERRIDE_KEY)).toBeNull();
  });

  it('ignores stale connection test results after the address changes', async () => {
    const slowHealth = deferred<Response>();
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url.endsWith('/api/projects')) return jsonResponse([]);
      if (url.startsWith('http://127.0.0.1:8080/api/health')) return slowHealth.promise;
      if (url.startsWith('http://127.0.0.1:8081/api/health')) {
        return jsonResponse({ status: 'ok', sandbox_image: 'image-b' });
      }
      return jsonResponse({}, 404);
    });

    const main = renderSettings();
    const address = main.getByLabelText('后端地址');
    fireEvent.change(address, { target: { value: 'http://127.0.0.1:8080' } });
    fireEvent.click(main.getByRole('button', { name: '测试连接' }));

    fireEvent.change(address, { target: { value: 'http://127.0.0.1:8081' } });
    fireEvent.click(main.getByRole('button', { name: '测试连接' }));

    const result = await main.findByTestId('connection-result');
    expect(result).toHaveAttribute('data-status', 'ok');
    expect(result).toHaveTextContent('http://127.0.0.1:8081');

    await act(async () => {
      slowHealth.resolve(jsonResponse({ status: 'ok', sandbox_image: 'image-a' }));
      await Promise.resolve();
    });
    expect(main.getByTestId('connection-result')).toHaveTextContent('http://127.0.0.1:8081');
    expect(main.queryByText(/image-a/)).toBeNull();
  });

  it('shows the failure reason and startup hint when the backend is unreachable', async () => {
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Failed to fetch'));

    const main = renderSettings();
    fireEvent.change(main.getByLabelText('后端地址'), {
      target: { value: 'http://127.0.0.1:8080' },
    });
    fireEvent.click(main.getByRole('button', { name: '测试连接' }));

    const result = await main.findByTestId('connection-result');
    expect(result).toHaveAttribute('data-status', 'error');
    expect(result).toHaveTextContent('连接失败');
    expect(result).toHaveTextContent('Failed to fetch');
    expect(result).toHaveTextContent('cargo run');
    expect(result).toHaveTextContent('http://127.0.0.1:8080');
  });

  it('saves and clears a masked API token with a status hint', () => {
    const main = renderSettings();

    const tokenInput = main.getByLabelText('API Token') as HTMLInputElement;
    expect(tokenInput).toHaveAttribute('type', 'password');
    expect(tokenInput.value).toBe('');
    expect(main.getByTestId('token-status')).toHaveTextContent('未配置访问令牌');

    fireEvent.change(tokenInput, { target: { value: '  my-token  ' } });
    expect(main.getByText('有未保存的修改')).toBeInTheDocument();

    fireEvent.click(main.getByRole('button', { name: '保存令牌' }));
    expect(window.localStorage.getItem(AUTH_TOKEN_KEY)).toBe('my-token');
    expect(tokenInput.value).toBe('my-token');
    expect(main.getByTestId('token-status')).toHaveTextContent('已配置访问令牌');
    expect(main.queryByText('有未保存的修改')).not.toBeInTheDocument();

    fireEvent.click(main.getByRole('button', { name: '清除令牌' }));
    expect(window.localStorage.getItem(AUTH_TOKEN_KEY)).toBeNull();
    expect(tokenInput.value).toBe('');
    expect(main.getByTestId('token-status')).toHaveTextContent('未配置访问令牌');
  });

  it('sends the saved API token when testing the connection', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      jsonResponse({ status: 'ok', service: 'multiagent-backend' }),
    );

    const main = renderSettings();
    fireEvent.change(main.getByLabelText('API Token'), { target: { value: 'test-token' } });
    fireEvent.click(main.getByRole('button', { name: '保存令牌' }));
    fireEvent.change(main.getByLabelText('后端地址'), {
      target: { value: 'http://127.0.0.1:8080' },
    });
    fireEvent.click(main.getByRole('button', { name: '测试连接' }));

    const result = await main.findByTestId('connection-result');
    expect(result).toHaveAttribute('data-status', 'ok');
    expect(fetchMock).toHaveBeenCalledWith(
      'http://127.0.0.1:8080/api/health',
      expect.objectContaining({
        headers: expect.objectContaining({ Authorization: 'Bearer test-token' }),
      }),
    );
  });

  it('loads an existing override into the form and current state', async () => {
    saveConnectionOverride('http://192.168.1.20:8080');
    const main = renderSettings();

    expect((main.getByLabelText('后端地址') as HTMLInputElement).value).toBe(
      'http://192.168.1.20:8080',
    );
    expect(main.getByTestId('connection-mode')).toHaveTextContent('远端后端');
    expect(main.getByTestId('current-endpoint')).toHaveTextContent(
      'http://192.168.1.20:8080/api/ag-ui',
    );

    fireEvent.click(main.getByRole('button', { name: '恢复默认' }));
    await waitFor(() => {
      expect(main.getByTestId('connection-mode')).toHaveTextContent('本地演示（mock）');
    });
  });

  it('shows the agent prompt section with a local mock hint and does not fetch prompts', () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch');
    const main = renderSettings();

    expect(main.getByRole('heading', { name: 'Agent 系统提示词' })).toBeInTheDocument();
    expect(main.getByTestId('agent-prompts-local-hint')).toHaveTextContent('本地演示模式');
    expect(main.queryByLabelText('主控调度 系统提示词')).not.toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('reloads agent prompts after saving the backend connection or changing the API token', async () => {
    let promptGets = 0;
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      const common = workspaceResponse(url);
      if (common) return common;
      if (url.endsWith('/api/settings/agent-prompts')) {
        promptGets += 1;
        return jsonResponse(clonePrompts());
      }
      return jsonResponse({ error: { code: 'not_found', message: `unexpected ${url}` } }, 404);
    });

    const main = renderSettings();
    expect(main.getByTestId('agent-prompts-local-hint')).toBeInTheDocument();
    expect(promptGets).toBe(0);

    fireEvent.change(main.getByLabelText('后端地址'), {
      target: { value: 'http://127.0.0.1:8080' },
    });
    fireEvent.click(main.getByRole('button', { name: '保存并应用' }));
    const textarea = (await main.findByLabelText('主控调度 系统提示词')) as HTMLTextAreaElement;
    await waitFor(() => expect(promptGets).toBe(1));
    expect(textarea.value).toBe('你是主控调度 Agent。');

    fireEvent.change(main.getByLabelText('API Token'), { target: { value: 'token-2' } });
    fireEvent.click(main.getByRole('button', { name: '保存令牌' }));
    await waitFor(() => expect(promptGets).toBeGreaterThanOrEqual(2));
    expect(fetchMock).toHaveBeenCalled();
  });

  it('loads, saves and resets agent prompts in remote mode', async () => {
    let prompts = clonePrompts();
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      const method = (init?.method ?? 'GET').toUpperCase();
      const common = workspaceResponse(url);
      if (common) return common;
      if (url.endsWith('/api/settings/agent-prompts') && method === 'GET') {
        return jsonResponse(prompts);
      }
      if (url.endsWith('/api/settings/agent-prompts/lead') && method === 'PUT') {
        const body = JSON.parse(String(init?.body)) as { prompt: string };
        const current = prompts.find((item) => item.id === 'lead')!;
        const updated: AgentPromptEntry = {
          ...current,
          prompt: body.prompt.trim(),
          customized: true,
          updated_at: '2026-12-27T00:00:00.000Z',
        };
        prompts = prompts.map((item) => (item.id === 'lead' ? updated : item));
        return jsonResponse(updated);
      }
      if (url.endsWith('/api/settings/agent-prompts/lead') && method === 'DELETE') {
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

    saveConnectionOverride('http://127.0.0.1:8080');
    const main = renderSettings();

    const textarea = (await main.findByLabelText('主控调度 系统提示词')) as HTMLTextAreaElement;
    expect(textarea.value).toBe('你是主控调度 Agent。');
    expect(main.getByTestId('agent-prompt-status-lead')).toHaveTextContent('默认');
    expect(main.getByLabelText('调研 系统提示词')).toBeInTheDocument();
    expect(main.getByLabelText('写作 系统提示词')).toBeInTheDocument();
    expect(main.getByLabelText('编码 系统提示词')).toBeInTheDocument();
    expect(main.getByLabelText('评审 系统提示词')).toBeInTheDocument();

    // 按 Unicode 码点截断到 8000，emoji 不被 UTF-16 码元提前截断。
    fireEvent.change(textarea, { target: { value: '😀'.repeat(8001) } });
    expect(Array.from(textarea.value)).toHaveLength(8000);
    expect(textarea.value).toBe('😀'.repeat(8000));

    fireEvent.change(textarea, { target: { value: '新的主控提示词' } });
    expect(main.getByText('有未保存的修改')).toBeInTheDocument();
    const saveButton = main.getByRole('button', { name: '保存 主控调度 系统提示词' });
    expect(saveButton).not.toBeDisabled();
    fireEvent.click(saveButton);

    await waitFor(() => {
      expect(main.getByTestId('agent-prompt-status-lead')).toHaveTextContent('已自定义');
    });
    expect(textarea.value).toBe('新的主控提示词');
    expect(
      fetchMock.mock.calls.some(
        ([url, init]) =>
          String(url).endsWith('/api/settings/agent-prompts/lead') &&
          (init as RequestInit | undefined)?.method === 'PUT' &&
          (init as RequestInit | undefined)?.body === JSON.stringify({ prompt: '新的主控提示词' }),
      ),
    ).toBe(true);

    const resetButton = main.getByRole('button', { name: '恢复默认 主控调度 提示词' });
    expect(resetButton).not.toBeDisabled();
    fireEvent.click(resetButton);

    await waitFor(() => {
      expect(main.getByTestId('agent-prompt-status-lead')).toHaveTextContent('默认');
    });
    expect(textarea.value).toBe('你是主控调度 Agent。');
    expect(
      fetchMock.mock.calls.some(
        ([url, init]) =>
          String(url).endsWith('/api/settings/agent-prompts/lead') &&
          (init as RequestInit | undefined)?.method === 'DELETE',
      ),
    ).toBe(true);
  });

  it('discards stale agent prompt loads after the API token changes', async () => {
    const firstLoad = deferred<Response>();
    const secondLoad = deferred<Response>();
    let promptGets = 0;
    const withLeadPrompt = (prompt: string) =>
      clonePrompts().map((item) => (item.id === 'lead' ? { ...item, prompt } : item));
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      const common = workspaceResponse(url);
      if (common) return common;
      if (url.endsWith('/api/settings/agent-prompts')) {
        promptGets += 1;
        return promptGets === 1 ? firstLoad.promise : secondLoad.promise;
      }
      return jsonResponse({}, 404);
    });

    saveConnectionOverride('http://127.0.0.1:8080');
    const main = renderSettings();
    await waitFor(() => expect(promptGets).toBe(1));

    fireEvent.change(main.getByLabelText('API Token'), { target: { value: 'token-2' } });
    fireEvent.click(main.getByRole('button', { name: '保存令牌' }));
    await waitFor(() => expect(promptGets).toBeGreaterThanOrEqual(2));

    secondLoad.resolve(jsonResponse(withLeadPrompt('新连接提示词')));
    const textarea = (await main.findByLabelText('主控调度 系统提示词')) as HTMLTextAreaElement;
    expect(textarea.value).toBe('新连接提示词');

    firstLoad.resolve(jsonResponse(withLeadPrompt('旧连接提示词')));
    await waitFor(() => expect(textarea.value).toBe('新连接提示词'));
  });

  it('tracks busy state per role so multiple prompts can be saved independently', async () => {
    const leadUpdate = deferred<Response>();
    let prompts = clonePrompts();
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      const method = (init?.method ?? 'GET').toUpperCase();
      const common = workspaceResponse(url);
      if (common) return common;
      if (url.endsWith('/api/settings/agent-prompts') && method === 'GET') {
        return jsonResponse(prompts);
      }
      if (url.endsWith('/api/settings/agent-prompts/lead') && method === 'PUT') {
        return leadUpdate.promise;
      }
      if (url.endsWith('/api/settings/agent-prompts/research') && method === 'PUT') {
        const body = JSON.parse(String(init?.body)) as { prompt: string };
        const current = prompts.find((item) => item.id === 'research')!;
        const updated: AgentPromptEntry = {
          ...current,
          prompt: body.prompt,
          customized: true,
          updated_at: '2026-12-27T00:00:00.000Z',
        };
        prompts = prompts.map((item) => (item.id === 'research' ? updated : item));
        return jsonResponse(updated);
      }
      return jsonResponse({}, 404);
    });

    saveConnectionOverride('http://127.0.0.1:8080');
    const main = renderSettings();
    const leadTextarea = (await main.findByLabelText('主控调度 系统提示词')) as HTMLTextAreaElement;
    fireEvent.change(leadTextarea, { target: { value: '主控新提示词' } });
    fireEvent.click(main.getByRole('button', { name: '保存 主控调度 系统提示词' }));
    expect(leadTextarea).toBeDisabled();
    expect(main.getByRole('button', { name: '保存 主控调度 系统提示词' })).toBeDisabled();

    const researchTextarea = main.getByLabelText('调研 系统提示词') as HTMLTextAreaElement;
    expect(researchTextarea).not.toBeDisabled();
    fireEvent.change(researchTextarea, { target: { value: '调研新提示词' } });
    const researchSave = main.getByRole('button', { name: '保存 调研 系统提示词' });
    expect(researchSave).not.toBeDisabled();
    fireEvent.click(researchSave);
    await waitFor(() => {
      expect(main.getByTestId('agent-prompt-status-research')).toHaveTextContent('已自定义');
    });

    const leadBody = {
      ...prompts.find((item) => item.id === 'lead')!,
      prompt: '主控新提示词',
      customized: true,
      updated_at: '2026-12-27T00:00:00.000Z',
    };
    leadUpdate.resolve(jsonResponse(leadBody));
    await waitFor(() => {
      expect(main.getByTestId('agent-prompt-status-lead')).toHaveTextContent('已自定义');
    });
    expect(leadTextarea).not.toBeDisabled();
  });

  it('shows agent prompt load failure with retry and save failure reason', async () => {
    let failLoad = true;
    let failSave = false;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      const method = (init?.method ?? 'GET').toUpperCase();
      const common = workspaceResponse(url);
      if (common) return common;
      if (url.endsWith('/api/settings/agent-prompts') && method === 'GET') {
        if (failLoad) {
          return jsonResponse({ error: { code: 'internal_error', message: '服务不可用' } }, 500);
        }
        return jsonResponse(clonePrompts());
      }
      if (url.endsWith('/api/settings/agent-prompts/research') && method === 'PUT') {
        if (failSave) {
          return jsonResponse({ error: { code: 'internal_error', message: '保存被拒绝' } }, 500);
        }
        const current = clonePrompts().find((item) => item.id === 'research')!;
        const body = JSON.parse(String(init?.body)) as { prompt: string };
        return jsonResponse({
          ...current,
          prompt: body.prompt,
          customized: true,
          updated_at: '2026-12-27T00:00:00.000Z',
        });
      }
      return jsonResponse({ error: { code: 'not_found', message: `unexpected ${method} ${url}` } }, 404);
    });

    saveConnectionOverride('http://127.0.0.1:8080');
    const main = renderSettings();

    expect(await main.findByRole('alert')).toHaveTextContent('加载 Agent 系统提示词失败：服务不可用');
    failLoad = false;
    fireEvent.click(main.getByRole('button', { name: '重新加载' }));

    const textarea = (await main.findByLabelText('调研 系统提示词')) as HTMLTextAreaElement;
    const card = main.getByTestId('agent-prompt-research');
    const saveButton = within(card).getByRole('button', { name: '保存 调研 系统提示词' });

    fireEvent.change(textarea, { target: { value: '   ' } });
    expect(within(card).getByText('系统提示词不能为空')).toBeInTheDocument();
    expect(saveButton).toBeDisabled();

    fireEvent.change(textarea, { target: { value: '新的调研提示词' } });
    expect(saveButton).not.toBeDisabled();
    failSave = true;
    fireEvent.click(saveButton);

    await waitFor(() => {
      expect(within(card).getByRole('alert')).toHaveTextContent('保存被拒绝');
    });
    expect(main.getByTestId('agent-prompt-status-research')).toHaveTextContent('默认');
  });

  it('warns about insecure plain-http targets and blocks saving a token', () => {
    const main = renderSettings();

    fireEvent.change(main.getByLabelText('后端地址'), {
      target: { value: 'http://192.168.1.20:8080' },
    });
    expect(main.getByTestId('insecure-connection-warning')).toHaveTextContent('不安全目标');
    expect(main.getByTestId('insecure-token-warning')).toHaveTextContent('已禁止保存访问令牌');

    fireEvent.change(main.getByLabelText('API Token'), { target: { value: 'leak-token' } });
    fireEvent.click(main.getByRole('button', { name: '保存令牌' }));

    expect(window.localStorage.getItem(AUTH_TOKEN_KEY)).toBeNull();
    expect(main.getByTestId('token-status')).toHaveTextContent('未配置访问令牌');
    expect(main.getByTestId('token-error')).toHaveTextContent('已阻止保存访问令牌');
    expect(main.getByRole('alert')).toHaveTextContent('已阻止保存访问令牌');
  });

  it('does not send a saved token when testing an insecure plain-http connection', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      jsonResponse({ status: 'ok', service: 'multiagent-backend' }),
    );
    const main = renderSettings();

    // 先在本地默认状态下保存令牌（未配置远端时允许保存）。
    fireEvent.change(main.getByLabelText('API Token'), { target: { value: 'test-token' } });
    fireEvent.click(main.getByRole('button', { name: '保存令牌' }));
    expect(window.localStorage.getItem(AUTH_TOKEN_KEY)).toBe('test-token');

    fireEvent.change(main.getByLabelText('后端地址'), {
      target: { value: 'http://192.168.1.20:8080' },
    });
    expect(main.getByTestId('insecure-connection-warning')).toBeInTheDocument();
    fireEvent.click(main.getByRole('button', { name: '测试连接' }));

    const result = await main.findByTestId('connection-result');
    expect(result).toHaveAttribute('data-status', 'ok');
    const call = fetchMock.mock.calls.find(([url]) =>
      String(url).endsWith('/api/health'),
    );
    expect(String(call?.[0])).toBe('http://192.168.1.20:8080/api/health');
    const init = call?.[1] as RequestInit | undefined;
    expect((init?.headers as Record<string, string> | undefined)?.Authorization).toBeUndefined();
  });

  it('allows saving a token for https targets without warnings', () => {
    const main = renderSettings();

    fireEvent.change(main.getByLabelText('后端地址'), {
      target: { value: 'https://demo.example.com' },
    });
    expect(main.queryByTestId('insecure-connection-warning')).not.toBeInTheDocument();
    expect(main.queryByTestId('insecure-token-warning')).not.toBeInTheDocument();

    fireEvent.change(main.getByLabelText('API Token'), { target: { value: 'https-token' } });
    fireEvent.click(main.getByRole('button', { name: '保存令牌' }));
    expect(window.localStorage.getItem(AUTH_TOKEN_KEY)).toBe('https-token');
    expect(main.getByTestId('token-status')).toHaveTextContent('已配置访问令牌');
  });
});
