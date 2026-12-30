/**
 * 远端降级写队列持久化与多标签页同步。
 *
 * 队列只持久化可序列化的写操作元信息（实体 / id / 动作）与入队时间；闭包任务无法跨刷新重放，
 * 恢复条目在远端重新可用后以远端权威列表为准清理。BroadcastChannel 不可用时回退 storage 事件。
 */

/** 写队列持久化 key（带版本号）。 */
export const WRITE_QUEUE_STORAGE_KEY = 'atoms.writeQueue.v1';
/** 多标签页同步频道名。 */
export const WORKSPACE_SYNC_CHANNEL = 'atoms-workspace-sync';
/** BroadcastChannel 不可用时，远端恢复广播使用的 storage 信号 key。 */
export const WORKSPACE_SYNC_SIGNAL_KEY = 'atoms.workspaceSync.v1';
/** 当前持久化队列结构版本。 */
export const WRITE_QUEUE_VERSION = 1 as const;

export type PersistedWriteEntity = 'project' | 'session';
export type PersistedWriteOperation = 'create' | 'update' | 'delete';

export interface PersistedWriteMeta {
  entity: PersistedWriteEntity;
  id: string;
  operation: PersistedWriteOperation;
}

export interface PersistedWriteEntry {
  id: string;
  /** 入队时间（epoch ms）。 */
  createdAt: number;
  meta: PersistedWriteMeta;
}

export interface PersistedWriteQueue {
  version: typeof WRITE_QUEUE_VERSION;
  entries: PersistedWriteEntry[];
}

export type WorkspaceSyncMessage =
  | { type: 'queue_changed'; senderId: string; entries: PersistedWriteEntry[] }
  | { type: 'remote_recovered'; senderId: string; at: number };

const ENTITIES: ReadonlySet<string> = new Set(['project', 'session']);
const OPERATIONS: ReadonlySet<string> = new Set(['create', 'update', 'delete']);

function getStorage(): Storage | null {
  if (typeof window === 'undefined') return null;
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseMeta(value: unknown): PersistedWriteMeta | null {
  if (!isRecord(value)) return null;
  const { entity, id, operation } = value;
  if (typeof entity !== 'string' || !ENTITIES.has(entity)) return null;
  if (typeof id !== 'string' || id.length === 0) return null;
  if (typeof operation !== 'string' || !OPERATIONS.has(operation)) return null;
  return {
    entity: entity as PersistedWriteEntity,
    id,
    operation: operation as PersistedWriteOperation,
  };
}

function parseEntry(value: unknown): PersistedWriteEntry | null {
  if (!isRecord(value)) return null;
  const { id, createdAt, meta } = value;
  if (typeof id !== 'string' || id.length === 0) return null;
  if (typeof createdAt !== 'number' || !Number.isFinite(createdAt)) return null;
  const parsedMeta = parseMeta(meta);
  if (!parsedMeta) return null;
  return { id, createdAt, meta: parsedMeta };
}

function parseEntries(value: unknown): PersistedWriteEntry[] | null {
  if (!Array.isArray(value)) return null;
  const entries: PersistedWriteEntry[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    const entry = parseEntry(item);
    if (!entry || seen.has(entry.id)) continue;
    seen.add(entry.id);
    entries.push(entry);
  }
  return entries;
}

/** 解析持久化 JSON；结构非法 / 版本不匹配 / 损坏时返回 null。 */
function parseQueueRaw(raw: string): PersistedWriteEntry[] | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isRecord(parsed)) return null;
  if (parsed.version !== WRITE_QUEUE_VERSION) return null;
  return parseEntries(parsed.entries);
}

/** 读取持久化写队列；损坏数据安全忽略（并清理对应 key）。 */
export function loadWriteQueue(): PersistedWriteEntry[] {
  const storage = getStorage();
  if (!storage) return [];
  let raw: string | null;
  try {
    raw = storage.getItem(WRITE_QUEUE_STORAGE_KEY);
  } catch {
    return [];
  }
  if (raw === null) return [];
  const entries = parseQueueRaw(raw);
  if (entries === null) {
    try {
      storage.removeItem(WRITE_QUEUE_STORAGE_KEY);
    } catch {
      // 清理失败不影响启动。
    }
    return [];
  }
  return entries;
}

