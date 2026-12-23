/**
 * File-tree helpers for the code panel: builds a nested folder/file tree from flat artifact
 * paths (e.g. `docs/调研报告.md`, `rust-backend/src/models.rs`) and filters it by search text.
 */
export interface FileTreeItem {
  id: string;
  name: string;
  path: string;
  language: string;
  streaming?: boolean;
}

export interface FileTreeNode {
  type: 'folder' | 'file';
  name: string;
  path: string;
  children: FileTreeNode[];
  file?: FileTreeItem;
}

function compareNodes(a: FileTreeNode, b: FileTreeNode): number {
  if (a.type !== b.type) return a.type === 'folder' ? -1 : 1;
  return a.name.localeCompare(b.name, 'zh-Hans-CN', { numeric: true });
}

function sortTree(nodes: FileTreeNode[]): void {
  nodes.sort(compareNodes);
  for (const node of nodes) {
    if (node.type === 'folder') sortTree(node.children);
  }
}

function cleanPath(path: string, fallback: string): string {
  const normalized = path.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '').trim();
  return normalized || fallback;
}

/** Builds a sorted tree (folders first) from flat file entries; duplicate paths are ignored. */
export function buildFileTree(items: FileTreeItem[]): FileTreeNode[] {
  const roots: FileTreeNode[] = [];
  const seen = new Set<string>();
  for (const item of items) {
    const fullPath = cleanPath(item.path, item.name);
    if (!fullPath || seen.has(fullPath)) continue;
    seen.add(fullPath);
    const segments = fullPath.split('/').filter(Boolean);
    if (segments.length === 0) continue;

    let level = roots;
    let prefix = '';
    segments.forEach((segment, index) => {
      prefix = prefix ? `${prefix}/${segment}` : segment;
      const isLeaf = index === segments.length - 1;
      if (isLeaf) {
        level.push({
          type: 'file',
          name: segment,
          path: prefix,
          children: [],
          file: { ...item, path: fullPath, name: item.name || segment },
        });
        return;
      }
      let folder = level.find((node) => node.type === 'folder' && node.name === segment);
      if (!folder) {
        folder = { type: 'folder', name: segment, path: prefix, children: [] };
        level.push(folder);
      }
      level = folder.children;
    });
  }
  sortTree(roots);
  return roots;
}

/** All folder paths in the tree (used to expand folders that match a search). */
export function collectFolderPaths(nodes: FileTreeNode[]): string[] {
  const out: string[] = [];
  const walk = (list: FileTreeNode[]) => {
    for (const node of list) {
      if (node.type === 'folder') {
        out.push(node.path);
        walk(node.children);
      }
    }
  };
  walk(nodes);
  return out;
}

/** Counts file leaves under the given nodes. */
export function countFiles(nodes: FileTreeNode[]): number {
  let count = 0;
  for (const node of nodes) {
    if (node.type === 'file') count += 1;
    else count += countFiles(node.children);
  }
  return count;
}

/**
 * Filters the tree by a case-insensitive query matched against file names and full paths.
 * A folder stays when its name matches (keeping all descendants) or when any descendant matches.
 */
export function filterFileTree(nodes: FileTreeNode[], query: string): FileTreeNode[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return nodes;
  const out: FileTreeNode[] = [];
  for (const node of nodes) {
    if (node.type === 'file') {
      const haystack = `${node.name} ${node.path}`.toLowerCase();
      if (haystack.includes(needle)) out.push(node);
      continue;
    }
    const folderMatches = `${node.name} ${node.path}`.toLowerCase().includes(needle);
    if (folderMatches) {
      out.push(node);
      continue;
    }
    const children = filterFileTree(node.children, needle);
    if (children.length > 0) out.push({ ...node, children });
  }
  return out;
}
