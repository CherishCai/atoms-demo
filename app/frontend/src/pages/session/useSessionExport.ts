import { useCallback, useEffect, useRef } from 'react';
import type {
  FileArtifact,
  Message,
  ProcessStep,
  Project,
  RunRecord,
  Session,
  Task,
} from '@/lib/types';
import { isFileContentPending } from '@/lib/workspace';
import {
  buildSessionExport,
  downloadText,
  sessionExportFilename,
  type SessionExportFormat,
} from '@/lib/sessionExport';
import { toast } from '@/components/ui/sonner';

interface UseSessionExportOptions {
  session: Session | undefined;
  project: Project | undefined;
  messages: Message[];
  tasks: Task[];
  files: FileArtifact[];
  steps: ProcessStep[];
  runs: RunRecord[];
  loadFileContent: (fileId: string) => Promise<FileArtifact | void>;
}

/** 导出当前会话（时间线、任务、文件、步骤与运行记录）为 Markdown、JSON 或 HTML 下载。 */
export function useSessionExport({
  session,
  project,
  messages,
  tasks,
  files,
  steps,
  runs,
  loadFileContent,
}: UseSessionExportOptions) {
  const snapshotRef = useRef({ session, project, messages, tasks, files, steps, runs });
  useEffect(() => {
    snapshotRef.current = { session, project, messages, tasks, files, steps, runs };
  }, [session, project, messages, tasks, files, steps, runs]);

  const handleExport = useCallback(
    async (format: SessionExportFormat) => {
      const initialSnap = snapshotRef.current;
      if (!initialSnap.session) return;
      let loadedFiles: FileArtifact[] = [];
      const pendingFiles = initialSnap.files.filter(isFileContentPending);
      if (pendingFiles.length > 0) {
        // 先按需加载当前会话所有待加载的文件正文，避免导出空正文；失败仍继续导出。
        const results = await Promise.allSettled(
          pendingFiles.map((file) => loadFileContent(file.id)),
        );
        const failures = results.filter((result) => result.status === 'rejected');
        loadedFiles = results
          .filter(
            (result): result is PromiseFulfilledResult<FileArtifact | void> =>
              result.status === 'fulfilled',
          )
          .flatMap((result) => (result.value ? [result.value] : []));
        if (failures.length > 0) {
          toast.error('部分文件正文加载失败', {
            description: '已继续导出，未加载正文的文件内容可能为空',
          });
        }
      }
      const snap = snapshotRef.current;
      if (!snap.session) return;
      const loadedFilesById = new Map(loadedFiles.map((file) => [file.id, file]));
      const content = buildSessionExport(
        {
          session: snap.session,
          project: snap.project,
          messages: snap.messages,
          tasks: snap.tasks,
          files: snap.files.map((file) =>
            isFileContentPending(file) ? (loadedFilesById.get(file.id) ?? file) : file,
          ),
          steps: snap.steps,
          runs: snap.runs,
          exportedAt: new Date().toISOString(),
        },
        format,
      );
      const filename = sessionExportFilename(snap.session.title, format);
      const mime =
        format === 'json'
          ? 'application/json;charset=utf-8'
          : format === 'html'
            ? 'text/html;charset=utf-8'
            : 'text/markdown;charset=utf-8';
      const ok = downloadText(filename, content, mime);
      if (ok) {
        toast.success(`已导出 ${filename}`, {
          description:
            format === 'json'
              ? '包含完整结构化会话数据'
              : format === 'html'
                ? '自包含离线 HTML 页面，可直接在浏览器打开'
                : '包含任务清单、产出文件与完整会话记录',
        });
      } else {
        toast.error('导出失败', { description: '当前环境不支持文件下载' });
      }
    },
    [loadFileContent],
  );

  return { handleExport };
}
