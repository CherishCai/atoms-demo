import { useEffect, useRef, useState, type FormEvent } from 'react';
import { FileText, Loader2, MessageSquare, Search, X } from 'lucide-react';
import { useModalFocus } from '@/hooks/useModalFocus';
import {
  isRemoteDataEnabled,
  searchWorkspace,
} from '@/lib/remoteData';
import { remoteErrorDisplayMessage } from '@/lib/remoteErrorPolicy';
import { searchLocalWorkspace } from '@/lib/localSearch';
import { useWorkspaceState } from '@/lib/workspace';
import type { SearchResponse, WorkspaceState } from '@/lib/types';

/**
 * 本地演示模式按需订阅工作区状态并写入 ref：远端模式下不挂载，避免流式 token 期间整层重渲染。
 */
function LocalSearchStateBridge({
  stateRef,
}: {
  stateRef: { current: WorkspaceState | null };
}) {
  const state = useWorkspaceState();
  stateRef.current = state;
  return null;
}

interface SearchDialogProps {
  onClose: () => void;
  /** 点击搜索结果后跳转到对应会话。 */
  onSelectSession: (sessionId: string) => void;
}

const ROLE_LABEL: Record<string, string> = {
  user: '用户',
  agent: 'Agent',
  system: '系统',
};

/**
 * 全局搜索弹层：调用 `/api/search` 跨会话检索消息与工作区文件正文，展示会话标题、
 * 角色 / 路径与命中片段；点击结果跳转到对应会话。
 */
