import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import SettingsPage from '@/pages/SettingsPage';
import { WorkspaceProvider } from '@/lib/workspace';
import { ComingSoonProvider } from '@/components/common/ComingSoon';
import { CONNECTION_OVERRIDE_KEY, resetConnectionOverrideCache, saveConnectionOverride } from '@/lib/config';
import { resetRemoteState } from '@/lib/remoteData';
import { AUTH_TOKEN_KEY, resetAuthTokenCache } from '@/lib/authToken';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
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
});
