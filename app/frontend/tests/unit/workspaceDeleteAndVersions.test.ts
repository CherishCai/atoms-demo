import { describe, expect, it } from 'vitest';
import { reducer } from '@/lib/workspace/reducer';
import { MAX_LOCAL_FILE_VERSIONS, capFileVersions } from '@/lib/workspace/fileVersions';
import type {
  FileArtifact,
  FileVersion,
  Project,
  Session,
  WorkspaceState,
} from '@/lib/types';

const ts = '2026-01-01T00:00:00.000Z';

function baseState(overrides: Partial<WorkspaceState> = {}): WorkspaceState {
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

function project(id: string): Project {
  return {
    id,
    name: `项目 ${id}`,
    description: '',
    instructions: '',
    created_at: ts,
    updated_at: ts,
  };
}

function session(id: string, projectId: string): Session {
  return {
    id,
    project_id: projectId,
    title: `会话 ${id}`,
    status: 'done',
    created_at: ts,
    updated_at: ts,
  };
}

function file(id: string, sessionId: string, overrides: Partial<FileArtifact> = {}): FileArtifact {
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

function version(fileId: string, n: number, sessionId = 'ses_1'): FileVersion {
  return {
    id: `filv_${fileId}_${n}`,
    file_id: fileId,
    session_id: sessionId,
    version: n,
    content: `content ${n}`,
    size_bytes: 9,
    source: 'user',
    summary: `v${n}`,
    created_at: ts,
  };
}

function versionsFor(fileId: string, count: number, sessionId = 'ses_1'): FileVersion[] {
  return Array.from({ length: count }, (_, i) => version(fileId, i + 1, sessionId));
}

describe('reducer delete cleanup for terminal lines', () => {
  it('removes terminal lines of sessions in a deleted project while keeping other sessions', () => {
    const state = baseState({
      projects: [project('prj_1'), project('prj_2')],
      sessions: [session('ses_1', 'prj_1'), session('ses_2', 'prj_1'), session('ses_3', 'prj_2')],
      terminal: [
        { id: 't1', session_id: 'ses_1', stream: 'input', text: '$ ls\n' },
        { id: 't2', session_id: 'ses_2', stream: 'stdout', text: 'docs/\n' },
        { id: 't3', session_id: 'ses_3', stream: 'stdout', text: 'keep me\n' },
      ],
      active_project_id: 'prj_1',
      active_session_id: 'ses_1',
    });

    const next = reducer(state, { type: 'delete_project', id: 'prj_1' });

    expect(next.terminal?.map((line) => line.id)).toEqual(['t3']);
    expect(next.terminal?.[0]?.text).toBe('keep me\n');
  });

  it('removes only the deleted session terminal lines on delete_session', () => {
    const state = baseState({
      projects: [project('prj_1')],
      sessions: [session('ses_1', 'prj_1'), session('ses_2', 'prj_1')],
      terminal: [
        { id: 't1', session_id: 'ses_1', stream: 'stdout', text: 'a\n' },
        { id: 't2', session_id: 'ses_2', stream: 'stdout', text: 'b\n' },
      ],
    });

    const next = reducer(state, { type: 'delete_session', id: 'ses_1' });

    expect(next.terminal?.map((line) => line.id)).toEqual(['t2']);
    expect(next.terminal?.[0]?.text).toBe('b\n');
  });
});

describe('local file version cap', () => {
  it('keeps only the newest MAX_LOCAL_FILE_VERSIONS per file and leaves other files intact', () => {
    const state = baseState({
      files: [file('fil_a', 'ses_1', { content: 'v20' }), file('fil_b', 'ses_1', { content: 'b' })],
      file_versions: [
        ...versionsFor('fil_a', MAX_LOCAL_FILE_VERSIONS),
        ...versionsFor('fil_b', 3),
      ],
    });
    const savedContent = 'saved v21';
    const next = reducer(state, {
      type: 'apply_file_save',
      file: file('fil_a', 'ses_1', { content: savedContent, size_bytes: savedContent.length }),
      version: version('fil_a', MAX_LOCAL_FILE_VERSIONS + 1),
    });

    const aVersions = next.file_versions?.filter((v) => v.file_id === 'fil_a') ?? [];
    expect(aVersions).toHaveLength(MAX_LOCAL_FILE_VERSIONS);
    expect(aVersions.map((v) => v.version)).toEqual(
      Array.from({ length: MAX_LOCAL_FILE_VERSIONS }, (_, i) => i + 2),
    );
    expect(aVersions.some((v) => v.version === 1)).toBe(false);
    expect(aVersions.some((v) => v.version === MAX_LOCAL_FILE_VERSIONS + 1)).toBe(true);
    expect(next.file_versions?.filter((v) => v.file_id === 'fil_b')).toHaveLength(3);
    expect(next.files.find((f) => f.id === 'fil_a')?.content).toBe(savedContent);
  });

  it('applies the same cap when appending a rollback version', () => {
    const state = baseState({
      files: [file('fil_a', 'ses_1', { content: 'v20' })],
      file_versions: versionsFor('fil_a', MAX_LOCAL_FILE_VERSIONS),
    });
    const rolledBack = 'rollback content';
    const next = reducer(state, {
      type: 'apply_file_rollback',
      file: file('fil_a', 'ses_1', { content: rolledBack, size_bytes: rolledBack.length }),
      version: version('fil_a', MAX_LOCAL_FILE_VERSIONS + 1),
    });

    const aVersions = next.file_versions ?? [];
    expect(aVersions).toHaveLength(MAX_LOCAL_FILE_VERSIONS);
    expect(aVersions.map((v) => v.version)).toEqual(
      Array.from({ length: MAX_LOCAL_FILE_VERSIONS }, (_, i) => i + 2),
    );
    expect(aVersions.some((v) => v.version === 1)).toBe(false);
    expect(next.files.find((f) => f.id === 'fil_a')?.content).toBe(rolledBack);
  });

  it('does not duplicate an already recorded version id', () => {
    const state = baseState({
      files: [file('fil_a', 'ses_1', { content: 'v1' })],
      file_versions: [version('fil_a', 1)],
    });
    const next = reducer(state, {
      type: 'apply_file_save',
      file: file('fil_a', 'ses_1', { content: 'v1' }),
      version: version('fil_a', 1),
    });
    expect(next.file_versions).toHaveLength(1);
  });

  it('capFileVersions returns the original list when within the cap', () => {
    const list = versionsFor('fil_a', 5);
    expect(capFileVersions(list, 'fil_a')).toBe(list);
  });
});