export function SearchDialog({ onClose, onSelectSession }: SearchDialogProps) {
  const [query, setQuery] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<SearchResponse | null>(null);
  const localStateRef = useRef<WorkspaceState | null>(null);
  const localMode = !isRemoteDataEnabled();
  const inputRef = useRef<HTMLInputElement>(null);
  const requestGenRef = useRef(0);
  useEffect(
    () => () => {
      requestGenRef.current += 1;
    },
    [],
  );
  const containerRef = useModalFocus<HTMLDivElement>({
    open: true,
    onClose,
    initialFocusRef: inputRef,
  });

  const submit = async (event?: FormEvent) => {
    event?.preventDefault();
    const clean = query.trim();
    if (!clean) return;
    // latest-wins：允许加载期间提交新关键词，旧请求结果按 generation 丢弃。
    const generation = ++requestGenRef.current;
    setLoading(true);
    setResult(null);
    setError(null);
    if (!isRemoteDataEnabled()) {
      // 本地演示模式：直接检索当前工作区状态中的消息正文与文件正文。
      const snapshot = localStateRef.current;
      const data = snapshot
        ? searchLocalWorkspace(snapshot, clean, 10)
        : { query: clean, messages: [], files: [] };
      if (requestGenRef.current !== generation) return;
      setResult(data);
      setLoading(false);
      return;
    }
    try {
      const data = await searchWorkspace(clean, 10);
      if (requestGenRef.current !== generation) return;
      setResult(data);
    } catch (err) {
      if (requestGenRef.current !== generation) return;
      setResult(null);
      setError(remoteErrorDisplayMessage(err));
    } finally {
      if (requestGenRef.current === generation) setLoading(false);
    }
  };

  const messages = result?.messages ?? [];
  const files = result?.files ?? [];
  const noHits = !!result && messages.length === 0 && files.length === 0;

  return (
    <div
      ref={containerRef}
      tabIndex={-1}
      className="fixed inset-0 z-[75] flex items-start justify-center bg-black/45 p-4 pt-[12vh]"
      data-mode={localMode ? 'local' : 'remote'}
      role="dialog"
      aria-modal="true"
      aria-label="全局搜索"
      data-testid="global-search-dialog"
    >
      {localMode && <LocalSearchStateBridge stateRef={localStateRef} />}
      <div className="flex max-h-[74vh] w-full max-w-xl flex-col overflow-hidden rounded-2xl border border-line bg-surface shadow-2xl">
        <div className="flex items-center gap-2 border-b border-line px-4 py-3">
          <Search className="h-4 w-4 shrink-0 text-ink-muted" aria-hidden />
          <form onSubmit={(e) => void submit(e)} className="flex min-w-0 flex-1 items-center gap-2">
            <input
              ref={inputRef}
              value={query}
              onChange={(e) => {
                setQuery(e.target.value);
                // 关键词变化立即作废进行中的请求并清空旧结果 / 错误，避免旧结果展示在新 query 下。
                requestGenRef.current += 1;
                setLoading(false);
                setResult(null);
                setError(null);
              }}
              placeholder="搜索消息与文件内容…"
              aria-label="全局搜索关键词"
              maxLength={200}
              className="h-9 min-w-0 flex-1 rounded-lg border border-line bg-canvas px-3 text-[13px] text-ink outline-none focus:border-ink/30"
            />
            <button
              type="submit"
              disabled={!query.trim()}
              className="inline-flex h-8 shrink-0 items-center rounded-lg bg-ink px-3 text-[12.5px] font-semibold text-white transition-colors hover:bg-brand disabled:opacity-40"
            >
              {loading ? '搜索中…' : '搜索'}
            </button>
          </form>
          <button
            type="button"
            onClick={onClose}
            aria-label="关闭全局搜索"
            className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-ink-muted transition-colors hover:bg-secondary hover:text-ink"
          >
            <X className="h-4 w-4" aria-hidden />
          </button>
        </div>

        <div className="scroll-thin min-h-0 flex-1 overflow-auto px-4 py-3">
          {error && (
            <p
              role="alert"
              data-testid="search-error"
              className="rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2 text-[12.5px] text-destructive"
            >
              {error}
            </p>
          )}

          {loading && (
            <p className="flex items-center gap-2 py-6 text-[12.5px] text-ink-muted">
              <Loader2 className="h-4 w-4 animate-spin" aria-hidden />
              正在搜索…
            </p>
          )}

          {!loading && !error && !result && (
            <p className="py-6 text-center text-[12.5px] text-ink-muted">
              输入关键词，搜索所有会话的消息与工作区文件正文。
            </p>
          )}

          {!loading && !error && noHits && (
            <p className="py-6 text-center text-[12.5px] text-ink-muted">
              没有找到匹配「{result?.query ?? query.trim()}」的消息或文件。
            </p>
          )}

          {!loading && !error && result && !noHits && (
            <div className="space-y-4">
              {messages.length > 0 && (
                <section aria-label="消息搜索结果" data-testid="search-message-results">
                  <h3 className="text-[12px] font-semibold text-ink-muted">
                    消息（{messages.length}）
                  </h3>
                  <ul className="mt-1.5 space-y-1.5">
                    {messages.map((hit) => (
                      <li key={`${hit.session_id}-${hit.message_id}`}>
                        <button
                          type="button"
                          onClick={() => onSelectSession(hit.session_id)}
                          aria-label={`打开会话 ${hit.session_title} 的消息结果`}
                          className="w-full rounded-xl border border-line bg-canvas px-3 py-2 text-left transition-colors hover:border-ink/20 hover:bg-secondary/60"
                        >
                          <span className="flex flex-wrap items-center gap-1.5 text-[12px]">
                            <MessageSquare className="h-3 w-3 shrink-0 text-brand" aria-hidden />
                            <span className="min-w-0 flex-1 truncate font-semibold text-ink">
                              {hit.session_title || hit.session_id}
                            </span>
                            <span className="rounded-full bg-secondary px-1.5 py-0.5 text-[10.5px] font-medium text-ink-muted">
                              {ROLE_LABEL[hit.role] ?? hit.role}
                            </span>
                          </span>
                          <span className="mt-1 block line-clamp-2 text-[12px] leading-relaxed text-ink-muted">
                            {hit.snippet}
                          </span>
                        </button>
                      </li>
                    ))}
                  </ul>
                </section>
              )}

              {files.length > 0 && (
                <section aria-label="文件搜索结果" data-testid="search-file-results">
                  <h3 className="text-[12px] font-semibold text-ink-muted">
                    文件（{files.length}）
                  </h3>
                  <ul className="mt-1.5 space-y-1.5">
                    {files.map((hit) => (
                      <li key={`${hit.session_id}-${hit.file_id}`}>
                        <button
                          type="button"
                          onClick={() => onSelectSession(hit.session_id)}
                          aria-label={`打开会话 ${hit.session_title} 的文件 ${hit.path}`}
                          className="w-full rounded-xl border border-line bg-canvas px-3 py-2 text-left transition-colors hover:border-ink/20 hover:bg-secondary/60"
                        >
                          <span className="flex flex-wrap items-center gap-1.5 text-[12px]">
                            <FileText className="h-3 w-3 shrink-0 text-brand" aria-hidden />
                            <span className="min-w-0 flex-1 truncate font-mono-num font-semibold text-ink">
                              {hit.path}
                            </span>
                            <span className="truncate text-[10.5px] text-ink-muted">
                              {hit.session_title || hit.session_id}
                            </span>
                          </span>
                          <span className="mt-1 block line-clamp-2 text-[12px] leading-relaxed text-ink-muted">
                            {hit.snippet}
                          </span>
                        </button>
                      </li>
                    ))}
                  </ul>
                </section>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
