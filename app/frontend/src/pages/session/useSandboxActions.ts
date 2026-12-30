import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { EngineEvent, FileArtifact, RunRecord, TerminalLine } from '@/lib/types';
import type { CodeTab } from '@/components/panel/CodePanel';
import type { DockTab } from '@/components/panel/SandboxDock';
import type { PanelTab } from '@/components/panel/InfoPanel';
import {
  composeRunCommand,
  defaultRunCommand,
  runArtifact,
  runTerminalCommand,
} from '@/lib/sandboxClient';
import { toast } from '@/components/ui/sonner';
import { remoteRejectionNotice } from '@/lib/remoteErrorPolicy';

export interface UseSandboxActionsOptions {
  sessionId: string;
  files: FileArtifact[];
  runsSource: RunRecord[] | undefined;
  terminalSource: TerminalLine[] | undefined;
  applyEngineEvent: (event: EngineEvent) => void;
  handleBackendFallback: (reason: string) => void;
  setMobilePanel: (tab: PanelTab | null) => void;
  setDockTab: (tab: DockTab | null) => void;
}

/**
 * Sandbox run / terminal / preview state and actions for the session page:
 * running file artifacts, rerunning, run options (args / full command) and terminal input.
 */
export function useSandboxActions({
  sessionId,
  files,
  runsSource,
  terminalSource,
  applyEngineEvent,
  handleBackendFallback,
  setMobilePanel,
  setDockTab,
}: UseSandboxActionsOptions) {
  const [runBusy, setRunBusy] = useState(false);
  const [runArgs, setRunArgs] = useState('');
  const [runCommandMode, setRunCommandMode] = useState<'args' | 'command'>('args');
  const [runCustomCommand, setRunCustomCommand] = useState('');
  const [terminalBusy, setTerminalBusy] = useState(false);
  const runSignalRef = useRef<{ cancelled: boolean } | null>(null);
  const terminalSignalRef = useRef<{ cancelled: boolean } | null>(null);

  useEffect(() => {
    return () => {
      if (runSignalRef.current) {
        runSignalRef.current.cancelled = true;
        runSignalRef.current = null;
      }
      if (terminalSignalRef.current) {
        terminalSignalRef.current.cancelled = true;
        terminalSignalRef.current = null;
      }
      // 切换会话（组件不卸载）时旧流已被取消，其 .finally 不会再匹配 ref：
      // 这里主动恢复运行态并清空上一个会话的运行参数 / 命令设置，避免串到下一个会话。
      setRunBusy(false);
      setTerminalBusy(false);
      setRunArgs('');
      setRunCommandMode('args');
      setRunCustomCommand('');
    };
  }, [sessionId]);

  const runs = useMemo(
    () => (runsSource ?? []).filter((r) => r.session_id === sessionId),
    [runsSource, sessionId],
  );
  const terminalLines = useMemo(
    () =>
      (terminalSource ?? []).filter((l) => !l.session_id || l.session_id === sessionId),
    [terminalSource, sessionId],
  );
  const terminalFileNames = useMemo(
    () => Array.from(new Set(files.flatMap((f) => [f.name, f.path]))),
    [files],
  );
  const latestRun = runs.length ? runs[runs.length - 1] : null;
  /** 运行参数 / 完整命令设置入口作用的目标文件：优先上次运行的文件，否则回退 Rust 产物或最后一个文件。 */
  const runTargetFile = useMemo(() => {
    if (latestRun?.file_id) {
      const hit = files.find((f) => f.id === latestRun.file_id);
      if (hit) return hit;
    }
    return files.find((f) => f.language === 'rust') ?? files[files.length - 1] ?? null;
  }, [latestRun, files]);

  /** Runs a file artifact inside the session's sandbox container (mock stream when no backend). */
  const runFile = useCallback(
    (file: FileArtifact, command?: string) => {
      // 已有运行流进行中时拒绝重复启动，避免两条流同时写入终端。
      if (runSignalRef.current) return;
      const signal = { cancelled: false };
      const fullCommand = command ?? defaultRunCommand(file);
      runSignalRef.current = signal;
      setRunBusy(true);
      setMobilePanel(null);
      setDockTab('terminal');
      applyEngineEvent({
        type: 'terminal_output',
        session_id: sessionId,
        stream: 'input',
        delta: `$ ${fullCommand}\n`,
      });
      void runArtifact({
        sessionId,
        file,
        command: fullCommand,
        emit: applyEngineEvent,
        onFallback: handleBackendFallback,
        onRemoteRejected: (status: number, message: string) => {
          const notice = remoteRejectionNotice(status, message);
          toast(notice.title, { description: notice.description });
        },
        signal,
      }).finally(() => {
        if (runSignalRef.current === signal) {
          runSignalRef.current = null;
          setRunBusy(false);
        }
      });
    },
    [sessionId, applyEngineEvent, handleBackendFallback, setMobilePanel, setDockTab],
  );

  /** 「运行」 button in the code panel: only deliverable files are executable. */
  const handleRunTab = useCallback(
    (tab: CodeTab) => {
      if (tab.kind && tab.kind !== 'file') return;
      const file = files.find((f) => f.id === tab.id);
      if (!file) return;
      if (file.id !== runTargetFile?.id) {
        setRunArgs('');
        setRunCustomCommand('');
      }
      runFile(file);
    },
    [files, runTargetFile, runFile],
  );

  const handleRerun = useCallback(() => {
    if (!latestRun || latestRun.status === 'running') return;
    const file = files.find((f) => f.id === latestRun.file_id) ?? runTargetFile;
    if (!file) return;
    runFile(file, latestRun.command || undefined);
  }, [latestRun, files, runTargetFile, runFile]);

  const handleRunModeChange = useCallback(
    (mode: 'args' | 'command') => {
      setRunCommandMode(mode);
      if (mode === 'command' && !runCustomCommand.trim() && runTargetFile) {
        setRunCustomCommand(defaultRunCommand(runTargetFile));
      }
    },
    [runCustomCommand, runTargetFile],
  );

  /** 按运行面板的参数 / 完整命令设置重新运行当前目标文件。 */
  const handleRunWithOptions = useCallback(() => {
    if (!runTargetFile || runBusy) return;
    if (runCommandMode === 'command' && !runCustomCommand.trim()) {
      toast('请输入完整运行命令', { description: '例如：python3 scripts/main.py data.csv' });
      return;
    }
    const command = composeRunCommand(runTargetFile, {
      args: runCommandMode === 'args' ? runArgs : undefined,
      command: runCommandMode === 'command' ? runCustomCommand : undefined,
    });
    if (Array.from(command).length > 400) {
      toast('命令过长', { description: '运行命令最多 400 个字符' });
      return;
    }
    runFile(runTargetFile, command);
  }, [runTargetFile, runBusy, runCommandMode, runArgs, runCustomCommand, runFile]);

  const handleTerminalSubmit = useCallback(
    (command: string) => {
      // 已有终端命令执行中时拒绝重复提交，避免并发流交叉输出。
      if (terminalSignalRef.current) return;
      const signal = { cancelled: false };
      terminalSignalRef.current = signal;
      setTerminalBusy(true);
      applyEngineEvent({
        type: 'terminal_output',
        session_id: sessionId,
        stream: 'input',
        delta: `$ ${command}\n`,
      });
      void runTerminalCommand({
        sessionId,
        command,
        files,
        emit: applyEngineEvent,
        onFallback: handleBackendFallback,
        onRemoteRejected: (status: number, message: string) => {
          const notice = remoteRejectionNotice(status, message);
          toast(notice.title, { description: notice.description });
        },
        signal,
      }).finally(() => {
        if (terminalSignalRef.current === signal) {
          terminalSignalRef.current = null;
          setTerminalBusy(false);
        }
      });
    },
    [sessionId, files, applyEngineEvent, handleBackendFallback],
  );

  return {
    runs,
    latestRun,
    terminalLines,
    terminalFileNames,
    runTargetFile,
    runBusy,
    runArgs,
    setRunArgs,
    runCommandMode,
    runCustomCommand,
    setRunCustomCommand,
    terminalBusy,
    handleRunTab,
    handleRerun,
    handleRunModeChange,
    handleRunWithOptions,
    handleTerminalSubmit,
  };
}
