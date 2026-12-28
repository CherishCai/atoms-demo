import { render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { describe, expect, it } from 'vitest';
import { AppRoutes } from '@/App';
import { WorkspaceProvider } from '@/lib/workspace';
import { ComingSoonProvider } from '@/components/common/ComingSoon';

function renderRoute(path: string) {
  render(
    <MemoryRouter initialEntries={[path]}>
      <WorkspaceProvider>
        <ComingSoonProvider>
          <AppRoutes />
        </ComingSoonProvider>
      </WorkspaceProvider>
    </MemoryRouter>,
  );
}

describe('unknown route fallback', () => {
  it('renders the in-shell 404 page with a home link for unknown paths', () => {
    renderRoute('/this/route/does/not/exist');

    const main = within(screen.getByRole('main'));
    expect(main.getByTestId('not-found-page')).toBeInTheDocument();
    expect(main.getByRole('heading', { name: '页面不存在' })).toBeInTheDocument();
    expect(main.getByText('404')).toBeInTheDocument();
    const homeLink = main.getByRole('link', { name: '返回首页' });
    expect(homeLink).toHaveAttribute('href', '/');
  });

  it('keeps rendering the shell navigation next to the 404 content', () => {
    renderRoute('/missing');

    expect(screen.getByRole('navigation', { name: '主导航' })).toBeInTheDocument();
    expect(screen.getByTestId('not-found-page')).toBeInTheDocument();
  });
});
