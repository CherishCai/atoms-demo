import { renderSessionPage } from '../helpers/render';
import { fireEvent, screen, waitFor } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { createSeedState } from '@/lib/seed';
import { saveState } from '@/lib/store';
import type { WorkspaceState } from '@/lib/types';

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
    renderSessionPage('ses_demo');
    const continueButton = await screen.findByRole('button', { name: '继续协作' });
    fireEvent.click(continueButton);

    await waitFor(() =>
      expect(
        screen.getAllByText(/请结合当前工作区已有产物继续完成以下未完成任务：/).length,
      ).toBeGreaterThan(0),
    );
    expect(screen.getAllByText(/编写初版方案说明文档（待处理）/).length).toBeGreaterThan(0);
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
    renderSessionPage('ses_demo');
    expect(await screen.findByRole('button', { name: '继续协作' })).toBeInTheDocument();
  });

  it('hides the continue entry when all work is done', () => {
    renderSessionPage('ses_demo');
    expect(screen.getByRole('heading', { name: '多智能体协作初版方案' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '继续协作' })).not.toBeInTheDocument();
  });

});
