import { useRef, useState, type FormEvent, type ReactNode, type RefObject } from 'react';
import { X } from 'lucide-react';
import { useModalFocus } from '@/hooks/useModalFocus';

interface FileDialogShellProps {
  title: string;
  description?: ReactNode;
  onClose: () => void;
  children: ReactNode;
  testId: string;
  /** 操作进行中时阻止 Esc / 关闭按钮关闭弹窗。 */
  busy?: boolean;
  /** 打开后优先聚焦的元素；未指定时聚焦首个可聚焦元素。 */
  initialFocusRef?: RefObject<HTMLElement | null>;
}

/** 代码面板文件管理弹窗外壳：复用模态焦点管理，Esc / 关闭按钮可关闭（busy 时禁用）。 */
function FileDialogShell({
  title,
  description,
  onClose,
  children,
  testId,
  busy = false,
  initialFocusRef,
}: FileDialogShellProps) {
  const ref = useModalFocus<HTMLDivElement>({
    open: true,
    onClose: busy ? undefined : onClose,
    closeOnEsc: !busy,
    initialFocusRef,
  });
  return (
    <div
      ref={ref}
      tabIndex={-1}
      className="fixed inset-0 z-[80] flex items-center justify-center bg-black/50 p-3"
      role="dialog"
      aria-modal="true"
      aria-label={title}
      data-testid={testId}
    >
      <div className="w-full max-w-md overflow-hidden rounded-2xl border border-line bg-surface shadow-2xl">
        <div className="flex items-start gap-2 border-b border-line px-4 py-3">
          <div className="min-w-0 flex-1">
            <h2 className="text-[14.5px] font-bold text-ink">{title}</h2>
            {description && (
              <p className="mt-1 text-[12px] leading-relaxed text-ink-muted">{description}</p>
            )}
          </div>
          <button
            type="button"
            onClick={onClose}
            disabled={busy}
            aria-label="关闭文件操作弹窗"
            className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-ink-muted transition-colors hover:bg-secondary hover:text-ink disabled:opacity-50"
          >
            <X className="h-4 w-4" aria-hidden />
          </button>
        </div>
        {children}
      </div>
    </div>
  );
}

interface NewFileDialogProps {
  onClose: () => void;
  onCreate: (input: { path: string; content?: string }) => Promise<unknown>;
}

/** 新建工作区文件：输入相对路径与可选初始内容。 */
export function NewFileDialog({ onClose, onCreate }: NewFileDialogProps) {
  const [path, setPath] = useState('');
  const [content, setContent] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const pathInputRef = useRef<HTMLInputElement>(null);

  const submit = async (event?: FormEvent) => {
    event?.preventDefault();
    if (busy) return;
    const cleanPath = path.trim();
    if (!cleanPath) {
      setError('请填写文件路径');
      return;
    }
    setError(null);
    setBusy(true);
    try {
      await onCreate({ path: cleanPath, ...(content ? { content } : {}) });
      onClose();
    } catch (err) {
      setError(err instanceof Error && err.message ? err.message : '创建文件失败');
      setBusy(false);
    }
  };

  return (
    <FileDialogShell
      title="新建文件"
      description="在工作区创建新文件，可同时填写初始内容。"
      onClose={onClose}
      testId="new-file-dialog"
      busy={busy}
      initialFocusRef={pathInputRef}
    >
      <form onSubmit={(e) => void submit(e)}>
        <div className="space-y-3 px-4 py-3">
          <div>
            <label htmlFor="new-file-path" className="mb-1 block text-[12px] font-semibold text-ink">
              文件路径
            </label>
            <input
              id="new-file-path"
              ref={pathInputRef}
              value={path}
              onChange={(e) => setPath(e.target.value)}
              disabled={busy}
              placeholder="例如：docs/notes.md 或 scripts/todo.py"
              className="h-9 w-full rounded-lg border border-line bg-canvas px-2.5 text-[13px] text-ink outline-none focus:border-ink/30"
            />
          </div>
          <div>
            <label htmlFor="new-file-content" className="mb-1 block text-[12px] font-semibold text-ink">
              初始内容（可选）
            </label>
            <textarea
              id="new-file-content"
              value={content}
              onChange={(e) => setContent(e.target.value)}
              disabled={busy}
              rows={5}
              placeholder="留空则创建空文件"
              className="w-full resize-y rounded-lg border border-line bg-canvas px-2.5 py-1.5 font-mono-num text-[12.5px] text-ink outline-none focus:border-ink/30"
            />
          </div>
          {error && (
            <p role="alert" className="rounded-lg border border-destructive/30 bg-destructive/10 px-2.5 py-1.5 text-[12px] text-destructive">
              {error}
            </p>
          )}
        </div>
        <div className="flex items-center justify-end gap-2 border-t border-line px-4 py-3">
          <button
            type="button"
            onClick={onClose}
            disabled={busy}
            className="inline-flex h-8 items-center rounded-lg border border-line bg-surface px-3 text-[12.5px] font-semibold text-ink transition-colors hover:bg-secondary disabled:opacity-50"
          >
            取消
          </button>
          <button
            type="submit"
            disabled={busy}
            className="inline-flex h-8 items-center rounded-lg bg-ink px-3 text-[12.5px] font-semibold text-white transition-colors hover:opacity-90 disabled:opacity-50"
          >
            {busy ? '创建中…' : '创建文件'}
          </button>
        </div>
      </form>
    </FileDialogShell>
  );
}

