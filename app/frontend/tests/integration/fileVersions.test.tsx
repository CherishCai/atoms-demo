import { deferred } from '../helpers/async';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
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

  it('ignores a stale version list response after the drawer is closed and reopened', async () => {
    const first = deferred<FileVersionMeta[]>();
    const second = deferred<FileVersionMeta[]>();
    const onListVersions = vi
      .fn()
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);

    render(
      <CodePanel
        tabs={tabs}
        activeId="fil_v"
        onSelect={vi.fn()}
        onCloseTab={vi.fn()}
        onClose={vi.fn()}
        onListVersions={onListVersions}
        onGetVersion={vi.fn()}
        onRollbackVersion={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: '查看历史版本' }));
    expect(await screen.findByText('正在加载版本…')).toBeInTheDocument();
    // Closing invalidates the pending list request; reopening starts a newer one.
    fireEvent.click(screen.getByRole('button', { name: '关闭历史版本' }));
    expect(screen.queryByTestId('file-history-panel')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '查看历史版本' }));
    expect(await screen.findByText('正在加载版本…')).toBeInTheDocument();

    await act(async () => {
      second.resolve(meta);
      await second.promise;
    });
    expect(await screen.findByTestId('version-2')).toHaveTextContent('工具修改');
    expect(screen.queryByText('正在加载版本…')).not.toBeInTheDocument();

    // The older response resolves late with stale data and must be discarded.
    await act(async () => {
      first.resolve([{ ...meta[1], summary: '过期列表' }]);
      await first.promise;
    });
    expect(screen.getByTestId('version-1')).toHaveTextContent('模型生成文件');
    expect(screen.queryByText('过期列表')).not.toBeInTheDocument();
    expect(screen.getByTestId('version-2')).toHaveTextContent('工具修改');
    expect(screen.queryByText('正在加载版本…')).not.toBeInTheDocument();
  });

  it('keeps loading while an older version list request settles before the latest', async () => {
    const first = deferred<FileVersionMeta[]>();
    const second = deferred<FileVersionMeta[]>();
    const onListVersions = vi
      .fn()
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);

    render(
      <CodePanel
        tabs={tabs}
        activeId="fil_v"
        onSelect={vi.fn()}
        onCloseTab={vi.fn()}
        onClose={vi.fn()}
        onListVersions={onListVersions}
        onGetVersion={vi.fn()}
        onRollbackVersion={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: '查看历史版本' }));
    expect(await screen.findByText('正在加载版本…')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '关闭历史版本' }));
    fireEvent.click(screen.getByRole('button', { name: '查看历史版本' }));
    expect(await screen.findByText('正在加载版本…')).toBeInTheDocument();

    await act(async () => {
      first.resolve([meta[1]]);
      await first.promise;
    });
    // Still waiting for the latest request: the stale response neither renders nor clears loading.
    expect(screen.getByText('正在加载版本…')).toBeInTheDocument();
    expect(screen.queryByTestId('version-1')).not.toBeInTheDocument();

    await act(async () => {
      second.resolve(meta);
      await second.promise;
    });
    expect(await screen.findByTestId('version-2')).toBeInTheDocument();
    expect(screen.queryByText('正在加载版本…')).not.toBeInTheDocument();
  });

  it('ignores a stale version detail response after closing and reopening history', async () => {
    const staleDetail: FileVersion = {
      ...meta[1],
      session_id: 'ses_v',
      content: 'line1\nstale\nline3',
    };
    const freshDetail: FileVersion = {
      ...meta[0],
      session_id: 'ses_v',
      content: 'line1\nfresh\nline3',
    };
    const firstDetail = deferred<FileVersion>();
    const secondDetail = deferred<FileVersion>();
    const onGetVersion = vi
      .fn()
      .mockReturnValueOnce(firstDetail.promise)
      .mockReturnValueOnce(secondDetail.promise);

    render(
      <CodePanel
        tabs={tabs}
        activeId="fil_v"
        onSelect={vi.fn()}
        onCloseTab={vi.fn()}
        onClose={vi.fn()}
        onListVersions={vi.fn().mockResolvedValue(meta)}
        onGetVersion={onGetVersion}
        onRollbackVersion={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: '查看历史版本' }));
    expect(await screen.findByTestId('version-2')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '对比 v1' }));
    await waitFor(() => expect(onGetVersion).toHaveBeenCalledWith('fil_v', 1));

    // Closing invalidates the pending v1 detail request.
    fireEvent.click(screen.getByRole('button', { name: '关闭历史版本' }));
    fireEvent.click(screen.getByRole('button', { name: '查看历史版本' }));
    expect(await screen.findByTestId('version-2')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '对比 v2' }));
    await waitFor(() => expect(onGetVersion).toHaveBeenCalledWith('fil_v', 2));

    await act(async () => {
      secondDetail.resolve(freshDetail);
      await secondDetail.promise;
    });
    expect(await screen.findByTestId('diff-remove')).toHaveTextContent('fresh');
    expect(screen.getByRole('button', { name: '对比 v2' })).toHaveAttribute('aria-pressed', 'true');

    // The stale v1 response must not replace the newer v2 comparison.
    await act(async () => {
      firstDetail.resolve(staleDetail);
      await firstDetail.promise;
    });
    expect(screen.getByTestId('diff-remove')).toHaveTextContent('fresh');
    expect(screen.queryByText('stale')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: '对比 v2' })).toHaveAttribute('aria-pressed', 'true');
  });

  it('invalidates an in-flight rollback when the drawer closes', async () => {
    const rollback = deferred<FileVersionMeta>();
    const onRollbackVersion = vi.fn().mockReturnValue(rollback.promise);

    render(
      <CodePanel
        tabs={tabs}
        activeId="fil_v"
        onSelect={vi.fn()}
        onCloseTab={vi.fn()}
        onClose={vi.fn()}
        onListVersions={vi.fn().mockResolvedValue(meta)}
        onGetVersion={vi.fn()}
        onRollbackVersion={onRollbackVersion}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: '查看历史版本' }));
    expect(await screen.findByTestId('version-2')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '回滚到 v1' }));
    fireEvent.click(screen.getByRole('button', { name: '确认回滚' }));
    await waitFor(() => expect(onRollbackVersion).toHaveBeenCalledWith('fil_v', 1));

    fireEvent.click(screen.getByRole('button', { name: '关闭历史版本' }));
    fireEvent.click(screen.getByRole('button', { name: '查看历史版本' }));
    expect(await screen.findByTestId('version-2')).toBeInTheDocument();
    // Busy state was reset when the drawer closed.
    expect(screen.getByRole('button', { name: '回滚到 v1' })).toBeEnabled();

    await act(async () => {
      rollback.resolve({
        id: 'filv_v_3',
        file_id: 'fil_v',
        version: 3,
        size_bytes: 16,
        source: 'rollback',
        summary: '回滚到 v1',
        created_at: '2026-01-01T00:03:00.000Z',
      });
      await rollback.promise;
    });
    expect(screen.queryByTestId('version-3')).not.toBeInTheDocument();
    expect(screen.getByTestId('version-2')).toBeInTheDocument();
  });

  it('invalidates an in-flight version detail when entering edit mode closes history', async () => {
    const detail = deferred<FileVersion>();
    const onGetVersion = vi.fn().mockReturnValue(detail.promise);
    render(
      <CodePanel
        tabs={tabs}
        activeId="fil_v"
        onSelect={vi.fn()}
        onCloseTab={vi.fn()}
        onClose={vi.fn()}
        onListVersions={vi.fn().mockResolvedValue(meta)}
        onGetVersion={onGetVersion}
        onRollbackVersion={vi.fn()}
        onSaveContent={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: '查看历史版本' }));
    expect(await screen.findByTestId('version-2')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '对比 v1' }));
    await waitFor(() => expect(onGetVersion).toHaveBeenCalledWith('fil_v', 1));

    // Entering edit mode calls closeHistory, which must invalidate the pending detail request.
    fireEvent.click(screen.getByRole('button', { name: '编辑文件' }));
    expect(screen.queryByTestId('file-history-panel')).not.toBeInTheDocument();

    await act(async () => {
      detail.resolve(v1);
      await detail.promise;
    });
    fireEvent.click(screen.getByRole('button', { name: '取消编辑' }));
    expect(screen.queryByTestId('file-history-panel')).not.toBeInTheDocument();
    expect(screen.queryByTestId('diff-remove')).not.toBeInTheDocument();
    expect(screen.queryByText('old')).not.toBeInTheDocument();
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

  it('surfaces version list errors in the drawer instead of showing stale versions', async () => {
    render(
      <CodePanel
        tabs={tabs}
        activeId="fil_v"
        onSelect={vi.fn()}
        onCloseTab={vi.fn()}
        onClose={vi.fn()}
        onListVersions={vi.fn().mockRejectedValue(new Error('请求过于频繁'))}
        onGetVersion={vi.fn()}
        onRollbackVersion={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: '查看历史版本' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('请求过于频繁');
    expect(screen.queryByTestId('version-2')).not.toBeInTheDocument();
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
