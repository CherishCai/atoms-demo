import type { FileArtifact, WorkspaceState } from '@/lib/types';

const ts = '2026-01-01T00:00:00.000Z';

export function baseState(overrides: Partial<WorkspaceState> = {}): WorkspaceState {
  return {
    version: 1,
    projects: [],
    sessions: [],
    messages: [],
    tasks: [],
    files: [],
    file_versions: [],
    steps: [],
    queued: [],
    editor: null,
    runs: [],
    terminal: [],
    active_project_id: null,
    active_session_id: null,
    ...overrides,
  };
}

export function fileFixture(
  id: string,
  sessionId: string,
  overrides: Partial<FileArtifact> = {},
): FileArtifact {
  return {
    id,
    session_id: sessionId,
    name: `${id}.md`,
    path: `docs/${id}.md`,
    language: 'markdown',
    size_bytes: 0,
    summary: '',
    content: '',
    status: 'done',
    created_at: ts,
    ...overrides,
  };
}
