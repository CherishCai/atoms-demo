import { useCallback, useMemo, useState } from 'react';
import type {
  FileArtifact,
  Message,
  ProcessStep,
  ToolCall,
  WorkspaceState,
} from '@/lib/types';
import type { CodeTab } from '@/components/panel/CodePanel';
import { runKeyOfStep } from '@/lib/demoEngine';
import { stepDetailText, toolDetailText, type DetailRef } from './detailText';

export interface UseCodePanelTabsOptions {
  sessionId: string;
  editorSource: WorkspaceState['editor'];
  messages: Message[];
  steps: ProcessStep[];
  files: FileArtifact[];
  openFile: (sessionId: string, fileId: string) => void;
  closeFileTab: (fileId: string) => void;
  closeEditor: () => void;
  setActiveFile: (fileId: string) => void;
}

/**
 * Code panel tabs for the session page: live tool-call / process-step detail tabs and
 * the persisted file tabs from workspace editor state.
 */
export function useCodePanelTabs({
  sessionId,
  editorSource,
  messages,
  steps,
  files,
  openFile,
  closeFileTab,
  closeEditor,
  setActiveFile,
}: UseCodePanelTabsOptions) {
  const [detailRefs, setDetailRefs] = useState<DetailRef[]>([]);
  const [activeDetailId, setActiveDetailId] = useState<string | null>(null);

  /** Opens a file deliverable in the code panel (persisted editor state, driven by `editor_open`). */
  const openFileInPanel = useCallback(
    (fileId: string) => {
      openFile(sessionId, fileId);
      setActiveDetailId(null);
    },
    [sessionId, openFile],
  );

  /** Opens a tool-call detail tab in the code panel; content is re-derived from live state. */
  const openToolDetail = useCallback((messageId: string, tool: ToolCall) => {
    const id = `tool:${tool.id}`;
    setDetailRefs((refs) =>
      refs.some((r) => r.id === id) ? refs : [...refs, { id, kind: 'tool', messageId, toolId: tool.id }],
    );
    setActiveDetailId(id);
  }, []);

  /** Opens a process-step detail tab in the code panel (live interactions of its run). */
  const openStepDetail = useCallback((step: ProcessStep) => {
    const id = `step:${step.id}`;
    setDetailRefs((refs) => (refs.some((r) => r.id === id) ? refs : [...refs, { id, kind: 'step', stepId: step.id }]));
    setActiveDetailId(id);
  }, []);

  const editor = editorSource && editorSource.session_id === sessionId ? editorSource : null;
  /** Code panel tabs: detail tabs (tool / step) first, then the open file tabs from editor state. */
  const codeTabs = useMemo<CodeTab[]>(() => {
    const details: CodeTab[] = [];
    for (const ref of detailRefs) {
      if (ref.kind === 'tool') {
        const msg = messages.find((m) => m.id === ref.messageId);
        const tool = msg?.tools?.find((t) => t.id === ref.toolId);
        if (!msg || !tool) continue;
        details.push({
          id: ref.id,
          name: `${tool.action} · ${tool.target || tool.name}`,
          path: `tools/${tool.name}`,
          language: 'typescript',
          content: toolDetailText(msg, tool),
          kind: 'tool',
          streaming: tool.status === 'running',
        });
      } else {
        const step = steps.find((s) => s.id === ref.stepId);
        if (!step) continue;
        const runKey = runKeyOfStep(step);
        const runMessages = messages.filter((m) => m.run_ref === runKey);
        details.push({
          id: ref.id,
          name: `${step.seq}. ${step.title}`,
          path: `steps/${step.key}`,
          language: 'markdown',
          content: stepDetailText(step, runMessages),
          kind: 'step',
          streaming: step.status === 'in_progress',
        });
      }
    }
    const opened: CodeTab[] = [];
    for (const fileId of editor?.tabs ?? []) {
      const f = files.find((x) => x.id === fileId);
      if (!f) continue;
      opened.push({
        id: f.id,
        name: f.name,
        path: f.path,
        language: f.language,
        content: f.content,
        kind: 'file',
        streaming: f.status === 'streaming',
      });
    }
    return [...opened, ...details];
  }, [detailRefs, messages, steps, files, editor]);

  const activeCodeTabId =
    (activeDetailId && codeTabs.some((t) => t.id === activeDetailId) ? activeDetailId : null) ??
    editor?.active_file_id ??
    codeTabs[0]?.id ??
    null;
  const codePanelOpen = codeTabs.length > 0;

  const selectCodeTab = (id: string) => {
    if (id.startsWith('tool:') || id.startsWith('step:')) {
      setActiveDetailId(id);
    } else {
      setActiveDetailId(null);
      setActiveFile(id);
    }
  };

  const closeCodeTab = (id: string) => {
    if (id.startsWith('tool:') || id.startsWith('step:')) {
      setDetailRefs((refs) => refs.filter((r) => r.id !== id));
      setActiveDetailId((cur) => (cur === id ? null : cur));
    } else {
      closeFileTab(id);
    }
  };

  const closeCodePanel = () => {
    setDetailRefs([]);
    setActiveDetailId(null);
    closeEditor();
  };

  return {
    codeTabs,
    activeCodeTabId,
    codePanelOpen,
    openFileInPanel,
    openToolDetail,
    openStepDetail,
    selectCodeTab,
    closeCodeTab,
    closeCodePanel,
  };
}
