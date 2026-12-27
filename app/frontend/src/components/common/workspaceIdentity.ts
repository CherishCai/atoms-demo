/**
 * Configurable workspace display identity. Defaults are neutral so deployments
 * without branding never show a hard-coded personal name; override via Vite env vars:
 * `VITE_WORKSPACE_NAME` (workspace switcher label) and `VITE_WORKSPACE_OWNER` (owner name).
 */
const configuredName = (import.meta.env.VITE_WORKSPACE_NAME as string | undefined)?.trim();
const configuredOwner = (import.meta.env.VITE_WORKSPACE_OWNER as string | undefined)?.trim();

export const WORKSPACE_DISPLAY_NAME = configuredName || '当前工作区';
export const WORKSPACE_OWNER_NAME = configuredOwner || '';
export const WORKSPACE_OWNER_LABEL = WORKSPACE_OWNER_NAME || '当前工作区';
export const WORKSPACE_AVATAR_TEXT = (WORKSPACE_OWNER_NAME || WORKSPACE_DISPLAY_NAME).slice(0, 1);
export const HOME_GREETING = WORKSPACE_OWNER_NAME
  ? `输入想法，产出产品。开始吧，${WORKSPACE_OWNER_NAME}。`
  : '输入想法，产出产品。开始吧。';
