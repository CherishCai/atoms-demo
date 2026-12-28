import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import PageFallback from '@/components/layout/PageFallback';
import LoginPage from '@/pages/LoginPage';
import { AUTH_REQUIRED_EVENT, logoutSession, probeAuthSession } from '@/lib/auth';
import { AuthContext } from '@/lib/authContext';

type GateStatus = 'checking' | 'authenticated' | 'login';

/**
 * 登录门禁：启动时探测后端 `/api/auth/session`。
 * - 后端未启用登录或不可达：直接放行（保持本地 mock 演示与访问令牌模式）；
 * - 启用登录且会话无效：渲染登录页；
 * - 任意 API 返回 401（会话过期 / 服务重启）时重新探测并回到登录页。
 */
export default function AuthGate({ children }: { children: ReactNode }) {
  const [status, setStatus] = useState<GateStatus>('checking');
  const [authEnabled, setAuthEnabled] = useState(false);
  const [username, setUsername] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    const result = await probeAuthSession();
    setAuthEnabled(result.auth_enabled);
    if (result.auth_enabled && !result.authenticated) {
      setUsername(null);
      setStatus('login');
      return;
    }
    setUsername(result.username ?? null);
    setStatus('authenticated');
  }, []);

  useEffect(() => {
    void refresh();
    const onRequired = () => {
      void refresh();
    };
    window.addEventListener(AUTH_REQUIRED_EVENT, onRequired);
    return () => window.removeEventListener(AUTH_REQUIRED_EVENT, onRequired);
  }, [refresh]);

  const handleLoginSuccess = useCallback((name: string) => {
    setAuthEnabled(true);
    setUsername(name);
    setStatus('authenticated');
  }, []);

  const logout = useCallback(async () => {
    await logoutSession();
    setUsername(null);
    setStatus('login');
  }, []);

  const contextValue = useMemo(
    () => ({ authEnabled, username, logout }),
    [authEnabled, username, logout],
  );

  if (status === 'checking') return <PageFallback />;
  if (status === 'login') return <LoginPage onSuccess={handleLoginSuccess} />;
  return <AuthContext.Provider value={contextValue}>{children}</AuthContext.Provider>;
}
