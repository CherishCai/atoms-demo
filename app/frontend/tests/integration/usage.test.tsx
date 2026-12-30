import { jsonResponse as json } from '../helpers/http';
import { renderSessionPage, renderWithProviders } from '../helpers/render';
import { screen, waitFor, within } from '@testing-library/react';
import { Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import SettingsPage from '@/pages/SettingsPage';
import type { AgentPromptEntry } from '@/lib/remoteData';
import { setupRemoteTestEnv, teardownRemoteTestEnv } from '../helpers/remote';
import type {
  GlobalUsage,
  Project,
  Session,
  SessionUsage,
} from '@/lib/types';

const ENDPOINT = 'http://127.0.0.1:8080/api/ag-ui';
const ts = '2026-01-01T00:00:00.000Z';

const project: Project = {
  id: 'prj_remote',
  name: '远端项目',
  description: '',
  instructions: '',
  created_at: ts,
  updated_at: ts,
};
const session: Session = {
  id: 'ses_remote',
  project_id: 'prj_remote',
  title: '远端会话标题',
  status: 'done',
  created_at: ts,
  updated_at: ts,
};

const sessionUsage: SessionUsage = {
  session_id: 'ses_remote',
  prompt_tokens: 800,
  completion_tokens: 434,
  total_tokens: 1234,
  cost: 0.0123,
  calls: 2,
  by_role: [
    {
      role: 'lead',
      model: 'mock-model',
      prompt_tokens: 800,
      completion_tokens: 434,
      total_tokens: 1234,
      cost: 0.0123,
      calls: 2,
    },
  ],
};

const globalUsage: GlobalUsage = {
  prompt_tokens: 2000,
  completion_tokens: 1000,
  total_tokens: 3000,
  cost: 0.0456,
  calls: 5,
  by_role: [
    {
      role: 'lead',
      model: 'mock-model',
      prompt_tokens: 1200,
      completion_tokens: 600,
      total_tokens: 1800,
      cost: 0.02,
      calls: 3,
    },
    {
      role: 'coder',
      model: 'coder-model',
      prompt_tokens: 800,
      completion_tokens: 400,
      total_tokens: 1200,
      cost: 0.0256,
      calls: 2,
    },
  ],
  sessions: [
    {
      session_id: 'ses_remote',
      title: '远端会话标题',
      prompt_tokens: 800,
      completion_tokens: 434,
      total_tokens: 1234,
      cost: 0.0123,
      calls: 2,
    },
  ],
  budget: {
    enabled: true,
    tokens_limit: 5000,
    cost_limit: 1,
    tokens_used: 3000,
    cost_used: 0.0456,
    tokens_remaining: 2000,
    cost_remaining: 0.9544,
    tokens_exceeded: false,
    cost_exceeded: false,
    exceeded: false,
  },
};

const PROMPTS: AgentPromptEntry[] = [
  {
    id: 'lead',
    name: '主控调度',
    role: 'Lead Orchestrator',
    description: '',
    default_prompt: '默认',
    prompt: '默认',
    customized: false,
    updated_at: null,
  },
];

interface BackendOptions {
  usageStatus?: number;
  sessionUsageStatus?: number;
  usage?: GlobalUsage;
}

function mockBackend(options: BackendOptions = {}) {
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    const url = new URL(String(input));
    const path = url.pathname;
    if (path === '/api/health') return json({ status: 'ok' });
    if (path === '/api/projects') return json([project]);
    if (path === '/api/sessions') return json([session]);
    if (path === '/api/sessions/ses_remote/messages') return json([]);
    if (path === '/api/sessions/ses_remote/tasks') return json([]);
    if (path === '/api/sessions/ses_remote/files') return json([]);
    if (path === '/api/sessions/ses_remote/steps') return json([]);
    if (path === '/api/sessions/ses_remote/runs') return json([]);
    if (path === '/api/sessions/ses_remote/approvals') return json([]);
    if (path.endsWith('/write-policy')) return json({ session_id: 'ses_remote', policy: 'auto' });
    if (path.endsWith('/exec-policy')) return json({ session_id: 'ses_remote', policy: 'auto' });
    if (path === '/api/sessions/ses_remote/usage') {
      if (options.sessionUsageStatus && options.sessionUsageStatus >= 400) {
        return json({ error: { code: 'internal_error', message: 'usage down' } }, options.sessionUsageStatus);
      }
      return json(sessionUsage);
    }
    if (path === '/api/usage') {
      if (options.usageStatus && options.usageStatus >= 400) {
        return json({ error: { code: 'internal_error', message: 'usage down' } }, options.usageStatus);
      }
      return json(options.usage ?? globalUsage);
    }
    if (path === '/api/settings/agent-prompts') return json(PROMPTS);
    if (path === '/api/approvals') return json([]);
    return json({ error: { code: 'not_found', message: `unhandled ${path}` } }, 404);
  });
}

function renderSettings() {
  renderWithProviders(
    <Routes>
      <Route path="/settings" element={<SettingsPage />} />
    </Routes>,
    { initialEntries: ['/settings'] },
  );
  return within(screen.getByRole('main'));
}