/** 写入持久化写队列；队列为空时移除 key。 */
export function saveWriteQueue(entries: PersistedWriteEntry[]): void {
  const storage = getStorage();
  if (!storage) return;
  try {
    if (entries.length === 0) {
      storage.removeItem(WRITE_QUEUE_STORAGE_KEY);
      return;
    }
    const payload: PersistedWriteQueue = {
      version: WRITE_QUEUE_VERSION,
      entries,
    };
    storage.setItem(WRITE_QUEUE_STORAGE_KEY, JSON.stringify(payload));
  } catch {
    // 存储不可用 / 配额不足时静默降级为内存队列。
  }
}

/** 清除持久化写队列。 */
export function clearWriteQueue(): void {
  const storage = getStorage();
  if (!storage) return;
  try {
    storage.removeItem(WRITE_QUEUE_STORAGE_KEY);
  } catch {
    // 忽略存储异常。
  }
}

/** 生成队列条目 id。 */
export function createWriteQueueEntryId(): string {
  const random =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID()
      : `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
  return `wq_${random}`;
}

/** 生成标签页发送者 id（避免处理自己发出的广播）。 */
export function createSyncSenderId(): string {
  return `tab_${createWriteQueueEntryId()}`;
}

function parseSyncMessage(input: unknown): WorkspaceSyncMessage | null {
  if (!isRecord(input)) return null;
  if (typeof input.senderId !== 'string' || input.senderId.length === 0) return null;
  if (input.type === 'queue_changed') {
    if (!Array.isArray(input.entries)) return null;
    const entries = parseEntries(input.entries);
    if (!entries) return null;
    // 非空但全部条目损坏：视为无效广播忽略，避免误清空其它标签页队列视图。
    if (input.entries.length > 0 && entries.length === 0) return null;
    return { type: 'queue_changed', senderId: input.senderId, entries };
  }
  if (input.type === 'remote_recovered') {
    const at = typeof input.at === 'number' && Number.isFinite(input.at) ? input.at : Date.now();
    return { type: 'remote_recovered', senderId: input.senderId, at };
  }
  return null;
}

type SyncListener = (message: WorkspaceSyncMessage) => void;
type BroadcastChannelLike = {
  onmessage: ((event: MessageEvent) => void) | null;
  postMessage: (message: unknown) => void;
  close: () => void;
  unref?: () => void;
};

const syncListeners = new Set<SyncListener>();
let broadcastChannel: BroadcastChannelLike | null = null;
let storageListener: ((event: StorageEvent) => void) | null = null;
let transportReady = false;

function getBroadcastChannelConstructor(): (new (name: string) => BroadcastChannelLike) | null {
  if (typeof globalThis === 'undefined') return null;
  const ctor = (globalThis as { BroadcastChannel?: unknown }).BroadcastChannel;
  return typeof ctor === 'function' ? (ctor as new (name: string) => BroadcastChannelLike) : null;
}

function deliverSyncMessage(message: WorkspaceSyncMessage): void {
  for (const listener of [...syncListeners]) {
    try {
      listener(message);
    } catch {
      // 单个监听器异常不影响其它标签页同步逻辑。
    }
  }
}

function ensureTransport(): void {
  if (transportReady) return;
  transportReady = true;
  const Channel = getBroadcastChannelConstructor();
  if (Channel) {
    try {
      const channel = new Channel(WORKSPACE_SYNC_CHANNEL);
      channel.onmessage = (event: MessageEvent) => {
        const message = parseSyncMessage(event.data);
        if (message) deliverSyncMessage(message);
      };
      // Node 的 BroadcastChannel 支持 unref；浏览器下为 undefined。
      channel.unref?.();
      broadcastChannel = channel;
      return;
    } catch {
      broadcastChannel = null;
    }
  }
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    storageListener = (event: StorageEvent) => {
      if (event.key === WORKSPACE_SYNC_SIGNAL_KEY && event.newValue) {
        try {
          const message = parseSyncMessage(JSON.parse(event.newValue));
          if (message) deliverSyncMessage(message);
        } catch {
          // 损坏的同步信号忽略。
        }
        return;
      }
      if (event.key === WRITE_QUEUE_STORAGE_KEY) {
        const entries = event.newValue ? parseQueueRaw(event.newValue) ?? [] : [];
        deliverSyncMessage({ type: 'queue_changed', senderId: 'storage', entries });
      }
    };
    window.addEventListener('storage', storageListener);
  }
}

function teardownTransport(): void {
  if (!transportReady) return;
  transportReady = false;
  if (broadcastChannel) {
    try {
      broadcastChannel.close();
    } catch {
      // 忽略关闭异常。
    }
    broadcastChannel = null;
  }
  if (storageListener && typeof window !== 'undefined') {
    window.removeEventListener('storage', storageListener);
    storageListener = null;
  }
}

/** 订阅其它标签页的写队列 / 远端恢复广播；返回取消订阅函数。 */
export function subscribeWorkspaceSync(listener: SyncListener): () => void {
  syncListeners.add(listener);
  ensureTransport();
  return () => {
    syncListeners.delete(listener);
    if (syncListeners.size === 0) teardownTransport();
  };
}

/** 向其它标签页广播写队列变化 / 远端恢复状态（BroadcastChannel 不可用时回退 storage 信号）。 */
export function broadcastWorkspaceSync(message: WorkspaceSyncMessage): void {
  if (typeof window === 'undefined') return;
  const Channel = getBroadcastChannelConstructor();
  if (Channel) {
    try {
      const channel = broadcastChannel ?? new Channel(WORKSPACE_SYNC_CHANNEL);
      if (!broadcastChannel) {
        channel.unref?.();
      }
      channel.postMessage(message);
      if (!broadcastChannel) {
        // 没有订阅者时创建的临时频道：延迟关闭，等待消息投递完成。
        globalThis.setTimeout(() => {
          try {
            channel.close();
          } catch {
            // 忽略关闭异常。
          }
        }, 0);
      }
      return;
    } catch {
      // BroadcastChannel 发送失败时继续走 storage 回退。
    }
  }
  const storage = getStorage();
  if (!storage) return;
  try {
    // 附带 nonce 确保值发生变化，从而触发其它标签页的 storage 事件。
    const signal = {
      ...message,
      nonce: `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
    };
    storage.setItem(WORKSPACE_SYNC_SIGNAL_KEY, JSON.stringify(signal));
  } catch {
    // 静默降级：无法广播时仅影响跨标签页同步。
  }
}