interface RenameFileDialogProps {
  currentPath: string;
  onClose: () => void;
  onRename: (input: { name?: string; path?: string }) => Promise<unknown>;
}

/** 重命名工作区文件：可只改文件名（保留原目录）或输入完整相对路径。 */
export function RenameFileDialog({ currentPath, onClose, onRename }: RenameFileDialogProps) {
  const [value, setValue] = useState(currentPath);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  const submit = async (event?: FormEvent) => {
    event?.preventDefault();
    if (busy) return;
    const next = value.trim();
    if (!next) {
      setError('请输入新的文件名或路径');
      return;
    }
    if (next === currentPath) {
      onClose();
      return;
    }
    setError(null);
    setBusy(true);
    try {
      // 含路径分隔符时按完整路径提交，否则仅提交新文件名以保留原目录。
      await onRename(next.includes('/') ? { path: next } : { name: next });
      onClose();
    } catch (err) {
      setError(err instanceof Error && err.message ? err.message : '重命名文件失败');
      setBusy(false);
    }
  };

  return (
    <FileDialogShell
      title="重命名文件"
      description={`当前路径：${currentPath}。可只修改文件名（保留原目录）或输入完整相对路径。`}
      onClose={onClose}
      testId="rename-file-dialog"
      busy={busy}
      initialFocusRef={inputRef}
    >
      <form onSubmit={(e) => void submit(e)}>
        <div className="space-y-3 px-4 py-3">
          <div>
            <label htmlFor="rename-file-path" className="mb-1 block text-[12px] font-semibold text-ink">
              新路径或文件名
            </label>
            <input
              id="rename-file-path"
              ref={inputRef}
              value={value}
              onChange={(e) => setValue(e.target.value)}
              disabled={busy}
              className="h-9 w-full rounded-lg border border-line bg-canvas px-2.5 font-mono-num text-[13px] text-ink outline-none focus:border-ink/30"
            />
          </div>
          {error && (
            <p role="alert" className="rounded-lg border border-destructive/30 bg-destructive/10 px-2.5 py-1.5 text-[12px] text-destructive">
              {error}
            </p>
          )}
        </div>
        <div className="flex items-center justify-end gap-2 border-t border-line px-4 py-3">
          <button
            type="button"
            onClick={onClose}
            disabled={busy}
            className="inline-flex h-8 items-center rounded-lg border border-line bg-surface px-3 text-[12.5px] font-semibold text-ink transition-colors hover:bg-secondary disabled:opacity-50"
          >
            取消
          </button>
          <button
            type="submit"
            disabled={busy}
            className="inline-flex h-8 items-center rounded-lg bg-ink px-3 text-[12.5px] font-semibold text-white transition-colors hover:opacity-90 disabled:opacity-50"
          >
            {busy ? '保存中…' : '确认重命名'}
          </button>
        </div>
      </form>
    </FileDialogShell>
  );
}

interface DeleteFileDialogProps {
  path: string;
  onClose: () => void;
  onDelete: () => Promise<unknown>;
}

/** 删除工作区文件前的确认弹窗。 */
export function DeleteFileDialog({ path, onClose, onDelete }: DeleteFileDialogProps) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async () => {
    if (busy) return;
    setError(null);
    setBusy(true);
    try {
      await onDelete();
      onClose();
    } catch (err) {
      setError(err instanceof Error && err.message ? err.message : '删除文件失败');
      setBusy(false);
    }
  };

  return (
    <FileDialogShell
      title="删除文件？"
      description={`确定删除「${path}」？删除后文件将从代码面板与工作区文件列表中移除。`}
      onClose={onClose}
      testId="delete-file-dialog"
      busy={busy}
    >
      <div className="px-4 py-3">
        {error && (
          <p role="alert" className="rounded-lg border border-destructive/30 bg-destructive/10 px-2.5 py-1.5 text-[12px] text-destructive">
            {error}
          </p>
        )}
      </div>
      <div className="flex items-center justify-end gap-2 border-t border-line px-4 py-3">
        <button
          type="button"
          onClick={onClose}
          disabled={busy}
          className="inline-flex h-8 items-center rounded-lg border border-line bg-surface px-3 text-[12.5px] font-semibold text-ink transition-colors hover:bg-secondary disabled:opacity-50"
        >
          取消
        </button>
        <button
          type="button"
          onClick={() => void submit()}
          disabled={busy}
          className="inline-flex h-8 items-center rounded-lg bg-destructive px-3 text-[12.5px] font-semibold text-white transition-colors hover:bg-destructive/90 disabled:opacity-50"
        >
          {busy ? '删除中…' : '确认删除'}
        </button>
      </div>
    </FileDialogShell>
  );
}
