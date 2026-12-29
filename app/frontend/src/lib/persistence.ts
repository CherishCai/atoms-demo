/**
 * IndexedDB 快照持久化底层封装（原生 IndexedDB，无第三方依赖）。
 * 仅负责读写单个 JSON 字符串快照；状态解码与降级策略位于 store.ts / workspace。
 */

export const IDB_NAME = 'atoms-workspace';
export const IDB_STORE = 'snapshots';
export const IDB_SNAPSHOT_KEY = 'main';
export const IDB_VERSION = 1;

/** 检测当前环境是否基本可用 IndexedDB。 */
export function isIndexedDbAvailable(): boolean {
  if (typeof indexedDB === 'undefined' || indexedDB === null) return false;
  try {
    return typeof indexedDB.open === 'function';
  } catch {
    return false;
  }
}

function toError(err: unknown, fallbackMessage: string): Error {
  if (err instanceof Error) return err;
  if (err && typeof err === 'object') {
    const candidate = err as { name?: unknown; message?: unknown };
    const message =
      typeof candidate.message === 'string' && candidate.message.length > 0
        ? candidate.message
        : fallbackMessage;
    const error = new Error(message);
    if (typeof candidate.name === 'string' && candidate.name.length > 0) {
      error.name = candidate.name;
    }
    return error;
  }
  return new Error(fallbackMessage);
}

function safeClose(db: IDBDatabase | null): void {
  if (!db) return;
  try {
    db.close();
  } catch {
    // 关闭失败不影响调用方结果。
  }
}

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (!isIndexedDbAvailable()) {
      reject(new Error('IndexedDB 不可用'));
      return;
    }
    let request: IDBOpenDBRequest;
    try {
      request = indexedDB.open(IDB_NAME, IDB_VERSION);
    } catch (err) {
      reject(toError(err, '打开 IndexedDB 失败'));
      return;
    }

    let settled = false;
    const fail = (err: unknown) => {
      if (settled) return;
      settled = true;
      reject(toError(err, '打开 IndexedDB 失败'));
    };

    request.onupgradeneeded = () => {
      try {
        const db = request.result;
        if (!db.objectStoreNames.contains(IDB_STORE)) {
          db.createObjectStore(IDB_STORE);
        }
      } catch {
        // 升级失败时由后续 error 事件统一 reject。
      }
    };
    request.onerror = () => fail(request.error);
    request.onblocked = () => fail(new Error('IndexedDB 打开被阻塞'));
    request.onsuccess = () => {
      if (settled) {
        safeClose(request.result);
        return;
      }
      settled = true;
      resolve(request.result);
    };
  });
}

/** 缓存的 IndexedDB 连接：避免每次保存都重新 open / close。 */
let cachedDb: IDBDatabase | null = null;
let openInFlight: Promise<IDBDatabase> | null = null;

/** 测试辅助：释放并丢弃缓存连接，下次读写重新打开。 */
export function resetIdbConnectionCache(): void {
  const db = cachedDb;
  cachedDb = null;
  openInFlight = null;
  safeClose(db);
}

function isInvalidStateError(err: unknown): boolean {
  return (
    (typeof DOMException !== 'undefined' &&
      err instanceof DOMException &&
      err.name === 'InvalidStateError') ||
    (err instanceof Error && err.name === 'InvalidStateError')
  );
}

/** 获取（或打开并缓存）连接；versionchange / close / 打开失败时自动失效重开。 */
function getDb(): Promise<IDBDatabase> {
  if (!isIndexedDbAvailable()) {
    resetIdbConnectionCache();
    return Promise.reject(new Error('IndexedDB 不可用'));
  }
  if (cachedDb) return Promise.resolve(cachedDb);
  if (openInFlight) return openInFlight;
  let tracked: Promise<IDBDatabase>;
  const opened = openDb().then((db) => {
    cachedDb = db;
    // 其他标签页触发升级时主动释放连接并清空缓存，避免阻塞并防止复用失效连接。
    db.onversionchange = () => {
      if (cachedDb === db) cachedDb = null;
      safeClose(db);
    };
    db.onclose = () => {
      if (cachedDb === db) cachedDb = null;
    };
    return db;
  });
  tracked = opened.finally(() => {
    if (openInFlight === tracked) openInFlight = null;
  });
  openInFlight = tracked;
  return tracked;
}

