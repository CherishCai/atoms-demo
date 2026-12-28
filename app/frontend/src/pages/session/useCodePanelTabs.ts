import { useCallback, useEffect, useMemo, useState } from 'react';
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

const EMPTY_CODE_TABS: CodeTab[] = [];
const EMPTY_DETAIL_REFS: DetailRef[] = [];

interface DetailTabState {
  sessionId: string;
  refs: DetailRef[];
  activeId: string | null;
}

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
  const [detailState, setDetailState] = useState<DetailTabState>(() => ({
    sessionId,
    refs: [],
    activeId: null,
  }));

  // 详情引用属于单个会话：渲染期即按当前 sessionId 隔离，避免切换会话后短暂展示旧标签。
  const detailRefs = detailState.sessionId === sessionId ? detailState.refs : EMPTY_DETAIL_REFS;
  const activeDetailId =
    detailState.sessionId === sessionId ? detailState.activeId : null;

  // sessionId 变化时清理详情引用状态。
  useEffect(() => {
    if (detailState.sessionId !== sessionId) {
      setDetailState({ sessionId, refs: [], activeId: null });
    }
  }, [sessionId, detailState.sessionId]);

  const stateForSession = useCallback(
    (prev: DetailTabState): DetailTabState =>
      prev.sessionId === sessionId ? prev : { sessionId, refs: [], activeId: null },
    [sessionId],
  );

  /** Opens a file deliverable in the code panel (persisted editor state, driven by `editor_open`). */
  const openFileInPanel = useCallback(
    (fileId: string) => {
      openFile(sessionId, fileId);
      setDetailState((prev) => ({ ...stateForSession(prev), activeId: null }));
    },
    [sessionId, openFile, stateForSession],
  );

  /** Opens a tool-call detail tab in the code panel; content is re-derived from live state. */
  const openToolDetail = useCallback(
    (messageId: string, tool: ToolCall) => {
      const id = `tool:${tool.id}`;
      setDetailState((prev) => {
        const base = stateForSession(prev);
        const ref: DetailRef = { id, kind: 'tool', messageId, toolId: tool.id };
        const refs = base.refs.some((r) => r.id === id) ? base.refs : [...base.refs, ref];
        return { sessionId, refs, activeId: id };
      });
    },
    [sessionId, stateForSession],
  );

  /** Opens a process-step detail tab in the code panel (live interactions of its run). */
  const openStepDetail = useCallback(
    (step: ProcessStep) => {
      const id = `step:${step.id}`;
      setDetailState((prev) => {
        const base = stateForSession(prev);
        const ref: DetailRef = { id, kind: 'step', stepId: step.id };
        const refs = base.refs.some((r) => r.id === id) ? base.refs : [...base.refs, ref];
        return { sessionId, refs, activeId: id };
      });
    },
    [sessionId, stateForSession],
  );

  const editor = editorSource && editorSource.session_id === sessionId ? editorSource : null;
  const detailTabs = useMemo<CodeTab[]>(() => {
    if (detailRefs.length === 0) return EMPTY_CODE_TABS;
    // 按需建立索引：消息/步骤各扫描一次，避免每个详情标签重复线性查找。
    const messageById = new Map<string, Message>();
    for (const message of messages) messageById.set(message.id, message);
    const stepById = new Map<string, ProcessStep>();
    for (const step of steps) stepById.set(step.id, step);

    const neededRunKeys = new Set<string>();
    for (const ref of detailRefs) {
      if (ref.kind === 'step') {
        const step = stepById.get(ref.stepId);
        if (step) neededRunKeys.add(runKeyOfStep(step));
      }
    }
    const runMessagesByKey = new Map<string, Message[]>();
    if (neededRunKeys.size > 0) {
      for (const message of messages) {
        if (!message.run_ref || !neededRunKeys.has(message.run_ref)) continue;
        const list = runMessagesByKey.get(message.run_ref);
        if (list) list.push(message);
        else runMessagesByKey.set(message.run_ref, [message]);
      }
    }

    const details: CodeTab[] = [];
    for (const ref of detailRefs) {
      if (ref.kind === 'tool') {
        const msg = messageById.get(ref.messageId);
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
        const step = stepById.get(ref.stepId);
        if (!step) continue;
        const runKey = runKeyOfStep(step);
        const runMessages = runMessagesByKey.get(runKey) ?? [];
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
    return details;
  }, [detailRefs, messages, steps]);

  const openedFileIds = editor?.tabs;
  const openedTabs = useMemo<CodeTab[]>(() => {
    if (!openedFileIds || openedFileIds.length === 0) return EMPTY_CODE_TABS;
    const fileById = new Map<string, FileArtifact>();
    for (const f of files) fileById.set(f.id, f);
    const opened: CodeTab[] = [];
    for (const fileId of openedFileIds) {
      const f = fileById.get(fileId);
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
    return opened;
  }, [openedFileIds, files]);

  /** Code panel tabs: open file tabs from editor state first, then detail tabs (tool / step). */
  const codeTabs = useMemo<CodeTab[]>(
    () =>
      openedTabs.length === 0
        ? detailTabs
        : detailTabs.length === 0
          ? openedTabs
          : [...openedTabs, ...detailTabs],
    [openedTabs, detailTabs],
  );

  const activeCodeTabId =
    (activeDetailId && codeTabs.some((t) => t.id === activeDetailId) ? activeDetailId : null) ??
    editor?.active_file_id ??
    codeTabs[0]?.id ??
    null;
  const codePanelOpen = codeTabs.length > 0;

  const selectCodeTab = useCallback(
    (id: string) => {
      if (id.startsWith('tool:') || id.startsWith('step:')) {
        setDetailState((prev) => ({ ...stateForSession(prev), activeId: id }));
      } else {
        setDetailState((prev) => ({ ...stateForSession(prev), activeId: null }));
        setActiveFile(id);
      }
    },
    [setActiveFile, stateForSession],
  );

  const closeCodeTab = useCallback(
    (id: string) => {
      if (id.startsWith('tool:') || id.startsWith('step:')) {
        setDetailState((prev) => {
          const base = stateForSession(prev);
          return {
            sessionId,
            refs: base.refs.filter((r) => r.id !== id),
            activeId: base.activeId === id ? null : base.activeId,
          };
        });
      } else {
        closeFileTab(id);
      }
    },
    [closeFileTab, sessionId, stateForSession],
  );

  const closeCodePanel = useCallback(() => {
    setDetailState({ sessionId, refs: [], activeId: null });
    closeEditor();
  }, [closeEditor, sessionId]);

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
