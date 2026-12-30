import { useCallback, useEffect, useRef, useState } from 'react';

export interface UseRemoteQueryOptions<T> {
  /** 是否发起请求；为 false 时清空数据 / 加载态 / 错误。 */
  enabled: boolean;
  fetcher: () => Promise<T>;
  /** 错误消息格式化；默认取 Error.message。 */
  formatError?: (err: unknown) => string;
  /** 失败是否静默（不写入 error，由页面展示空态）。 */
  silentError?: boolean;
  /** 重新请求时是否先清空旧数据（默认保留，便于刷新时避免内容闪烁）。 */
  clearOnReload?: boolean;
  /** 除 refresh 外触发重新请求的依赖（长度需在组件生命周期内保持稳定）。 */
  deps?: readonly unknown[];
}

export interface UseRemoteQueryResult<T> {
  data: T | null;
  loading: boolean;
  error: string | null;
  refresh: () => void;
}

function defaultFormatError(err: unknown): string {
  if (err instanceof Error && err.message) return err.message;
  return '未知错误';
}

/**
 * 远端只读查询模板：统一 loading / error / refresh 状态，并用递增 generation + cancelled 标记
 * 丢弃过期响应（筛选切换、重复展开 / 收起、卸载后到达的结果）。
 */
export function useRemoteQuery<T>({
  enabled,
  fetcher,
  formatError,
  silentError = false,
  clearOnReload = false,
  deps = [],
}: UseRemoteQueryOptions<T>): UseRemoteQueryResult<T> {
  const fetcherRef = useRef(fetcher);
  fetcherRef.current = fetcher;
  const formatErrorRef = useRef(formatError);
  formatErrorRef.current = formatError;
  const generationRef = useRef(0);
  const [data, setData] = useState<T | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [reloadToken, setReloadToken] = useState(0);

  useEffect(() => {
    const generation = ++generationRef.current;
    if (!enabled) {
      setData(null);
      setLoading(false);
      setError(null);
      return;
    }
    let cancelled = false;
    const isCurrent = () => !cancelled && generationRef.current === generation;
    if (clearOnReload) setData(null);
    setLoading(true);
    setError(null);
    fetcherRef
      .current()
      .then((value) => {
        if (isCurrent()) setData(value);
      })
      .catch((err: unknown) => {
        if (!isCurrent()) return;
        setData(null);
        if (!silentError) {
          const format = formatErrorRef.current ?? defaultFormatError;
          setError(format(err));
        }
      })
      .finally(() => {
        if (isCurrent()) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
    // deps 由调用方传入固定长度的依赖列表；此处展开以在任一依赖变化时重新请求。
    // oxlint-disable-next-line react/exhaustive-deps
  }, [enabled, reloadToken, clearOnReload, ...deps]);

  const refresh = useCallback(() => setReloadToken((value) => value + 1), []);

  return { data, loading, error, refresh };
}
