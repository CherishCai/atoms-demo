import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { CodePanel, type CodeTab } from '@/components/panel/CodePanel';
import type { FileVersion, FileVersionMeta } from '@/lib/types';

const tabs: CodeTab[] = [
  {
    id: 'fil_v',
    name: 'main.py',
    path: 'scripts/main.py',
    language: 'python',
    content: 'line1\nline2\nline3',
    kind: 'file',
  },
];

const meta: FileVersionMeta[] = [
  {
    id: 'filv_v_2',
    file_id: 'fil_v',
    version: 2,
    size_bytes: 17,
    source: 'tool',
    summary: '工具修改',
    created_at: '2026-01-01T00:02:00.000Z',
  },
  {
    id: 'filv_v_1',
    file_id: 'fil_v',
    version: 1,
    size_bytes: 16,
    source: 'model',
    summary: '模型生成文件',
    created_at: '2026-01-01T00:01:00.000Z',
  },
];

const v1: FileVersion = {
  ...meta[1],
  session_id: 'ses_v',
  content: 'line1\nold\nline3',
};

describe('CodePanel file version history', () => {
  it('lists versions, renders a unified diff against current content, and rolls back', async () => {
    const onListVersions = vi.fn().mockResolvedValue(meta);
    const onGetVersion = vi.fn().mockResolvedValue(v1);
    const rollbackMeta: FileVersionMeta = {
      id: 'filv_v_3',
      file_id: 'fil_v',
      version: 3,
      size_bytes: 16,
      source: 'rollback',
      summary: '回滚到 v1',
      created_at: '2026-01-01T00:03:00.000Z',
    };
    const onRollbackVersion = vi.fn().mockResolvedValue(rollbackMeta);

    render(
      <CodePanel
        tabs={tabs}
        activeId="fil_v"
        onSelect={vi.fn()}
        onCloseTab={vi.fn()}
        onClose={vi.fn()}
        onListVersions={onListVersions}
        onGetVersion={onGetVersion}
        onRollbackVersion={onRollbackVersion}
      />,
    );

    expect(screen.getByTestId('file-tree')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '查看历史版本' }));
    await waitFor(() => expect(onListVersions).toHaveBeenCalledWith('fil_v'));
    // Narrow layout: the file tree yields its width to the version/diff panel unless fullscreen.
    expect(screen.queryByTestId('file-tree')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '代码面板全屏' }));
    expect(screen.getByTestId('file-tree')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '退出代码面板全屏' }));
    expect(await screen.findByTestId('version-2')).toHaveTextContent('工具修改');
    expect(screen.getByTestId('version-1')).toHaveTextContent('模型生成文件');

    // Compare v1 with the current content to show line-based diff.
    fireEvent.click(screen.getByRole('button', { name: '对比 v1' }));
    await waitFor(() => expect(onGetVersion).toHaveBeenCalledWith('fil_v', 1));
    expect(await screen.findByTestId('code-diff')).toBeInTheDocument();
    expect(screen.getByTestId('diff-additions')).toHaveTextContent('+1');
    expect(screen.getByTestId('diff-deletions')).toHaveTextContent('-1');
    expect(screen.getByTestId('diff-add')).toHaveTextContent('line2');
    expect(screen.getByTestId('diff-remove')).toHaveTextContent('old');

    // Rollback requires inline confirmation and calls the callback.
    fireEvent.click(screen.getByRole('button', { name: '回滚到 v1' }));
    expect(screen.getByTestId('rollback-confirm')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '确认回滚' }));
    await waitFor(() => expect(onRollbackVersion).toHaveBeenCalledWith('fil_v', 1));
    // The rollback version from the callback is prepended without refetching a stale list.
    expect(await screen.findByTestId('version-3')).toHaveTextContent('回滚到 v1');
    expect(onListVersions).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('rollback-confirm')).not.toBeInTheDocument();
    expect(screen.queryByTestId('code-diff')).not.toBeInTheDocument();
  });

  it('hides the history button when no version callbacks are provided', () => {
    render(
      <CodePanel
        tabs={tabs}
        activeId="fil_v"
        onSelect={vi.fn()}
        onCloseTab={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    expect(screen.queryByRole('button', { name: '查看历史版本' })).not.toBeInTheDocument();
  });

  it('closes the version history drawer when entering edit mode', async () => {
    const onListVersions = vi.fn().mockResolvedValue(meta);
    render(
      <CodePanel
        tabs={tabs}
        activeId="fil_v"
        onSelect={vi.fn()}
        onCloseTab={vi.fn()}
        onClose={vi.fn()}
        onListVersions={onListVersions}
        onSaveContent={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: '查看历史版本' }));
    await waitFor(() => expect(onListVersions).toHaveBeenCalledWith('fil_v'));
    expect(screen.getByTestId('file-history-panel')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '编辑文件' }));
    expect(screen.queryByTestId('file-history-panel')).not.toBeInTheDocument();
    expect(screen.getByLabelText('编辑文件内容')).toBeInTheDocument();
  });
});
