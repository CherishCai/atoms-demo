import { describe, expect, it } from 'vitest';
import {
  buildFileTree,
  collectFolderPaths,
  countFiles,
  filterFileTree,
  type FileTreeItem,
} from '@/lib/fileTree';

const items: FileTreeItem[] = [
  { id: 'f1', name: '调研报告.md', path: 'docs/调研报告.md', language: 'markdown' },
  { id: 'f2', name: 'models.rs', path: 'rust-backend/src/models.rs', language: 'rust' },
  { id: 'f3', name: '评审报告.md', path: 'docs/评审报告.md', language: 'markdown' },
  { id: 'f4', name: 'README.md', path: 'README.md', language: 'markdown' },
];

describe('fileTree', () => {
  it('builds a nested tree with folders first and files sorted inside each folder', () => {
    const tree = buildFileTree(items);
    expect(tree.map((n) => `${n.type}:${n.path}`)).toEqual([
      'folder:docs',
      'folder:rust-backend',
      'file:README.md',
    ]);
    const docs = tree[0];
    expect(docs.children.map((n) => n.path).sort()).toEqual([
      'docs/评审报告.md',
      'docs/调研报告.md',
    ].sort());
    const rust = tree[1];
    expect(rust.children).toHaveLength(1);
    expect(rust.children[0]).toMatchObject({ type: 'folder', name: 'src', path: 'rust-backend/src' });
    expect(rust.children[0].children[0]).toMatchObject({
      type: 'file',
      name: 'models.rs',
      path: 'rust-backend/src/models.rs',
    });
    expect(rust.children[0].children[0].file?.id).toBe('f2');
  });

  it('creates intermediate folders for deeply nested paths and ignores duplicate or empty paths', () => {
    const tree = buildFileTree([
      { id: 'a', name: 'a.ts', path: 'app/frontend/src/lib/a.ts', language: 'typescript' },
      { id: 'a2', name: 'a.ts', path: '/app/frontend/src/lib/a.ts', language: 'typescript' },
      { id: 'b', name: 'b.py', path: '', language: 'python' },
    ]);
    expect(countFiles(tree)).toBe(2);
    expect(countFiles([buildFileTree([{ id: 'x', name: 'x.py', path: '', language: 'python' }])[0]])).toBe(1);
    const deep = tree.find((n) => n.name === 'app');
    expect(deep?.children[0].name).toBe('frontend');
    expect(deep?.children[0].children[0].children[0].children[0].name).toBe('a.ts');
    expect(collectFolderPaths(tree)).toEqual([
      'app',
      'app/frontend',
      'app/frontend/src',
      'app/frontend/src/lib',
    ]);
  });

  it('filters by file name / path and keeps matching folders with their descendants', () => {
    const tree = buildFileTree(items);
    const byName = filterFileTree(tree, '评审');
    expect(byName.map((n) => n.path)).toEqual(['docs']);
    expect(byName[0].children.map((n) => n.name)).toEqual(['评审报告.md']);

    // A folder name match keeps every descendant.
    const byFolder = filterFileTree(tree, 'rust-backend');
    expect(byFolder.map((n) => n.path)).toEqual(['rust-backend']);
    expect(countFiles(byFolder)).toBe(1);

    const byPath = filterFileTree(tree, 'docs/调研');
    expect(byPath[0].children.map((n) => n.name)).toEqual(['调研报告.md']);

    expect(filterFileTree(tree, 'missing')).toEqual([]);
    expect(filterFileTree(tree, '   ')).toBe(tree);
  });
});
