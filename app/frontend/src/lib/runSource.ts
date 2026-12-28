import { aguiSource, type AgUiSource } from './aguiClient';
import { getAgUiEndpoint } from './config';

const RUN_SOURCE_STORAGE_KEY = 'atoms.runSource.v1';

interface StoredRunSourceRecord {
  source: AgUiSource;
  /** 记录该来源时的后端 endpoint；连接设置变化后旧记录失效。 */
  endpoint: string;
}

function readStore(): Record<string, unknown> {
  try {
    const raw = window.localStorage.getItem(RUN_SOURCE_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function writeStore(store: Record<string, unknown>): void {
  try {
    window.localStorage.setItem(RUN_SOURCE_STORAGE_KEY, JSON.stringify(store));
  } catch {
    // 存储不可用时忽略。
  }
}

function parseRecord(value: unknown): StoredRunSourceRecord | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (record.source !== 'mock' && record.source !== 'remote') return null;
  if (typeof record.endpoint !== 'string') return null;
  return { source: record.source, endpoint: record.endpoint };
}

/**
 * 读取会话最近一次实际使用的数据源（mock 回退 / remote），刷新后仍可识别。
 * 仅当持久化记录与当前连接的 endpoint 一致时有效；连接设置变更后旧记录失效并清理。
 */
export function storedRunSource(sessionId: string): AgUiSource | null {
  const endpoint = getAgUiEndpoint();
  const store = readStore();
  const record = parseRecord(store[sessionId]);
  if (!record) return null;
  if (record.endpoint !== endpoint) {
    delete store[sessionId];
    writeStore(store);
    return null;
  }
  // 无 endpoint 时强制使用本地 mock。
  if (aguiSource() === 'mock') return 'mock';
  return record.source;
}

/** 记录会话本轮实际数据源并持久化（按会话隔离，并绑定当前 endpoint）。 */
export function persistRunSource(sessionId: string, source: AgUiSource): void {
  const store = readStore();
  const record: StoredRunSourceRecord = { source, endpoint: getAgUiEndpoint() };
  store[sessionId] = record;
  writeStore(store);
}

/** 会话实际数据源：无可用 endpoint 强制 mock；记录与当前 endpoint 匹配时优先记录，否则回退当前配置。 */
export function effectiveRunSource(sessionId: string): AgUiSource {
  const current = aguiSource();
  if (current === 'mock') return 'mock';
  return storedRunSource(sessionId) ?? current;
}
