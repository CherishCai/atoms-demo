import { useEffect, useRef, useState } from 'react';
import { AlertTriangle, Bot, Loader2, RotateCcw, Save } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Textarea } from '@/components/ui/textarea';
import { toast } from '@/components/ui/sonner';
import { getAuthToken } from '@/lib/authToken';
import {
  isRemoteDataEnabled,
  listAgentPrompts,
  remoteApiBase,
  remoteErrorMessage,
  resetAgentPrompt,
  updateAgentPrompt,
  type AgentPromptEntry,
} from '@/lib/remoteData';
import { cn } from '@/lib/utils';

const MAX_PROMPT_CHARS = 8000;
type BusyKind = 'save' | 'reset';

/** 按 Unicode 字符（码点）截断，与后端长度上限口径一致（避免 emoji 被 UTF-16 码元提前截断）。 */
function clampPrompt(value: string): string {
  if (value.length <= MAX_PROMPT_CHARS) return value;
  const chars = Array.from(value);
  return chars.length > MAX_PROMPT_CHARS ? chars.slice(0, MAX_PROMPT_CHARS).join('') : value;
}

export function AgentPromptsSection() {
  const remoteEnabled = isRemoteDataEnabled();
  const apiBase = remoteApiBase();
  const authToken = getAuthToken();

  const requestGenRef = useRef(0);
  const [prompts, setPrompts] = useState<AgentPromptEntry[]>([]);
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [reloadToken, setReloadToken] = useState(0);
  const [busy, setBusy] = useState<Record<string, BusyKind>>({});
  const [actionError, setActionError] = useState<{ id: string; message: string } | null>(null);

  useEffect(() => {
    const generation = ++requestGenRef.current;
    setBusy({});
    if (!remoteEnabled || !apiBase) {
      setPrompts([]);
      setDrafts({});
      setLoading(false);
      setLoadError(null);
      setActionError(null);
      return;
    }
    let cancelled = false;
    const isCurrent = () => !cancelled && requestGenRef.current === generation;
    setLoading(true);
    setLoadError(null);
    setActionError(null);
    listAgentPrompts()
      .then((list) => {
        if (!isCurrent()) return;
        setPrompts(list);
        setDrafts(Object.fromEntries(list.map((item) => [item.id, item.prompt])));
      })
      .catch((err: unknown) => {
        if (!isCurrent()) return;
        setPrompts([]);
        setDrafts({});
        setLoadError(remoteErrorMessage(err));
      })
      .finally(() => {
        if (isCurrent()) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [remoteEnabled, apiBase, authToken, reloadToken]);

  const handleSave = async (entry: AgentPromptEntry) => {
    const draft = (drafts[entry.id] ?? entry.prompt).trim();
    if (!draft) {
      setActionError({ id: entry.id, message: '系统提示词不能为空' });
      return;
    }
    const generation = requestGenRef.current;
    setBusy((prev) => ({ ...prev, [entry.id]: 'save' }));
    setActionError(null);
    try {
      const updated = await updateAgentPrompt(entry.id, draft);
      if (requestGenRef.current !== generation) return;
      setPrompts((prev) => prev.map((item) => (item.id === updated.id ? updated : item)));
      setDrafts((prev) => ({ ...prev, [entry.id]: updated.prompt }));
      toast(updated.customized ? 'Agent 系统提示词已保存' : '已恢复默认系统提示词', {
        description: updated.customized
          ? `「${updated.name}」后续模型调用将使用新提示词`
          : `「${updated.name}」已使用内置默认提示词`,
      });
    } catch (err) {
      if (requestGenRef.current !== generation) return;
      const message = remoteErrorMessage(err);
      setActionError({ id: entry.id, message });
      toast('保存失败', { description: message });
    } finally {
      if (requestGenRef.current === generation) {
        setBusy((prev) => {
          if (prev[entry.id] !== 'save') return prev;
          const next = { ...prev };
          delete next[entry.id];
          return next;
        });
      }
    }
  };

  const handleReset = async (entry: AgentPromptEntry) => {
    const draft = drafts[entry.id] ?? entry.prompt;
    const dirty = draft.trim() !== entry.prompt.trim();
    if (dirty) {
      const message = `「${entry.name}」有未保存的修改，恢复默认将丢弃当前草稿并恢复为内置默认提示词，确定继续吗？`;
      if (typeof window === 'undefined' || !window.confirm(message)) return;
    }
    const generation = requestGenRef.current;
    setBusy((prev) => ({ ...prev, [entry.id]: 'reset' }));
    setActionError(null);
    try {
      const reset = await resetAgentPrompt(entry.id);
      if (requestGenRef.current !== generation) return;
      setPrompts((prev) => prev.map((item) => (item.id === reset.id ? reset : item)));
      setDrafts((prev) => ({ ...prev, [entry.id]: reset.prompt }));
      toast('已恢复默认系统提示词', {
        description: `「${reset.name}」已恢复内置默认提示词`,
      });
    } catch (err) {
      if (requestGenRef.current !== generation) return;
      const message = remoteErrorMessage(err);
      setActionError({ id: entry.id, message });
      toast('恢复默认失败', { description: message });
    } finally {
      if (requestGenRef.current === generation) {
        setBusy((prev) => {
          if (prev[entry.id] !== 'reset') return prev;
          const next = { ...prev };
          delete next[entry.id];
          return next;
        });
      }
    }
  };

  return (
    <section
      className="mt-4 rounded-2xl border border-line bg-surface p-5"
      aria-labelledby="agent-prompts-heading"
      data-testid="agent-prompts-section"
    >
      <div className="flex items-center gap-2">
        <span
          className="flex h-8 w-8 items-center justify-center rounded-xl bg-brand-soft text-brand"
          aria-hidden
        >
          <Bot className="h-4 w-4" />
        </span>
        <h2 id="agent-prompts-heading" className="text-[16px] font-bold text-ink">
          Agent 系统提示词
        </h2>
      </div>
      <p className="mt-2 text-[12.5px] leading-relaxed text-ink-muted">
        自定义主控调度、调研、写作、编码、评审 5 个角色在真实模型模式下使用的系统提示词。保存后后续模型调用立即生效，
        「恢复默认」可还原内置提示词。
      </p>

      {!remoteEnabled ? (
        <p
          data-testid="agent-prompts-local-hint"
          className="mt-4 rounded-xl border border-line bg-canvas px-3.5 py-2.5 text-[12.5px] leading-relaxed text-ink-muted"
        >
          当前为本地演示模式，Agent 系统提示词保存在后端。请先在上方「后端连接」填写并保存后端地址，再返回这里修改。
        </p>
      ) : loading ? (
        <div
          data-testid="agent-prompts-loading"
          className="mt-4 flex items-center gap-2 text-[13px] text-ink-muted"
        >
          <Loader2 className="h-4 w-4 animate-spin" aria-hidden />
          正在加载 Agent 系统提示词…
        </div>
      ) : loadError ? (
        <div
          role="alert"
          className="mt-4 rounded-xl border border-destructive/30 bg-destructive/[0.05] px-3.5 py-3"
        >
          <p className="flex items-start gap-2 text-[13px] font-medium text-destructive">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden />
            <span className="min-w-0 break-all">加载 Agent 系统提示词失败：{loadError}</span>
          </p>
          <Button
            type="button"
            variant="outline"
            onClick={() => setReloadToken((n) => n + 1)}
            className="mt-3 h-8 rounded-full border-line !bg-transparent px-3.5 text-[12.5px] font-semibold text-ink hover:!bg-secondary"
          >
            重新加载
          </Button>
        </div>
      ) : (
        <div className="mt-4 space-y-3">
          {prompts.map((entry) => {
            const draft = drafts[entry.id] ?? entry.prompt;
            const dirty = draft.trim() !== entry.prompt.trim();
            const empty = draft.trim() === '';
            const entryBusy = busy[entry.id];
            const fieldId = `agent-prompt-${entry.id}`;
            const errorId = `${fieldId}-error`;
            const validationMessage = empty
              ? '系统提示词不能为空'
              : actionError?.id === entry.id
                ? actionError.message
                : null;
            return (
              <div
                key={entry.id}
                data-testid={`agent-prompt-${entry.id}`}
                className="rounded-xl border border-line bg-canvas p-4"
              >
                <div className="flex flex-wrap items-center gap-2">
                  <h3 className="text-[14px] font-bold text-ink">{entry.name}</h3>
                  <span className="text-[12px] text-ink-muted">{entry.role}</span>
                  <span
                    data-testid={`agent-prompt-status-${entry.id}`}
                    className={cn(
                      'ml-auto rounded-full px-2.5 py-0.5 text-[11.5px] font-semibold',
                      entry.customized ? 'bg-run/10 text-run' : 'bg-secondary text-ink-muted',
                    )}
                  >
                    {entry.customized ? '已自定义' : '默认'}
                  </span>
                  {dirty && (
                    <span className="rounded-full bg-run/10 px-2.5 py-0.5 text-[11.5px] font-semibold text-run">
                      有未保存的修改
                    </span>
                  )}
                </div>
                {entry.description && (
                  <p className="mt-1 text-[12px] leading-relaxed text-ink-muted">
                    {entry.description}
                  </p>
                )}
                <Textarea
                  id={fieldId}
                  aria-label={`${entry.name} 系统提示词`}
                  aria-describedby={validationMessage ? errorId : undefined}
                  aria-invalid={validationMessage ? true : undefined}
                  value={draft}
                  rows={4}
                  spellCheck={false}
                  disabled={Boolean(entryBusy)}
                  onChange={(event) => {
                    const value = clampPrompt(event.target.value);
                    setDrafts((prev) => ({ ...prev, [entry.id]: value }));
                    if (actionError?.id === entry.id) setActionError(null);
                  }}
                  className="mt-3 min-h-[96px] rounded-xl border-line bg-surface font-mono-num text-[12.5px] leading-relaxed"
                />
                {validationMessage && (
                  <p
                    id={errorId}
                    role="alert"
                    className="mt-2 break-all text-[12px] font-medium text-destructive"
                  >
                    {validationMessage}
                  </p>
                )}
                <div className="mt-3 flex flex-wrap items-center gap-2">
                  <Button
                    type="button"
                    onClick={() => void handleSave(entry)}
                    disabled={!dirty || empty || Boolean(entryBusy)}
                    aria-label={`保存 ${entry.name} 系统提示词`}
                    className="h-8 rounded-full bg-ink px-3.5 text-[12.5px] font-semibold text-white hover:bg-brand"
                  >
                    {entryBusy === 'save' ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden />
                    ) : (
                      <Save className="h-3.5 w-3.5" aria-hidden />
                    )}
                    {entryBusy === 'save' ? '保存中…' : '保存'}
                  </Button>
                  <Button
                    type="button"
                    onClick={() => void handleReset(entry)}
                    disabled={Boolean(entryBusy) || (!entry.customized && !dirty)}
                    aria-label={`恢复默认 ${entry.name} 提示词`}
                    variant="ghost"
                    className="h-8 rounded-full px-3 text-[12.5px] font-semibold text-ink-muted hover:bg-secondary hover:text-ink"
                  >
                    {entryBusy === 'reset' ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden />
                    ) : (
                      <RotateCcw className="h-3.5 w-3.5" aria-hidden />
                    )}
                    {entryBusy === 'reset' ? '恢复中…' : '恢复默认'}
                  </Button>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}
