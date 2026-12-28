import { Suspense, lazy } from 'react';
import { Toaster } from '@/components/ui/sonner';
import { TooltipProvider } from '@/components/ui/tooltip';
import { BrowserRouter, Routes, Route } from 'react-router-dom';
import { WorkspaceProvider } from '@/lib/workspace';
import { ErrorBoundary } from '@/components/common/ErrorBoundary';
import { ComingSoonProvider } from '@/components/common/ComingSoon';
import AuthGate from '@/components/auth/AuthGate';
import PageFallback from '@/components/layout/PageFallback';
import NotFoundPage from './pages/NotFoundPage';

const Index = lazy(() => import('./pages/Index'));
const ProjectsPage = lazy(() => import('./pages/ProjectsPage'));
const SessionPage = lazy(() => import('./pages/SessionPage'));
const SettingsPage = lazy(() => import('./pages/SettingsPage'));
const ComingSoonPage = lazy(() => import('./pages/ComingSoonPage'));

const AppRoutes = () => (
  <Suspense fallback={<PageFallback />}>
    <Routes>
      <Route path="/" element={<Index />} />
      <Route path="/projects" element={<ProjectsPage />} />
      <Route path="/sessions/:sessionId" element={<SessionPage />} />
      <Route path="/settings" element={<SettingsPage />} />
      <Route path="/coming-soon/settings" element={<SettingsPage />} />
      <Route path="/coming-soon/:feature" element={<ComingSoonPage />} />
      <Route path="*" element={<NotFoundPage />} />
    </Routes>
  </Suspense>
);

const App = () => (
  <TooltipProvider>
    <Toaster />
    <BrowserRouter>
      <ErrorBoundary>
        <AuthGate>
          <WorkspaceProvider>
            <ComingSoonProvider>
              <AppRoutes />
            </ComingSoonProvider>
          </WorkspaceProvider>
        </AuthGate>
      </ErrorBoundary>
    </BrowserRouter>
  </TooltipProvider>
);

export default App;
export { AppRoutes };
