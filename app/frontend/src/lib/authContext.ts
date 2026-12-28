import { createContext, useContext } from 'react';

export interface AuthContextValue {
  /** 后端是否启用了管理员登录认证（关闭时所有组件按本地 / 令牌模式工作）。 */
  authEnabled: boolean;
  /** 当前登录的管理员用户名（Bearer 令牌模式或未启用时为 null）。 */
  username: string | null;
  /** 退出登录并回到登录页。 */
  logout: () => Promise<void>;
}

export const AuthContext = createContext<AuthContextValue>({
  authEnabled: false,
  username: null,
  logout: async () => {},
});

export function useAuth(): AuthContextValue {
  return useContext(AuthContext);
}
