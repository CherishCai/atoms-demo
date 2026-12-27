import { aguiSource, type AgUiSource } from './aguiClient';

const RUN_SOURCE_STORAGE_KEY = 'atoms.runSource.v1';

/** 读取会话最近一次实际使用的数据源（mock 回退 / remote），刷新后仍可识别。 */
export function storedRunSource(sessionId: string): AgUiSource | null {
  try {
    const raw = window.localStorage.getItem(RUN_SOURCE_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const source = parsed[sessionId];
    return source === 'mock' || source === 'remote' ? source : null;
  } catch {
    return null;
  }
}

/** 记录会话本轮实际数据源并持久化（按会话隔离，避免刷新后把 mock 回退误判为远端）。 */
export function persistRunSource(sessionId: string, source: AgUiSource): void {
  try {
    const raw = window.localStorage.getItem(RUN_SOURCE_STORAGE_KEY);
    const parsed = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
    parsed[sessionId] = source;
    window.localStorage.setItem(RUN_SOURCE_STORAGE_KEY, JSON.stringify(parsed));
  } catch {
    // 存储不可用时忽略。
  }
}

/** 会话实际数据源：优先已记录来源，否则回退当前配置（endpoint 是否配置）。 */
export function effectiveRunSource(sessionId: string): AgUiSource {
  return storedRunSource(sessionId) ?? aguiSource();
}
