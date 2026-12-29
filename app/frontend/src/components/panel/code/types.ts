import type { FileTreeItem } from '@/lib/fileTree';
import type { FileArtifact, FileVersion, FileVersionMeta } from '@/lib/types';

/** One open tab in the code panel (a deliverable file or a tool-call detail). */
export interface CodeTab {
  id: string;
  name: string;
  path: string;
  language: string;
  content: string;
  /** Declared file size in bytes; used to detect meta-only hydration with a pending body. */
  size_bytes?: number;
  /** True while the agent is still writing the file — content updates live. */
  streaming?: boolean;
  /** Tool-call and process-step detail tabs are rendered as read-only documents. */
  kind?: 'file' | 'tool' | 'step';
}

export interface CodePanelProps {
  tabs: CodeTab[];
  activeId: string | null;
  onSelect: (id: string) => void;
  onCloseTab: (id: string) => void;
  onClose: () => void;
  /** Runs the active file artifact inside the session's sandbox container. */
  onRun?: (tab: CodeTab) => void;
  /** True while a sandbox run is in flight (disables the run button). */
  runBusy?: boolean;
  /**
   * All deliverable files of the session shown in the file tree (open tabs are merged in).
   * When omitted the tree is built from the open file tabs.
   */
  files?: FileTreeItem[];
  /** Opens a file from the tree (adds a tab and focuses it). Falls back to `onSelect`. */
  onOpenFile?: (id: string) => void;
  /** Version history callbacks (remote backend or local demo versions). */
  onListVersions?: (fileId: string) => Promise<FileVersionMeta[]>;
  onGetVersion?: (fileId: string, version: number) => Promise<FileVersion>;
  onRollbackVersion?: (fileId: string, version: number) => Promise<FileVersionMeta | void>;
  /** Saves manual edits for a file artifact (appends a version snapshot). */
  onSaveContent?: (fileId: string, content: string) => Promise<FileVersionMeta | void>;
  /** Loads a file artifact's full content on demand when meta hydration returned an empty body. */
  onLoadContent?: (fileId: string) => Promise<FileArtifact | void>;
  /** 新建文件（返回新文件对象以自动打开；返回值需含 id）。 */
  onCreateFile?: (input: { path: string; content?: string }) => Promise<{ id: string } | void>;
  /** 重命名文件（仅提供 name 时保留原目录，提供 path 时按完整相对路径更新）。 */
  onRenameFile?: (fileId: string, input: { name?: string; path?: string }) => Promise<unknown>;
  /** 删除文件。 */
  onDeleteFile?: (fileId: string) => Promise<void>;
}
