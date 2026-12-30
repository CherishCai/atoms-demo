import { renderWithProviders } from '../helpers/render';
import { fireEvent, screen, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { AppShell } from '@/components/layout/AppShell';

function renderShell() {
  return renderWithProviders(
    <AppShell>
      <div data-testid="shell-content" />
    </AppShell>,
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

  it('traps focus in the mobile drawer, focuses the close button and restores focus on close', () => {
    renderShell();
    const open = screen.getByRole('button', { name: '打开导航' });
    open.focus();
    fireEvent.click(open);
    const dialog = screen.getByRole('dialog', { name: '侧边导航' });
    expect(screen.getByRole('button', { name: '关闭侧边栏' })).toHaveFocus();

    const first = within(dialog).getByRole('button', { name: '返回首页' });
    const last = within(dialog).getByRole('button', { name: '通知' });
    last.focus();
    fireEvent.keyDown(window, { key: 'Tab' });
    expect(first).toHaveFocus();
    fireEvent.keyDown(window, { key: 'Tab', shiftKey: true });
    expect(last).toHaveFocus();

    fireEvent.keyDown(window, { key: 'Escape' });
    expect(open).toHaveAttribute('aria-expanded', 'false');
    expect(open).toHaveFocus();
  });

  it('does not render a hard-coded personal name in the workspace chrome', () => {
    renderShell();
    expect(screen.queryByText(/蔡Cherish/)).not.toBeInTheDocument();
    expect(screen.getAllByText('当前工作区').length).toBeGreaterThan(0);
  });
});
