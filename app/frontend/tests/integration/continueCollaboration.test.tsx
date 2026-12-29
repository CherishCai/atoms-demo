import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { describe, expect, it } from 'vitest';
import SessionPage from '@/pages/SessionPage';
import { WorkspaceProvider } from '@/lib/workspace';
import { ComingSoonProvider } from '@/components/common/ComingSoon';
import { createSeedState } from '@/lib/seed';
import { saveState } from '@/lib/store';
import type { WorkspaceState } from '@/lib/types';

function renderSession() {
  render(
    <MemoryRouter initialEntries={['/sessions/ses_demo']}>
      <WorkspaceProvider>
        <ComingSoonProvider>
          <Routes>
            <Route path="/sessions/:sessionId" element={<SessionPage />} />
          </Routes>
        </ComingSoonProvider>
      </WorkspaceProvider>
    </MemoryRouter>,
  );
}

function seedWithState(mutate: (state: WorkspaceState) => void) {
  const state = createSeedState();
  mutate(state);
  saveState(state);
}

describe('SessionPage continue collaboration entry', () => {
  it('shows the continue entry for unfinished tasks and sends a prompt listing them', async () => {
    seedWithState((state) => {
      state.tasks = state.tasks.map((t) =>
        t.id === 'tsk_demo_2' ? { ...t, status: 'pending' } : t,
      );
    });
    renderSession();
    const continueButton = await screen.findByRole('button', { name: '继续协作' });
    fireEvent.click(continueButton);

    await waitFor(() =>
      expect(
        screen.getByText(/请结合当前工作区已有产物继续完成以下未完成任务：/),
      ).toBeInTheDocument(),
    );
    expect(screen.getByText(/编写初版方案说明文档（待处理）/)).toBeInTheDocument();
    // 发送后进入运行态，入口隐藏。
    await waitFor(() =>
      expect(screen.queryByRole('button', { name: '继续协作' })).not.toBeInTheDocument(),
    );
  });

  it('shows the continue entry when unfinished steps exist even if all tasks are done', async () => {
    seedWithState((state) => {
      state.steps = state.steps.map((s) =>
        s.key === 'summarize' ? { ...s, status: 'pending' } : s,
      );
    });
    renderSession();
    expect(await screen.findByRole('button', { name: '继续协作' })).toBeInTheDocument();
  });

  it('hides the continue entry when all work is done', () => {
    renderSession();
    expect(screen.getByRole('heading', { name: '多智能体协作初版方案' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '继续协作' })).not.toBeInTheDocument();
  });

});
