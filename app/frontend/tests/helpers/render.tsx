import { render, type RenderOptions, type RenderResult } from '@testing-library/react';
import type { ReactElement, ReactNode } from 'react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import SessionPage from '@/pages/SessionPage';
import { ComingSoonProvider } from '@/components/common/ComingSoon';
import { WorkspaceProvider } from '@/lib/workspace';

export interface AppTestProvidersProps {
  children: ReactNode;
  initialEntries?: string[];
}

/** Standard app providers (router + workspace + coming-soon) for integration tests. */
export function AppTestProviders({
  children,
  initialEntries = ['/'],
}: AppTestProvidersProps) {
  return (
    <MemoryRouter initialEntries={initialEntries}>
      <WorkspaceProvider>
        <ComingSoonProvider>{children}</ComingSoonProvider>
      </WorkspaceProvider>
    </MemoryRouter>
  );
}

export interface RenderWithProvidersOptions extends Omit<RenderOptions, 'wrapper'> {
  initialEntries?: string[];
}

/** Render UI inside the standard app providers. */
export function renderWithProviders(
  ui: ReactElement,
  { initialEntries, ...options }: RenderWithProvidersOptions = {},
): RenderResult {
  return render(ui, {
    wrapper: ({ children }) => (
      <AppTestProviders initialEntries={initialEntries}>{children}</AppTestProviders>
    ),
    ...options,
  });
}

/** Render SessionPage for a session id inside standard providers. */
export function renderSessionPage(sessionId: string): RenderResult {
  return renderWithProviders(
    <Routes>
      <Route path="/sessions/:sessionId" element={<SessionPage />} />
    </Routes>,
    { initialEntries: [`/sessions/${sessionId}`] },
  );
}
