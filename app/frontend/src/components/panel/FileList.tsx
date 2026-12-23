import { useState } from 'react';
import { ChevronDown, FileCode2, FileText, FileJson, Database, File, Loader2 } from 'lucide-react';
import type { FileArtifact, Task } from '@/lib/types';
import { formatBytes, formatTime } from '@/lib/format';
import { cn } from '@/lib/utils';

const ICONS: Record<string, typeof File> = {
  rust: FileCode2,
  typescript: FileCode2,
  javascript: FileCode2,
  markdown: FileText,
  json: FileJson,
  sql: Database,
};

const TINTS: Record<string, string> = {
  rust: 'bg-[#F4E3DC] text-[#9C4221]',
  typescript: 'bg-[#E0ECF8] text-[#1F5FA8]',
  javascript: 'bg-[#FBF1D2] text-[#8A6412]',
  markdown: 'bg-[#E6E8F5] text-[#4B4F8A]',
  json: 'bg-[#E3F0E7] text-[#2C6E49]',
  sql: 'bg-[#EFE5F5] text-[#6B4FA3]',
  text: 'bg-secondary text-ink-muted',
};

interface FileListProps {
  files: FileArtifact[];
  tasks: Task[];
  /** Opens the file in the code panel (tabs, line numbers, live streaming content). */
  onOpenFile?: (fileId: string) => void;
}

/** Deliverables produced by the sub-agents; each row expands into a text preview or opens in the code panel. */
export function FileList({ files, tasks, onOpenFile }: FileListProps) {
  const [openId, setOpenId] = useState<string | null>(null);

  if (files.length === 0) {
    return (
      <div className="rounded-xl border border-dashed border-line px-4 py-6 text-center">
        <p className="text-[13px] font-medium text-ink">暂无产出文件</p>
        <p className="mt-1 text-[12px] leading-relaxed text-ink-muted">
          写作、编码等子 Agent 完成任务后，产出的文档与代码会出现在这里。
        </p>
      </div>
    );
  }

  return (
    <ul className="space-y-2" aria-label="产出文件列表">
      {files.map((file) => {
        const Icon = ICONS[file.language] ?? File;
        const open = openId === file.id;
        const task = file.task_id ? tasks.find((t) => t.id === file.task_id) : undefined;
        const streaming = file.status === 'streaming';

        return (
          <li key={file.id} className="rounded-xl border border-line bg-surface">
            <button
              type="button"
              onClick={() => setOpenId(open ? null : file.id)}
              aria-expanded={open}
              className="flex w-full items-start gap-2.5 px-3.5 py-3 text-left"
            >
              <span
                className={cn(
                  'mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg',
                  TINTS[file.language] ?? TINTS.text,
                )}
                aria-hidden
              >
                <Icon className="h-4 w-4" />
              </span>
              <span className="min-w-0 flex-1">
                <span className="block truncate text-[13.5px] font-semibold text-ink">{file.name}</span>
                {streaming && (
                  <span className="mt-0.5 inline-flex items-center gap-1 text-[11px] font-medium text-run">
                    <Loader2 className="h-3 w-3 animate-spin" aria-hidden />
                    正在生成…
                  </span>
                )}
                <span className="mt-0.5 block truncate font-mono-num text-[11.5px] text-ink-muted">
                  {file.path}
                </span>
                <span className="mt-0.5 block text-[12px] leading-relaxed text-ink-muted">
                  {file.summary}
                </span>
                <span className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-[11.5px] text-ink-muted">
                  <span className="font-mono-num">{formatBytes(file.size_bytes)}</span>
                  <span aria-hidden>·</span>
                  <span>{formatTime(file.created_at)}</span>
                  {task && (
                    <>
                      <span aria-hidden>·</span>
                      <span className="rounded-full bg-secondary px-1.5 py-0.5 font-medium text-ink">
                        T{task.seq} {task.title}
                      </span>
                    </>
                  )}
                </span>
              </span>
              <ChevronDown
                className={cn(
                  'mt-1 h-4 w-4 shrink-0 text-ink-muted transition-transform',
                  open && 'rotate-180',
                )}
                aria-hidden
              />
            </button>
            {open && (
              <div className="border-t border-line px-3.5 py-3">
                <pre className="scroll-thin max-h-[260px] overflow-auto rounded-lg bg-ink px-3 py-2.5 font-mono-num text-[11.5px] leading-relaxed text-[#EDE8E0]">
                  <code>{file.content}</code>
                </pre>
              </div>
            )}
            {onOpenFile && (
              <div className="border-t border-line px-3.5 py-2">
                <button
                  type="button"
                  onClick={() => onOpenFile(file.id)}
                  className="inline-flex items-center gap-1 rounded-md border border-line bg-canvas px-2 py-1 text-[11.5px] font-medium text-ink-muted transition-colors hover:border-ink/20 hover:text-ink"
                  aria-label={`在代码面板打开 ${file.name}`}
                >
                  <FileCode2 className="h-3.5 w-3.5" aria-hidden />
                  在代码面板打开
                </button>
              </div>
            )}
          </li>
        );
      })}
    </ul>
  );
}
