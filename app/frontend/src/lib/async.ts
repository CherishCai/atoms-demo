/**
 * 通用异步工具：统一取消错误构造/判定、可取消竞速，以及从 AG-UI 端点推导后端基址，
 * 避免 config / remoteData / auth / sandboxClient / SettingsPage 各自重复实现。
 */

/** 构造统一的取消错误（DOMException AbortError；环境缺少 DOMException 时回退普通 Error）。 */
export function createAbortError(): Error {
  if (typeof DOMException !== 'undefined') return new DOMException('Aborted', 'AbortError');
  const err = new Error('Aborted');
  err.name = 'AbortError';
  return err;
}

/** 判断错误是否为取消 / abort 错误。 */
export function isAbortError(err: unknown): boolean {
  return (
    (typeof DOMException !== 'undefined' && err instanceof DOMException && err.name === 'AbortError') ||
    (err instanceof Error && err.name === 'AbortError')
  );
}

/** 让 promise 与取消信号竞速，确保读取响应头/响应体阶段也能被取消信号中断。 */
export function raceWithAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(createAbortError());
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const cleanup = () => signal.removeEventListener('abort', onAbort);
    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(createAbortError());
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(value);
      },
      (err) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      },
    );
  });
}

/**
 * 从 AG-UI 端点推导后端 API 基址（仅去掉 `/ag-ui` 后缀与尾部斜杠）：
 * 例如 `http://127.0.0.1:8080/api/ag-ui` → `http://127.0.0.1:8080/api`。
 * 供 sandboxClient / sandboxPreview / auth 在基址后直接拼接 `/sessions/...` 或 `/auth/...` 使用。
 */
export function apiBaseFromEndpoint(endpoint: string): string {
  return endpoint.replace(/\/ag-ui\/?$/i, '').replace(/\/+$/, '');
}

/**
 * 从 AG-UI 端点或后端地址推导后端根地址（去掉 `/ag-ui`、`/api` 后缀与尾部斜杠）：
 * 例如 `http://127.0.0.1:8080/api/ag-ui` → `http://127.0.0.1:8080`。
 * 供 remoteData / SettingsPage 在根地址后统一拼接 `/api` 使用。
 */
export function backendRootFromEndpoint(endpoint: string): string {
  return apiBaseFromEndpoint(endpoint).replace(/\/api\/?$/i, '').replace(/\/+$/, '');
}
