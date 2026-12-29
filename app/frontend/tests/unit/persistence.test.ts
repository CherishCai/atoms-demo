import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  IDB_NAME,
  IDB_SNAPSHOT_KEY,
  IDB_STORE,
  idbClearSnapshot,
  idbLoadSnapshot,
  idbSaveSnapshot,
  isIndexedDbAvailable,
  resetIdbConnectionCache,
} from '@/lib/persistence';
import {
  buildDegradedStateCandidates,
  consumeLoadWarning,
  decodePersistedSnapshot,
  isQuotaError,
  loadState,
  serializeWorkspaceState,
} from '@/lib/store';
import type { WorkspaceState } from '@/lib/types';
import { STORAGE_BACKUP_KEY, STORAGE_KEY } from '@/lib/store';

function rawState(overrides: Partial<WorkspaceState> = {}): WorkspaceState {
  return {
    version: 1,
    projects: [],
    sessions: [],
    messages: [],
    tasks: [],
    files: [],
    steps: [],
    queued: [],
    editor: null,
    runs: [],
    terminal: [],
    active_project_id: null,
    active_session_id: null,
    ...overrides,
  };
}

type EventHandler = ((event: unknown) => void) | null;

class FakeRequest<T = unknown> {
  result: T | undefined = undefined;
  error: Error | null = null;
  onsuccess: EventHandler = null;
  onerror: EventHandler = null;
  onupgradeneeded: EventHandler = null;
  onblocked: EventHandler = null;
}

interface FakeControl {
  data: Map<string, Map<string, Map<string, unknown>>>;
  versions: Map<string, number>;
  openCount: number;
  closedConnections: number;
  lastDb: FakeDb | null;
  failOpen: Error | null;
  openThrows: boolean;
  putError: Error | null;
  getError: Error | null;
  abortNextPut: boolean;
}

class FakeTransaction {
  error: unknown = null;
  oncomplete: EventHandler = null;
  onerror: EventHandler = null;
  onabort: EventHandler = null;

  constructor(
    private readonly storeName: string,
    private readonly control: FakeControl,
    private readonly storeMap: Map<string, unknown>,
  ) {}

  objectStore(name: string) {
    if (name !== this.storeName) throw new Error(`object store ${name} not found`);
    return {
      get: (key: string) => {
        const request = new FakeRequest<unknown>();
        queueMicrotask(() => {
          if (this.control.getError) {
            const err = this.control.getError;
            request.error = err;
            request.onerror?.({ target: request });
            this.error = err;
            this.onerror?.({ target: request });
            return;
          }
          request.result = this.storeMap.get(key);
          request.onsuccess?.({ target: request });
          queueMicrotask(() => this.oncomplete?.({ target: this }));
        });
        return request;
      },
      put: (value: unknown, key: string) => {
        const request = new FakeRequest<unknown>();
        queueMicrotask(() => {
          if (this.control.abortNextPut) {
            this.control.abortNextPut = false;
            this.error = new DOMException('aborted', 'AbortError');
            this.onabort?.({ target: this });
            return;
          }
          if (this.control.putError) {
            const err = this.control.putError;
            request.error = err;
            request.onerror?.({ target: request });
            this.error = err;
            this.onerror?.({ target: request });
            return;
          }
          this.storeMap.set(key, value);
          request.result = key;
          request.onsuccess?.({ target: request });
          queueMicrotask(() => this.oncomplete?.({ target: this }));
        });
        return request;
      },
      delete: (key: string) => {
        const request = new FakeRequest<unknown>();
        queueMicrotask(() => {
          this.storeMap.delete(key);
          request.result = undefined;
          request.onsuccess?.({ target: request });
          queueMicrotask(() => this.oncomplete?.({ target: this }));
        });
        return request;
      },
    };
  }
}

class FakeDb {
  readonly name: string;
  readonly version: number;
  readonly objectStoreNames: { contains: (name: string) => boolean };
  onversionchange: EventHandler = null;
  onclose: EventHandler = null;
  closed = false;

  constructor(
    name: string,
    version: number,
    private readonly storeNames: Set<string>,
    private readonly control: FakeControl,
  ) {
    this.name = name;
    this.version = version;
    this.objectStoreNames = { contains: (storeName) => storeNames.has(storeName) };
  }

  createObjectStore(storeName: string) {
    this.storeNames.add(storeName);
    let dbData = this.control.data.get(this.name);
    if (!dbData) {
      dbData = new Map();
      this.control.data.set(this.name, dbData);
    }
    if (!dbData.has(storeName)) dbData.set(storeName, new Map());
    return {};
  }

