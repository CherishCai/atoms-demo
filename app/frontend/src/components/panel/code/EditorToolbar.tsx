import {
  ChevronRight,
  Eye,
  Hash,
  History,
  Loader2,
  Pencil,
  Save,
  Wand2,
  WrapText,
  X,
} from 'lucide-react';
import { cn } from '@/lib/utils';
import { languageLabel } from '@/lib/highlight';
import type { CodeTab } from './types';

/** Reads the numeric badge (#) shown next to the copy button: line count of the active file. */
function lineCountOf(text: string): number {
  return text ? text.split('\n').length : 0;
}

interface EditorToolbarProps {
  active: CodeTab;
  displayContent: string;
  formatted: boolean;
  wrap: boolean;
  view: 'source' | 'preview';
  historyOpen: boolean;
  showHistory: boolean;
  formattable: boolean;
  canEdit: boolean;
  editing: boolean;
  dirty: boolean;
  saving: boolean;
  saveError?: string | null;
  onStartEdit: () => void;
  onSaveEdit: () => void;
  onCancelEdit: () => void;
  onToggleHistory: () => void;
  onToggleFormat: () => void;
  onToggleWrap: () => void;
  onSelectSource: () => void;
  onSelectPreview: () => void;
}

/** Breadcrumb and editor tool row above the code body: language, line count, history, format, wrap, preview. */
export function EditorToolbar({
  active,
  displayContent,
  formatted,
  wrap,
  view,
  historyOpen,
  showHistory,
  formattable,
  canEdit,
  editing,
  dirty,
  saving,
  saveError,
  onStartEdit,
  onSaveEdit,
  onCancelEdit,
  onToggleHistory,
  onToggleFormat,
  onToggleWrap,
  onSelectSource,
  onSelectPreview,
}: EditorToolbarProps) {
  const isMarkdown = active.language === 'markdown';

  return (
    <div className="flex shrink-0 flex-wrap items-center gap-x-2 gap-y-1 border-b border-black/40 bg-[#1e1e1e] px-3 py-1.5 text-[11.5px] text-[#9d9d9d]">
      <span className="flex min-w-0 items-center gap-1 font-mono-num">
        {active.path.split('/').map((part, i, arr) => (
          <span key={`${part}-${i}`} className="flex items-center gap-1">
            <span className={cn(i === arr.length - 1 && 'text-[#dcdcdc]')}>{part}</span>
            {i < arr.length - 1 && <ChevronRight className="h-3 w-3" aria-hidden />}
          </span>
        ))}
      </span>
      <span className="rounded bg-white/[0.06] px-1.5 py-0.5 text-[10.5px] font-medium text-[#c5c5c5]">
        {languageLabel(active.language)}
      </span>
      {active.streaming ? (
        <span className="inline-flex items-center gap-1 rounded-full bg-[#3b82f6]/20 px-2 py-0.5 text-[11px] font-medium text-[#7fb3ff]">
          <Loader2 className="h-3 w-3 animate-spin" aria-hidden />
          正在生成…
        </span>
      ) : (
        <span className="inline-flex items-center gap-1 rounded-full bg-white/[0.06] px-2 py-0.5 text-[11px]">
          {lineCountOf(displayContent)} 行
        </span>
      )}
      <div className="ml-auto flex items-center gap-1">
        {canEdit && !editing && (
          <button
            type="button"
            onClick={onStartEdit}
            aria-label="编辑文件"
            title="编辑当前文件内容（保存后记录新版本）"
            className="inline-flex h-6 items-center gap-1 rounded px-1.5 text-[11px] font-medium text-[#c5c5c5] transition-colors hover:bg-white/10 hover:text-white"
          >
            <Pencil className="h-3 w-3" aria-hidden />
            编辑
          </button>
        )}
        {editing && (
          <>
            {dirty && (
              <span
                className="rounded-full bg-[#f59e0b]/20 px-2 py-0.5 text-[11px] font-medium text-[#fbbf24]"
                data-testid="code-editor-dirty"
              >
                未保存
              </span>
            )}
            <button
              type="button"
              onClick={onSaveEdit}
              disabled={!dirty || saving || !canEdit}
              aria-label="保存文件内容"
              title="保存修改（Ctrl/Cmd + S）"
              className="inline-flex h-6 items-center gap-1 rounded bg-[#3b82f6] px-2 text-[11px] font-semibold text-white transition-colors hover:bg-[#2f6fd8] disabled:opacity-40"
            >
              {saving ? (
                <Loader2 className="h-3 w-3 animate-spin" aria-hidden />
              ) : (
                <Save className="h-3 w-3" aria-hidden />
              )}
              保存
            </button>
            <button
              type="button"
              onClick={onCancelEdit}
              disabled={saving}
              aria-label="取消编辑"
              title="放弃未保存修改"
              className="inline-flex h-6 items-center gap-1 rounded px-1.5 text-[11px] font-medium text-[#c5c5c5] transition-colors hover:bg-white/10 hover:text-white disabled:opacity-40"
            >
              <X className="h-3 w-3" aria-hidden />
              取消
            </button>
          </>
        )}
        {saveError && (
          <span className="max-w-[220px] truncate text-[11px] text-[#f48771]" role="alert" title={saveError}>
            {saveError}
          </span>
        )}
        {!editing && showHistory && (
          <button
            type="button"
            onClick={onToggleHistory}
            disabled={active.streaming}
            aria-pressed={historyOpen}
            aria-label="查看历史版本"
            title="查看文件版本历史、对比 Diff 或回滚"
            className={cn(
              'inline-flex h-6 items-center gap-1 rounded px-1.5 text-[11px] font-medium transition-colors disabled:opacity-40',
              historyOpen
                ? 'bg-[#3b82f6] text-white'
                : 'text-[#c5c5c5] hover:bg-white/10 hover:text-white',
            )}
          >
            <History className="h-3 w-3" aria-hidden />
            历史版本
          </button>
        )}
        {!editing && formattable && (
          <button
            type="button"
            onClick={onToggleFormat}
            aria-label="格式化代码"
            aria-pressed={formatted}
            title="统一缩进与空白（JSON 美化 / Markdown 规范化 / 代码缩进整理）"
            className={cn(
              'inline-flex h-6 items-center gap-1 rounded px-1.5 text-[11px] font-medium transition-colors',
              formatted
                ? 'bg-[#3b82f6] text-white'
                : 'text-[#c5c5c5] hover:bg-white/10 hover:text-white',
            )}
          >
            <Wand2 className="h-3 w-3" aria-hidden />
            格式化
          </button>
        )}
        <button
          type="button"
          onClick={onToggleWrap}
          aria-label="自动换行"
          aria-pressed={wrap}
          title="自动换行"
          className={cn(
            'inline-flex h-6 w-6 items-center justify-center rounded transition-colors',
            wrap ? 'bg-[#3b82f6] text-white' : 'text-[#c5c5c5] hover:bg-white/10 hover:text-white',
          )}
        >
          <WrapText className="h-3 w-3" aria-hidden />
        </button>
        <span className="ml-1 inline-flex items-center gap-1 font-mono-num" aria-label="行数">
          <Hash className="h-3 w-3" aria-hidden />
          {lineCountOf(displayContent)}
        </span>
      </div>
      {isMarkdown && !editing && (
        <div className="flex items-center rounded-md border border-white/10 p-0.5 text-[11px]">
          <button
            type="button"
            onClick={onSelectSource}
            aria-pressed={view === 'source'}
            className={cn(
              'rounded px-2 py-0.5 font-medium transition-colors',
              view === 'source' ? 'bg-[#3b82f6] text-white' : 'text-[#c5c5c5] hover:text-white',
            )}
          >
            源码
          </button>
          <button
            type="button"
            onClick={onSelectPreview}
            aria-pressed={view === 'preview'}
            className={cn(
              'inline-flex items-center gap-1 rounded px-2 py-0.5 font-medium transition-colors',
              view === 'preview' ? 'bg-[#3b82f6] text-white' : 'text-[#c5c5c5] hover:text-white',
            )}
          >
            <Eye className="h-3 w-3" aria-hidden />
            预览
          </button>
        </div>
      )}
    </div>
  );
}