/**
 * 跨标签页写队列协调器：封装本页 / 其它标签页队列条目的合并、稳定排序、快照比较、
 * 持久化与广播；remoteSync 只负责入队 / 重放 / 状态。
 */
export class WorkspaceQueueCoordinator {
  private readonly senderId: string;
  private readonly onEntriesChanged?: (entries: PersistedWriteEntry[]) => void;
  /** 其它标签页最近一次广播的条目（按发送者分组）。 */
  private readonly remoteEntries = new Map<string, PersistedWriteEntry[]>();
  /** 最近一次已落盘 / 广播的合并快照，避免重复持久化与广播。 */
  private lastSnapshot = '[]';
  /** 由其它标签页广播触发的 resync 期间暂停持久化与广播，避免事件回环。 */
  private suspended = false;
  /** resync 期间本地队列发生变化的标记，结束后补做持久化 / 广播。 */
  private pendingSync = false;

  constructor(options: {
    senderId: string;
    onEntriesChanged?: (entries: PersistedWriteEntry[]) => void;
  }) {
    this.senderId = options.senderId;
    this.onEntriesChanged = options.onEntriesChanged;
  }

  /** 合并本页条目与其它标签页广播条目，按入队时间 / id 稳定排序并去重。 */
  merge(localEntries: PersistedWriteEntry[]): PersistedWriteEntry[] {
    const merged: PersistedWriteEntry[] = [];
    const seen = new Set<string>();
    const append = (entries: PersistedWriteEntry[]) => {
      for (const entry of entries) {
        if (seen.has(entry.id)) continue;
        seen.add(entry.id);
        merged.push(entry);
      }
    };
    append(localEntries);
    for (const entries of this.remoteEntries.values()) append(entries);
    merged.sort((a, b) =>
      a.createdAt === b.createdAt ? a.id.localeCompare(b.id) : a.createdAt - b.createdAt,
    );
    return merged;
  }