  transaction(storeName: string, _mode: IDBTransactionMode) {
    const dbData = this.control.data.get(this.name);
    const storeMap = dbData?.get(storeName);
    if (!storeMap) throw new Error(`object store ${storeName} not found`);
    return new FakeTransaction(storeName, this.control, storeMap);
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.control.closedConnections += 1;
  }
}

function createFakeIndexedDb(): { factory: IDBFactory; control: FakeControl } {
  const control: FakeControl = {
    data: new Map(),
    versions: new Map(),
    openCount: 0,
    closedConnections: 0,
    lastDb: null,
    failOpen: null,
    openThrows: false,
    putError: null,
    getError: null,
    abortNextPut: false,
  };

  const factory = {
    open(name: string, version = 1) {
      control.openCount += 1;
      if (control.openThrows) throw new Error('open threw');
      const request = new FakeRequest<FakeDb>();

      queueMicrotask(() => {
        if (control.failOpen) {
          request.error = control.failOpen;
          request.onerror?.({ target: request });
          return;
        }
        const previousVersion = control.versions.get(name) ?? 0;
        let dbData = control.data.get(name);
        if (!dbData) {
          dbData = new Map();
          control.data.set(name, dbData);
        }
        const storeNames = new Set(dbData.keys());
        const db = new FakeDb(name, version, storeNames, control);
        control.lastDb = db;
        request.result = db;

        if (version > previousVersion) {
          control.versions.set(name, version);
          request.onupgradeneeded?.({ target: request });
        }
        request.onsuccess?.({ target: request });
      });

      return request;
    },
  };

  return { factory: factory as unknown as IDBFactory, control };
}

describe('persistence (IndexedDB)', () => {
  afterEach(() => {
    resetIdbConnectionCache();
    vi.unstubAllGlobals();
  });

  it('reports availability based on indexedDB factory', () => {
    vi.stubGlobal('indexedDB', undefined);
    expect(isIndexedDbAvailable()).toBe(false);

    const { factory } = createFakeIndexedDb();
    vi.stubGlobal('indexedDB', factory);
    expect(isIndexedDbAvailable()).toBe(true);
  });

  it('round-trips a snapshot through save, load and clear while reusing one connection', async () => {
    const { factory, control } = createFakeIndexedDb();
    vi.stubGlobal('indexedDB', factory);

    expect(await idbLoadSnapshot()).toBeNull();

    await idbSaveSnapshot('{"hello":"world"}');
    expect(await idbLoadSnapshot()).toBe('{"hello":"world"}');

    // 覆盖写入。
    await idbSaveSnapshot('{"hello":"again"}');
    expect(await idbLoadSnapshot()).toBe('{"hello":"again"}');

    await idbClearSnapshot();
    expect(await idbLoadSnapshot()).toBeNull();

    // 整个生命周期只打开一次连接，且操作期间不关闭连接。
    expect(control.openCount).toBe(1);
    expect(control.closedConnections).toBe(0);
    // 使用约定的库名与 store/key。
    expect(control.data.has(IDB_NAME)).toBe(true);
    expect(control.data.get(IDB_NAME)?.has(IDB_STORE)).toBe(true);
    expect(IDB_SNAPSHOT_KEY).toBe('main');

    resetIdbConnectionCache();
    expect(control.closedConnections).toBe(1);
  });

  it('returns null and does not throw when IndexedDB is unavailable', async () => {
    vi.stubGlobal('indexedDB', undefined);

    expect(await idbLoadSnapshot()).toBeNull();
    await expect(idbClearSnapshot()).resolves.toBeUndefined();
    await expect(idbSaveSnapshot('x')).rejects.toThrow();
  });

  it('returns null safely when opening or reading fails', async () => {
    const { factory, control } = createFakeIndexedDb();
    vi.stubGlobal('indexedDB', factory);

    control.failOpen = new Error('open failed');
    expect(await idbLoadSnapshot()).toBeNull();
    // clear 容忍打开失败。
    await expect(idbClearSnapshot()).resolves.toBeUndefined();

    control.failOpen = null;
    control.openThrows = true;
    expect(await idbLoadSnapshot()).toBeNull();
    await expect(idbClearSnapshot()).resolves.toBeUndefined();

    control.openThrows = false;
    await idbSaveSnapshot('value');
    control.getError = new Error('read failed');
    expect(await idbLoadSnapshot()).toBeNull();
  });

  it('rejects with clear errors when open, write or transaction fails', async () => {
    const { factory, control } = createFakeIndexedDb();
    vi.stubGlobal('indexedDB', factory);

    control.failOpen = new Error('open failed');
    await expect(idbSaveSnapshot('x')).rejects.toThrow('open failed');
    control.failOpen = null;

    const quota = new DOMException('quota exceeded', 'QuotaExceededError');
    control.putError = quota;
    await expect(idbSaveSnapshot('x')).rejects.toMatchObject({ name: 'QuotaExceededError' });
    try {
      await idbSaveSnapshot('x');
    } catch (err) {
      expect(isQuotaError(err)).toBe(true);
    }
    control.putError = null;

    control.abortNextPut = true;
    await expect(idbSaveSnapshot('x')).rejects.toMatchObject({ name: 'AbortError' });

    // 打开失败不缓存连接；后续写入复用同一个缓存连接。
    expect(control.openCount).toBe(2);
    expect(control.closedConnections).toBe(0);
  });

  it('retries opening after a failed open once the backend recovers', async () => {
    const { factory, control } = createFakeIndexedDb();
    vi.stubGlobal('indexedDB', factory);

    control.failOpen = new Error('open failed');
    await expect(idbSaveSnapshot('x')).rejects.toThrow('open failed');
    control.failOpen = null;

    await expect(idbSaveSnapshot('x')).resolves.toBeUndefined();
    await expect(idbSaveSnapshot('y')).resolves.toBeUndefined();
    expect(await idbLoadSnapshot()).toBe('y');
    // 失败打开的尝试不计入成功缓存；恢复后只再打开一次并复用。
    expect(control.openCount).toBe(2);
  });

  it('clear is idempotent when nothing is stored', async () => {
    const { factory, control } = createFakeIndexedDb();
    vi.stubGlobal('indexedDB', factory);

    await expect(idbClearSnapshot()).resolves.toBeUndefined();
    await expect(idbClearSnapshot()).resolves.toBeUndefined();
    expect(control.openCount).toBe(1);
    expect(control.closedConnections).toBe(0);
  });

  it('closes the cached connection on versionchange and reopens on the next operation', async () => {
    const { factory, control } = createFakeIndexedDb();
    vi.stubGlobal('indexedDB', factory);

    await idbSaveSnapshot('value');
    const db = control.lastDb;
    // 缓存连接持续复用，save 后不关闭。
    expect(db?.closed).toBe(false);
    expect(control.openCount).toBe(1);

    db?.onversionchange?.({});
    expect(db?.closed).toBe(true);

    expect(await idbLoadSnapshot()).toBe('value');
    expect(control.openCount).toBe(2);
    expect(control.lastDb?.closed).toBe(false);
  });

  it('drops the cached connection when the database fires close', async () => {
    const { factory, control } = createFakeIndexedDb();
    vi.stubGlobal('indexedDB', factory);

    await idbSaveSnapshot('value');
    const db = control.lastDb;
    db?.onclose?.({});
    await idbSaveSnapshot('next');
    expect(control.openCount).toBe(2);
    expect(await idbLoadSnapshot()).toBe('next');
  });
});

