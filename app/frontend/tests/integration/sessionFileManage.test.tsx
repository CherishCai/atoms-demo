import { renderSessionPage } from '../helpers/render';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

describe('SessionPage code panel file management', () => {
  it('creates, renames and deletes workspace files from the code panel', async () => {
    renderSessionPage('ses_demo');
    fireEvent.click(screen.getByRole('tab', { name: /文件/ }));
    fireEvent.click(screen.getByRole('button', { name: '在代码面板打开 调研报告.md' }));
    const panel = await screen.findByTestId('code-panel');

    // 新建文件并自动在代码面板打开。
    fireEvent.click(within(panel).getByRole('button', { name: '新建文件' }));
    fireEvent.change(screen.getByLabelText('文件路径'), {
      target: { value: 'notes/new.md' },
    });
    fireEvent.change(screen.getByLabelText('初始内容（可选）'), {
      target: { value: '# 新文件' },
    });
    fireEvent.click(screen.getByRole('button', { name: '创建文件' }));
    await waitFor(() =>
      expect(within(panel).getByRole('tab', { name: /new\.md/ })).toBeInTheDocument(),
    );
    expect(within(panel).getByRole('button', { name: '打开文件 notes/new.md' })).toBeInTheDocument();
    await waitFor(() =>
      expect(screen.getByTestId('code-panel-body')).toHaveTextContent('# 新文件'),
    );

    // 重命名当前文件（完整路径）。
    fireEvent.click(within(panel).getByRole('button', { name: '重命名文件 new.md' }));
    fireEvent.change(screen.getByLabelText('新路径或文件名'), {
      target: { value: 'notes/renamed.md' },
    });
    fireEvent.click(screen.getByRole('button', { name: '确认重命名' }));
    await waitFor(() =>
      expect(within(panel).getByRole('button', { name: '打开文件 notes/renamed.md' })).toBeInTheDocument(),
    );
    expect(within(panel).getByRole('tab', { name: /renamed\.md/ })).toBeInTheDocument();
    expect(within(panel).queryByRole('button', { name: '打开文件 notes/new.md' })).not.toBeInTheDocument();

    // 删除当前文件并确认。
    fireEvent.click(within(panel).getByRole('button', { name: '删除文件 renamed.md' }));
    expect(screen.getByRole('heading', { name: '删除文件？' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '确认删除' }));
    await waitFor(() =>
      expect(within(panel).queryByRole('button', { name: '打开文件 notes/renamed.md' })).not.toBeInTheDocument(),
    );
    expect(within(panel).queryByRole('tab', { name: /renamed\.md/ })).not.toBeInTheDocument();
  });
});
