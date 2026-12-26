import { Suspense, lazy } from 'react';
import { Toaster } from '@/components/ui/sonner';
import { TooltipProvider } from '@/components/ui/tooltip';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { BrowserRouter, Routes, Route } from 'react-router-dom';
import { WorkspaceProvider } from '@/lib/workspace';
import { ErrorBoundary } from '@/components/common/ErrorBoundary';
import { ComingSoonProvider } from '@/components/common/ComingSoon';
import PageFallback from '@/components/layout/PageFallback';

const Index = lazy(() => import('./pages/Index'));
const ProjectsPage = lazy(() => import('./pages/ProjectsPage'));
const SessionPage = lazy(() => import('./pages/SessionPage'));
const SettingsPage = lazy(() => import('./pages/SettingsPage'));
const ComingSoonPage = lazy(() => import('./pages/ComingSoonPage'));

const queryClient = new QueryClient();

const AppRoutes = () => (
  <Suspense fallback={<PageFallback />}>
    <Routes>
      <Route path="/" element={<Index />} />
      <Route path="/projects" element={<ProjectsPage />} />
      <Route path="/sessions/:sessionId" element={<SessionPage />} />
      <Route path="/settings" element={<SettingsPage />} />
      <Route path="/coming-soon/settings" element={<SettingsPage />} />
      <Route path="/coming-soon/:feature" element={<ComingSoonPage />} />
    </Routes>
  </Suspense>
);

const App = () => (
  <QueryClientProvider client={queryClient}>
    <TooltipProvider>
      <Toaster />
      <BrowserRouter>
        <ErrorBoundary>
          <WorkspaceProvider>
            <ComingSoonProvider>
              <AppRoutes />
            </ComingSoonProvider>
          </WorkspaceProvider>
        </ErrorBoundary>
      </BrowserRouter>
    </TooltipProvider>
  </QueryClientProvider>
);

export default App;
export { AppRoutes };
