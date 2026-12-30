import { renderWithProviders } from '../helpers/render';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { Route, Routes, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppShell } from '@/components/layout/AppShell';
import { Sidebar } from '@/components/layout/Sidebar';
import { OPEN_GLOBAL_SEARCH_EVENT } from '@/components/common/CommandPalette';
import { resetRemoteState } from '@/lib/remoteData';

function LocationProbe() {
  const location = useLocation();
  return <div data-testid="location">{location.pathname}</div>;
}

function renderApp() {
  return renderWithProviders(
    <AppShell>
      <LocationProbe />
      <Routes>
        <Route path="/" element={<div data-testid="home-route">首页</div>} />
        <Route path="/projects" element={<div data-testid="projects-route">项目页</div>} />
        <Route path="/settings" element={<div data-testid="settings-route">设置</div>} />
      </Routes>
    </AppShell>,
  );
}

function openPalette() {
  fireEvent.keyDown(window, { key: 'k', metaKey: true });
  return screen.getByTestId('command-palette');
}

function paletteButton(dialog: HTMLElement, name: string) {
  return within(dialog).getByRole('option', { name });
}

describe('Command palette and Cmd/Ctrl+K shortcut', () => {
  beforeEach(() => {
    resetRemoteState();
    vi.stubEnv('VITE_AGUI_ENDPOINT', '');
    vi.stubEnv('VITE_REMOTE_DATA', '0');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    resetRemoteState();
  });

  it('opens with Cmd/Ctrl+K, focuses the input and closes with Escape', () => {
    renderApp();
    expect(screen.queryByTestId('command-palette')).not.toBeInTheDocument();

    const dialog = openPalette();
    expect(dialog).toHaveAttribute('role', 'dialog');
    expect(dialog).toHaveAttribute('aria-modal', 'true');
    const input = screen.getByLabelText('命令搜索');
    expect(input).toHaveFocus();
    expect(input).toHaveAttribute('role', 'combobox');
    expect(input).toHaveAttribute('aria-expanded', 'true');
    const listbox = within(dialog).getByRole('listbox', { name: '可用命令' });
    expect(listbox).toBeInTheDocument();
    const firstOption = within(dialog).getByRole('option', { name: '回首页' });
    expect(firstOption).toHaveAttribute('aria-selected', 'true');
    expect(input).toHaveAttribute('aria-activedescendant', firstOption.id);
    expect(paletteButton(dialog, '回首页')).toBeInTheDocument();
    expect(paletteButton(dialog, '项目页')).toBeInTheDocument();
    expect(paletteButton(dialog, '连接设置')).toBeInTheDocument();
    expect(paletteButton(dialog, '打开搜索')).toBeInTheDocument();

    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByTestId('command-palette')).not.toBeInTheDocument();
    expect(screen.queryByTestId('global-search-dialog')).not.toBeInTheDocument();
  });

  it('toggles closed with Cmd/Ctrl+K and can open with Ctrl+K', () => {
    renderApp();
    fireEvent.keyDown(window, { key: 'k', ctrlKey: true });
    expect(screen.getByTestId('command-palette')).toBeInTheDocument();
    fireEvent.keyDown(window, { key: 'k', ctrlKey: true });
    expect(screen.queryByTestId('command-palette')).not.toBeInTheDocument();
  });

  it('supports arrow-key selection and Enter to navigate to the active action', () => {
    renderApp();
    const dialog = openPalette();
    const input = screen.getByLabelText('命令搜索');
    const home = paletteButton(dialog, '回首页');
    const projects = paletteButton(dialog, '项目页');
    const search = paletteButton(dialog, '打开搜索');
    expect(home).toHaveAttribute('data-active', 'true');

    fireEvent.keyDown(input, { key: 'ArrowDown' });
    expect(projects).toHaveAttribute('data-active', 'true');
    fireEvent.keyDown(input, { key: 'ArrowUp' });
    expect(home).toHaveAttribute('data-active', 'true');
    fireEvent.keyDown(input, { key: 'ArrowUp' });
    expect(search).toHaveAttribute('data-active', 'true');
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    expect(home).toHaveAttribute('data-active', 'true');
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    expect(projects).toHaveAttribute('data-active', 'true');

    fireEvent.keyDown(input, { key: 'Enter' });
    expect(screen.queryByTestId('command-palette')).not.toBeInTheDocument();
    expect(screen.getByTestId('location')).toHaveTextContent('/projects');
    expect(screen.getByTestId('projects-route')).toBeInTheDocument();
  });

  it('filters actions by query and runs the settings action', () => {
    renderApp();
    const dialog = openPalette();
    const input = screen.getByLabelText('命令搜索');
    fireEvent.change(input, { target: { value: '设置' } });
    expect(within(dialog).queryByRole('option', { name: '回首页' })).not.toBeInTheDocument();
    expect(paletteButton(dialog, '连接设置')).toBeInTheDocument();

    fireEvent.keyDown(input, { key: 'Enter' });
    expect(screen.getByTestId('location')).toHaveTextContent('/settings');
    expect(screen.queryByTestId('command-palette')).not.toBeInTheDocument();
  });

  it('opens the global search dialog from the search command', async () => {
    renderApp();
    const dialog = openPalette();
    fireEvent.click(paletteButton(dialog, '打开搜索'));
    expect(screen.queryByTestId('command-palette')).not.toBeInTheDocument();
    expect(await screen.findByTestId('global-search-dialog')).toBeInTheDocument();
    fireEvent.keyDown(window, { key: 'Escape' });
    await waitFor(() =>
      expect(screen.queryByTestId('global-search-dialog')).not.toBeInTheDocument(),
    );
  });

  it('returns focus to the previously focused element after closing with Escape', () => {
    renderApp();
    const trigger = screen.getByRole('button', { name: '全局搜索' });
    trigger.focus();
    expect(trigger).toHaveFocus();

    openPalette();
    expect(screen.getByLabelText('命令搜索')).toHaveFocus();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByTestId('command-palette')).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();
  });

  it('opens search directly without dispatching the global event when onOpenSearch is provided', async () => {
    renderApp();
    const listener = vi.fn();
    window.addEventListener(OPEN_GLOBAL_SEARCH_EVENT, listener);
    try {
      const dialog = openPalette();
      fireEvent.click(paletteButton(dialog, '打开搜索'));
      expect(screen.queryByTestId('command-palette')).not.toBeInTheDocument();
      expect(await screen.findByTestId('global-search-dialog')).toBeInTheDocument();
      expect(listener).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener(OPEN_GLOBAL_SEARCH_EVENT, listener);
    }
    fireEvent.keyDown(window, { key: 'Escape' });
    await waitFor(() =>
      expect(screen.queryByTestId('global-search-dialog')).not.toBeInTheDocument(),
    );
  });

  it('keeps the global search event fallback for a standalone sidebar', async () => {
    renderWithProviders(
      <Sidebar
        collapsed={false}
        onToggleCollapsed={vi.fn()}
        mobileOpen={false}
        onCloseMobile={vi.fn()}
      />,
    );
    expect(screen.queryByTestId('global-search-dialog')).not.toBeInTheDocument();
    fireEvent(window, new CustomEvent(OPEN_GLOBAL_SEARCH_EVENT));
    expect(await screen.findByTestId('global-search-dialog')).toBeInTheDocument();
    fireEvent.keyDown(window, { key: 'Escape' });
    await waitFor(() =>
      expect(screen.queryByTestId('global-search-dialog')).not.toBeInTheDocument(),
    );
  });

  it('does not stack the palette over the open mobile navigation drawer', () => {
    renderApp();
    const open = screen.getByRole('button', { name: '打开导航' });
    fireEvent.click(open);
    expect(screen.getByRole('dialog', { name: '侧边导航' })).toBeInTheDocument();

    fireEvent.keyDown(window, { key: 'k', metaKey: true });
    expect(screen.queryByTestId('command-palette')).not.toBeInTheDocument();

    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.getByRole('button', { name: '打开导航' })).toHaveAttribute(
      'aria-expanded',
      'false',
    );
    fireEvent.keyDown(window, { key: 'k', metaKey: true });
    expect(screen.getByTestId('command-palette')).toBeInTheDocument();
  });

  it('does not stack the palette over another open modal dialog', async () => {
    renderApp();
    fireEvent.click(screen.getByRole('button', { name: '全局搜索' }));
    expect(await screen.findByTestId('global-search-dialog')).toBeInTheDocument();

    fireEvent.keyDown(window, { key: 'k', metaKey: true });
    expect(screen.queryByTestId('command-palette')).not.toBeInTheDocument();
    expect(screen.getByTestId('global-search-dialog')).toBeInTheDocument();

    // 关闭搜索弹层后快捷键恢复可用。
    fireEvent.keyDown(window, { key: 'Escape' });
    await waitFor(() =>
      expect(screen.queryByTestId('global-search-dialog')).not.toBeInTheDocument(),
    );
    fireEvent.keyDown(window, { key: 'k', metaKey: true });
    expect(screen.getByTestId('command-palette')).toBeInTheDocument();
  });
});
