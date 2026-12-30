import type { Message } from '@/lib/types';

/** 旧版聚合 key（所有会话共用一个 JSON 对象，多标签页读改写会互相覆盖）。 */
const LEGACY_AGGREGATE_KEY = 'atoms.newRunStarted.v1';
/** 每个会话独立的 key 前缀，避免多标签页并发创建会话时互相覆盖。 */
const SESSION_KEY_PREFIX = 'atoms.newRunStarted.v1:';
/** 轻量索引：记录已知会话 id 与写入时的 localStorage 长度，避免每次读写枚举全部 key。 */
const INDEX_KEY = 'atoms.newRunStarted.v1.index';
/** 标记保留时长：过期会话标记在读写时裁剪，避免 localStorage 无限增长。 */
export const NEW_RUN_MARKER_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export interface NewRunMarkerRecord {
  marker: string;
  at: number;
}

export function newRunMarkerKey(sessionId: string, message: Message): string {
  return `${sessionId}:${message.id}:${message.seq}:${message.content}`;
}

function sessionStorageKey(sessionId: string): string {
  return `${SESSION_KEY_PREFIX}${sessionId}`;
}

function getStorage(): Storage | null {
  try {
    return typeof window === 'undefined' ? null : window.localStorage;
  } catch {
    return null;
  }
}

function parseMarkerRecord(raw: string): NewRunMarkerRecord | null {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (
      parsed &&
      typeof parsed === 'object' &&
      !Array.isArray(parsed) &&
      typeof (parsed as Record<string, unknown>).marker === 'string' &&
      typeof (parsed as Record<string, unknown>).at === 'number'
    ) {
      return {
        marker: (parsed as Record<string, unknown>).marker as string,
        at: (parsed as Record<string, unknown>).at as number,
      };
    }
  } catch {
    // 兼容旧版纯字符串值。
  }
  return null;
}

interface MarkerIndex {
  sessions: Set<string>;
  /** 索引记录时的 localStorage.length；变化说明有外部写入 / 清理，需要重新扫描一次。 */
  length: number;
}

function readIndex(storage: Storage): MarkerIndex | null {
  try {
    const raw = storage.getItem(INDEX_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const sessionsRaw = (parsed as Record<string, unknown>).sessions;
    const length = (parsed as Record<string, unknown>).length;
    if (!Array.isArray(sessionsRaw) || typeof length !== 'number') return null;
    const sessions = new Set<string>();
    for (const item of sessionsRaw) {
      if (typeof item === 'string' && item.length > 0) sessions.add(item);
    }
    return { sessions, length };
  } catch {
    return null;
  }
}

function writeIndex(storage: Storage, sessions: Set<string>): void {
  try {
    const indexExists = storage.getItem(INDEX_KEY) !== null;
    const length = storage.length + (indexExists ? 0 : 1);
    storage.setItem(INDEX_KEY, JSON.stringify({ sessions: [...sessions], length }));
  } catch {
    // 索引写入失败不影响标记读写。
  }
}

/** 读取索引；索引缺失或 localStorage 长度变化（例如其它标签页 / 旧数据写入）时仅全量扫描一次。 */
function ensureIndex(storage: Storage): MarkerIndex {
  const cached = readIndex(storage);
  if (cached && cached.length === storage.length) return cached;
  const sessions = new Set<string>();
  try {
    for (let i = 0; i < storage.length; i += 1) {
      const key = storage.key(i);
      if (!key || !key.startsWith(SESSION_KEY_PREFIX)) continue;
      sessions.add(key.slice(SESSION_KEY_PREFIX.length));
    }
  } catch {
    // 存储枚举失败时沿用已收集的会话。
  }
  const index = { sessions, length: storage.length };
  writeIndex(storage, sessions);
  return index;
}

/**
 * 将旧版聚合 key 条目逐项迁移为按会话独立 key 并移除聚合 key；
 * 已存在新 key 的会话保留新值，其余会话的标记不会因迁移单个会话而丢失。
 */
function migrateLegacyAggregate(storage: Storage, now: number, index: MarkerIndex): boolean {
  let raw: string | null;
  try {
    raw = storage.getItem(LEGACY_AGGREGATE_KEY);
  } catch {
    return false;
  }
  if (raw === null) return false;
  let changed = false;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      for (const [sessionId, marker] of Object.entries(parsed as Record<string, unknown>)) {
        if (typeof marker !== 'string' || !sessionId) continue;
        const key = sessionStorageKey(sessionId);
        try {
          if (storage.getItem(key) === null) {
            const record: NewRunMarkerRecord = { marker, at: now };
            storage.setItem(key, JSON.stringify(record));
            changed = true;
          }
        } catch {
          // 单个会话迁移失败时保留聚合 key 的其余内容。
          changed = false;
        }
        index.sessions.add(sessionId);
      }
    }
  } catch {
    // 损坏的聚合值直接移除。
  }
  try {
    storage.removeItem(LEGACY_AGGREGATE_KEY);
    changed = true;
  } catch {
    // 忽略清理失败。
  }
  return changed;
}

/** 清理旧聚合 key（逐项迁移）并按索引裁剪过期的按会话标记。 */
function cleanupMarkers(storage: Storage, now: number, index: MarkerIndex): boolean {
  let changed = migrateLegacyAggregate(storage, now, index);
  for (const sessionId of [...index.sessions]) {
    const key = sessionStorageKey(sessionId);
    try {
      const raw = storage.getItem(key);
      if (raw === null) {
        index.sessions.delete(sessionId);
        changed = true;
        continue;
      }
      const record = parseMarkerRecord(raw);
      // 旧版纯字符串值无时间戳，保持兼容不主动删除。
      if (record && now - record.at > NEW_RUN_MARKER_TTL_MS) {
        storage.removeItem(key);
        index.sessions.delete(sessionId);
        changed = true;
      }
    } catch {
      // 单个 key 读取失败不影响剩余清理。
    }
  }
  return changed;
}

export function wasNewRunStarted(sessionId: string, marker: string): boolean {
  const storage = getStorage();
  if (!storage) return false;
  const now = Date.now();
  try {
    const index = ensureIndex(storage);
    const changed = cleanupMarkers(storage, now, index);
    if (changed) writeIndex(storage, index.sessions);
    const raw = storage.getItem(sessionStorageKey(sessionId));
    if (raw === null) return false;
    const record = parseMarkerRecord(raw);
    // 旧版按会话 key 直接存 marker 字符串。
    return record ? record.marker === marker : raw === marker;
  } catch {
    return false;
  }
}

export function markNewRunStarted(sessionId: string, marker: string): void {
  const storage = getStorage();
  if (!storage) return;
  const now = Date.now();
  try {
    const index = ensureIndex(storage);
    cleanupMarkers(storage, now, index);
    const record: NewRunMarkerRecord = { marker, at: now };
    storage.setItem(sessionStorageKey(sessionId), JSON.stringify(record));
    index.sessions.add(sessionId);
    writeIndex(storage, index.sessions);
  } catch {
    // 存储不可用时仅依赖本次内存 ref。
  }
}