describe('usage display', () => {
  beforeEach(() => {
    setupRemoteTestEnv(ENDPOINT);
  });

  afterEach(() => {
    teardownRemoteTestEnv();
  });

  it('shows the session usage chip in the session header in remote mode', async () => {
    mockBackend();
    renderSessionPage('ses_remote');
    expect(await screen.findByRole('heading', { name: '远端会话标题' })).toBeInTheDocument();
    const chip = await screen.findByTestId('session-usage-chip');
    expect(chip).toHaveTextContent('用量 1.2k tokens');
    expect(chip).toHaveTextContent('$0.0123');
  });

  it('hides the session usage chip silently when usage loading fails', async () => {
    mockBackend({ sessionUsageStatus: 500 });
    renderSessionPage('ses_remote');
    expect(await screen.findByRole('heading', { name: '远端会话标题' })).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByTestId('session-usage-chip')).not.toBeInTheDocument());
  });

  it('shows the global model usage section on the settings page', async () => {
    mockBackend();
    const main = renderSettings();
    expect(main.getByRole('heading', { name: '模型用量统计' })).toBeInTheDocument();
    const content = await main.findByTestId('usage-content');
    expect(within(content).getByTestId('usage-total-tokens')).toHaveTextContent('3k');
    expect(within(content).getByTestId('usage-calls')).toHaveTextContent('5');
    expect(within(content).getByTestId('usage-cost')).toHaveTextContent('$0.0456');
    const leadRow = within(content).getByTestId('usage-role-lead');
    expect(leadRow).toHaveTextContent('lead');
    expect(leadRow).toHaveTextContent('mock-model');
    expect(leadRow).toHaveTextContent('1.8k');
    expect(within(content).getByTestId('usage-session-ses_remote')).toHaveTextContent(
      '远端会话标题',
    );
    // 预算状态：启用 / 已用与上限 / 剩余。
    expect(within(content).getByTestId('usage-budget-status')).toHaveTextContent('已启用');
    expect(within(content).getByTestId('usage-budget-tokens')).toHaveTextContent(
      '已用 3k / 上限 5k · 剩余 2k',
    );
    expect(within(content).getByTestId('usage-budget-cost')).toHaveTextContent(
      '已用 $0.0456 / 上限 $1.0000 · 剩余 $0.9544',
    );
  });

  it('shows an exceeded budget state with used and limit details', async () => {
    mockBackend({
      usage: {
        ...globalUsage,
        budget: {
          enabled: true,
          tokens_limit: 2000,
          cost_limit: 0.04,
          tokens_used: 3000,
          cost_used: 0.0456,
          tokens_remaining: 0,
          cost_remaining: 0,
          tokens_exceeded: true,
          cost_exceeded: true,
          exceeded: true,
        },
      },
    });
    const main = renderSettings();
    const budget = await main.findByTestId('usage-budget');
    expect(within(budget).getByTestId('usage-budget-status')).toHaveTextContent('已超限');
    expect(within(budget).getByTestId('usage-budget-tokens')).toHaveTextContent(
      '已用 3k / 上限 2k · 已超限',
    );
    expect(within(budget).getByTestId('usage-budget-cost')).toHaveTextContent(
      '已用 $0.0456 / 上限 $0.0400 · 已超限',
    );
  });

  it('shows a disabled budget state when no threshold is configured', async () => {
    mockBackend({
      usage: {
        ...globalUsage,
        budget: {
          enabled: false,
          tokens_limit: 0,
          cost_limit: 0,
          tokens_used: 3000,
          cost_used: 0.0456,
          tokens_remaining: null,
          cost_remaining: null,
          tokens_exceeded: false,
          cost_exceeded: false,
          exceeded: false,
        },
      },
    });
    const main = renderSettings();
    const budget = await main.findByTestId('usage-budget');
    expect(within(budget).getByTestId('usage-budget-status')).toHaveTextContent('未启用');
    expect(within(budget).queryByTestId('usage-budget-tokens')).not.toBeInTheDocument();
    expect(within(budget).queryByTestId('usage-budget-cost')).not.toBeInTheDocument();
  });

  it('shows the global usage section empty state silently when loading fails', async () => {
    mockBackend({ usageStatus: 500 });
    const main = renderSettings();
    expect(await main.findByTestId('usage-unavailable')).toHaveTextContent('暂无用量数据');
    // 失败静默：不显示错误告警，设置页其它内容仍可用。
    expect(main.queryByRole('alert')).not.toBeInTheDocument();
    expect(main.getByRole('heading', { name: '连接设置' })).toBeInTheDocument();
  });

  it('shows a hint instead of loading usage in local mock mode', () => {
    vi.stubEnv('VITE_AGUI_ENDPOINT', '');
    const main = renderSettings();
    expect(main.getByRole('heading', { name: '模型用量统计' })).toBeInTheDocument();
    expect(
      within(main.getByTestId('usage-section')).getByText(/连接后端后/),
    ).toBeInTheDocument();
  });
});