  /** 初始化恢复队列：以持久化条目为基线快照，不写 storage / 广播。 */
  hydrate(entries: PersistedWriteEntry[]): void {
    this.lastSnapshot = JSON.stringify(entries);
    this.onEntriesChanged?.(entries);
  }

  /** 本页队列变化：合并、比较快照，变化时持久化并向其它标签页广播本页条目。 */
  syncLocal(localEntries: PersistedWriteEntry[]): void {
    const merged = this.merge(localEntries);
    this.persistAndNotify(merged, JSON.stringify(merged), localEntries);
  }

  /**
   * 应用其它标签页的队列广播：更新其它标签页条目缓存、合并快照并持久化。
   * 返回是否需要触发本页远端重新同步：仅当该 sender 清空队列且本页持有其条目或处于回退态。
   */
  applyRemoteQueue(
    message: { senderId: string; entries: PersistedWriteEntry[] },
    localEntries: PersistedWriteEntry[],
    context: { inFallback: boolean },
  ): boolean {
    const { senderId, entries } = message;
    const heldSenderEntries = (this.remoteEntries.get(senderId)?.length ?? 0) > 0;
    if (senderId === 'storage') {
      const localIds = new Set(localEntries.map((entry) => entry.id));
      this.remoteEntries.clear();
      const remoteEntries = entries.filter((entry) => !localIds.has(entry.id));
      if (remoteEntries.length > 0) this.remoteEntries.set('storage', remoteEntries);
    } else if (entries.length === 0) {
      this.remoteEntries.delete(senderId);
    } else {
      this.remoteEntries.set(senderId, entries);
    }
    const merged = this.merge(localEntries);
    this.persistAndNotify(merged, JSON.stringify(merged));
    const clearedBySender = entries.length === 0;
    return clearedBySender && (heldSenderEntries || context.inFallback);
  }

  /** 进入其它标签页广播触发的 resync：期间抑制持久化 / 广播，避免事件回环。 */
  beginResync(): void {
    this.suspended = true;
  }

  /** 结束 resync：若期间本地队列有变化则补做一次合并 / 持久化 / 广播。 */
  endResync(localEntries: PersistedWriteEntry[]): void {
    this.suspended = false;
    if (!this.pendingSync) return;
    this.pendingSync = false;
    this.syncLocal(localEntries);
  }

  /**
   * 统一持久化与通知：快照未变化时跳过；resync 期间仅刷新视图并标记待补同步，
   * 不直接写 storage；传入 `localEntries` 时额外向其它标签页广播本页条目。
   */
  private persistAndNotify(
    merged: PersistedWriteEntry[],
    key: string,
    localEntries?: PersistedWriteEntry[],
  ): void {
    if (key === this.lastSnapshot) return;
    this.onEntriesChanged?.(merged);
    if (this.suspended) {
      this.pendingSync = true;
      return;
    }
    this.lastSnapshot = key;
    saveWriteQueue(merged);
    if (localEntries) {
      broadcastWorkspaceSync({
        type: 'queue_changed',
        senderId: this.senderId,
        entries: localEntries,
      });
    }
  }
}