function runTransaction<T>(
  db: IDBDatabase,
  mode: IDBTransactionMode,
  operation: (store: IDBObjectStore, fail: (err: unknown, message?: string) => void) => void,
  onComplete: () => T,
  fallbackError: string,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let tx: IDBTransaction;
    try {
      tx = db.transaction(IDB_STORE, mode);
    } catch (err) {
      reject(toError(err, fallbackError));
      return;
    }

    let settled = false;
    const done = (action: () => void) => {
      if (settled) return;
      settled = true;
      action();
    };
    const fail = (err: unknown, message = fallbackError) => {
      done(() => reject(toError(err, message)));
    };

    tx.oncomplete = () => done(() => resolve(onComplete()));
    tx.onerror = () => fail(tx.error);
    tx.onabort = () => fail(tx.error, `${fallbackError}（事务中止）`);

    try {
      const store = tx.objectStore(IDB_STORE);
      operation(store, fail);
    } catch (err) {
      fail(err);
    }
  });
}

/**
 * 读取保存的 JSON 快照。
 * 无数据、环境不可用或打开/读取失败时安全返回 null（不抛异常）。
 */
export async function idbLoadSnapshot(): Promise<string | null> {
  if (!isIndexedDbAvailable()) return null;
  let db: IDBDatabase;
  try {
    db = await getDb();
  } catch {
    return null;
  }
  try {
    let value: string | null = null;
    return await new Promise<string | null>((resolve) => {
      let tx: IDBTransaction;
      try {
        tx = db.transaction(IDB_STORE, 'readonly');
      } catch (err) {
        if (isInvalidStateError(err)) resetIdbConnectionCache();
        resolve(null);
        return;
      }

      let settled = false;
      const done = (result: string | null) => {
        if (settled) return;
        settled = true;
        resolve(result);
      };

      tx.oncomplete = () => done(value);
      tx.onerror = () => done(null);
      tx.onabort = () => done(null);

      try {
        const request = tx.objectStore(IDB_STORE).get(IDB_SNAPSHOT_KEY);
        request.onsuccess = () => {
          const result: unknown = request.result;
          value = typeof result === 'string' ? result : null;
        };
        request.onerror = () => done(null);
      } catch {
        done(null);
      }
    });
  } catch {
    return null;
  }
}

/**
 * 写入（覆盖）JSON 快照。
 * 打开、事务或请求失败时 reject 明确错误，供调用方判断配额不足并降级重试。
 */
export async function idbSaveSnapshot(serialized: string): Promise<void> {
  const db = await getDb();
  try {
    await runTransaction<void>(
      db,
      'readwrite',
      (store, fail) => {
        const request = store.put(serialized, IDB_SNAPSHOT_KEY);
        request.onerror = () => fail(request.error);
      },
      () => undefined,
      '写入 IndexedDB 失败',
    );
  } catch (err) {
    if (isInvalidStateError(err)) resetIdbConnectionCache();
    throw err;
  }
}

/**
 * 删除保存的快照 key（幂等）；环境不可用或失败时安全忽略，不抛异常。
 */
export async function idbClearSnapshot(): Promise<void> {
  if (!isIndexedDbAvailable()) return;
  let db: IDBDatabase;
  try {
    db = await getDb();
  } catch {
    return;
  }
  try {
    await new Promise<void>((resolve) => {
      let tx: IDBTransaction;
      try {
        tx = db.transaction(IDB_STORE, 'readwrite');
      } catch (err) {
        if (isInvalidStateError(err)) resetIdbConnectionCache();
        resolve();
        return;
      }

      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        resolve();
      };

      tx.oncomplete = done;
      tx.onerror = done;
      tx.onabort = done;

      try {
        const request = tx.objectStore(IDB_STORE).delete(IDB_SNAPSHOT_KEY);
        request.onerror = done;
      } catch {
        done();
      }
    });
  } catch {
    // 清理失败安全忽略。
  }
}
