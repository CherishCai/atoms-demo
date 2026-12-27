import { fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { describe, expect, it } from 'vitest';
import { AppShell } from '@/components/layout/AppShell';
import { ComingSoonProvider } from '@/components/common/ComingSoon';
import { WorkspaceProvider } from '@/lib/workspace';

function renderShell() {
  return render(
    <MemoryRouter>
      <WorkspaceProvider>
        <ComingSoonProvider>
          <AppShell>
            <div data-testid="shell-content" />
          </AppShell>
        </ComingSoonProvider>
      </WorkspaceProvider>
    </MemoryRouter>,
  );
}

describe('layout accessibility and branding', () => {
  it('marks the mobile navigation drawer as a modal dialog and closes it with Escape', () => {
    renderShell();
    const open = screen.getByRole('button', { name: '打开导航' });
    expect(open).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(open);
    expect(open).toHaveAttribute('aria-expanded', 'true');
    const drawer = screen.getByRole('dialog', { name: '侧边导航' });
    expect(drawer).toHaveAttribute('aria-modal', 'true');

    fireEvent.keyDown(window, { key: 'Escape' });
    expect(open).toHaveAttribute('aria-expanded', 'false');
    expect(screen.getByLabelText('侧边导航')).not.toHaveAttribute('role');
  });

  it('does not render a hard-coded personal name in the workspace chrome', () => {
    renderShell();
    expect(screen.queryByText(/蔡Cherish/)).not.toBeInTheDocument();
    expect(screen.getAllByText('当前工作区').length).toBeGreaterThan(0);
  });
});