describe('store pure persistence helpers', () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  it('serializes messages once and decodes them back', () => {
    const state = rawState({
      active_session_id: 'ses_seg',
      messages: [
        {
          id: 'm_seg',
          session_id: 'ses_1',
          seq: 1,
          role: 'agent',
          content: '完整正文',
          status: 'done',
          created_at: '2026-01-01T00:00:00.000Z',
          segments: [{ id: 'm_seg:message:0', type: 'message', content: '完整正文' }],
        },
      ],
    });

    const raw = serializeWorkspaceState(state);
    expect(raw.match(/"完整正文"/g) ?? []).toHaveLength(1);

    const decoded = decodePersistedSnapshot(raw);
    expect(decoded.issue).toBeNull();
    expect(decoded.state?.active_session_id).toBe('ses_seg');
    expect(decoded.state?.messages[0].content).toBe('完整正文');
  });

  it('normalizes interrupted state through decodePersistedSnapshot', () => {
    const ts = '2026-01-01T00:00:00.000Z';
    const raw = JSON.stringify(
      rawState({
        sessions: [
          {
            id: 'ses_1',
            project_id: 'prj_1',
            title: 't',
            status: 'running',
            created_at: ts,
            updated_at: ts,
          },
        ],
        messages: [
          {
            id: 'm1',
            session_id: 'ses_1',
            seq: 1,
            role: 'agent',
            content: 'partial',
            status: 'streaming',
            created_at: ts,
          },
        ],
      }),
    );

    const decoded = decodePersistedSnapshot(raw);
    expect(decoded.issue).toBeNull();
    expect(decoded.state?.sessions[0].status).toBe('idle');
    expect(decoded.state?.messages[0].status).toBe('done');
  });

  it('returns parse issues for corrupted JSON without touching localStorage or warnings', () => {
    // 先正常 load 一次，确保模块级告警为空。
    expect(loadState().sessions[0].id).toBe('ses_demo');
    expect(consumeLoadWarning()).toBeNull();

    const raw = '{not json';
    const decoded = decodePersistedSnapshot(raw);
    expect(decoded.state).toBeNull();
    expect(decoded.issue).toMatchObject({ kind: 'parse', backupSaved: false });
    expect(window.localStorage.getItem(STORAGE_KEY)).toBeNull();
    expect(window.localStorage.getItem(STORAGE_BACKUP_KEY)).toBeNull();
    expect(consumeLoadWarning()).toBeNull();
  });

  it('returns invalid issues for structurally invalid snapshots', () => {
    const decodedVersion = decodePersistedSnapshot(
      JSON.stringify({ ...rawState(), version: 2 }),
    );
    expect(decodedVersion.state).toBeNull();
    expect(decodedVersion.issue).toMatchObject({ kind: 'invalid', backupSaved: false });

    const decodedSessions = decodePersistedSnapshot(
      JSON.stringify({ ...rawState(), sessions: 'nope' }),
    );
    expect(decodedSessions.state).toBeNull();
    expect(decodedSessions.issue).toMatchObject({ kind: 'invalid', backupSaved: false });

    expect(window.localStorage.getItem(STORAGE_BACKUP_KEY)).toBeNull();
    expect(consumeLoadWarning()).toBeNull();
  });

  it('builds degraded candidates ordered from dropping file versions to trimming old data', () => {
    const state = rawState({
      active_session_id: 'ses_keep',
      file_versions: [
        {
          id: 'filv_1',
          file_id: 'fil_1',
          session_id: 'ses_1',
          version: 1,
          content: 'v'.repeat(400),
          size_bytes: 400,
          source: 'model',
          summary: '版本',
          created_at: '2026-01-01T00:00:00.000Z',
        },
      ],
      terminal: Array.from({ length: 200 }, (_, index) => ({
        id: `term_${index}`,
        stream: 'stdout' as const,
        text: `line-${index}`,
        open: false,
      })),
      runs: [
        {
          id: 'run_long',
          session_id: 'ses_1',
          command: 'echo',
          status: 'success' as const,
          output: 'o'.repeat(6000),
          runtime: 'podman',
          created_at: '2026-01-01T00:00:00.000Z',
        },
      ],
    });

    const candidates = buildDegradedStateCandidates(state);
    expect(candidates).toHaveLength(2);
    expect(candidates[0].file_versions).toEqual([]);
    expect(candidates[0].terminal).toHaveLength(200);
    expect(candidates[1].file_versions).toEqual([]);
    expect(candidates[1].terminal).toHaveLength(80);
    expect(candidates[1].terminal?.[0]?.id).toBe('term_120');
    expect(candidates[1].runs?.[0]?.output).toHaveLength(4000);
    // 不修改输入对象。
    expect(state.file_versions).toHaveLength(1);
    expect(state.terminal).toHaveLength(200);
  });

  it('returns only applicable degraded candidates', () => {
    expect(buildDegradedStateCandidates(rawState())).toEqual([]);

    const onlyLongTerminal = rawState({
      terminal: Array.from({ length: 100 }, (_, index) => ({
        id: `term_${index}`,
        stream: 'stdout' as const,
        text: 'x',
        open: false,
      })),
    });
    const terminalCandidates = buildDegradedStateCandidates(onlyLongTerminal);
    expect(terminalCandidates).toHaveLength(1);
    expect(terminalCandidates[0].terminal).toHaveLength(80);

    const onlyVersions = rawState({
      file_versions: [
        {
          id: 'filv_1',
          file_id: 'fil_1',
          session_id: 'ses_1',
          version: 1,
          content: 'v',
          size_bytes: 1,
          source: 'model',
          summary: '版本',
          created_at: '2026-01-01T00:00:00.000Z',
        },
      ],
    });
    const versionCandidates = buildDegradedStateCandidates(onlyVersions);
    expect(versionCandidates).toHaveLength(1);
    expect(versionCandidates[0].file_versions).toEqual([]);
  });

  it('detects quota errors', () => {
    expect(isQuotaError(new DOMException('quota exceeded', 'QuotaExceededError'))).toBe(true);
    expect(isQuotaError({ name: 'NS_ERROR_DOM_QUOTA_REACHED' })).toBe(true);
    expect(isQuotaError({ code: 22 })).toBe(true);
    expect(isQuotaError({ code: 1014 })).toBe(true);
    expect(isQuotaError(new Error('quota exceeded'))).toBe(true);
    expect(isQuotaError(new Error('disk full? no'))).toBe(false);
    expect(isQuotaError('quota')).toBe(false);
  });
});
