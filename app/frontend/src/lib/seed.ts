import type { WorkspaceState } from './types';
import {
  fileVersions,
  files,
  project,
  session,
  steps,
  tasks,
} from './seed/fixtures';
import { messages } from './seed/messages';

export function createSeedState(): WorkspaceState {
  return {
    version: 1,
    projects: [project],
    sessions: [session],
    messages,
    tasks,
    files,
    file_versions: fileVersions,
    steps,
    queued: [],
    editor: null,
    runs: [],
    terminal: [],
    active_project_id: project.id,
    active_session_id: null,
  };
}
