import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { useState } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { CodePanel, type CodeTab } from '@/components/panel/CodePanel';

const tabs: CodeTab[] = [
  {
    id: 'fil_1',
    name: '调研报告.md',
    path: 'docs/调研报告.md',
    language: 'markdown',
    content: '# 调研报告\n\n## 背景\n正文',
    kind: 'file',
  },
  {
    id: 'fil_2',
    name: 'models.rs',
    path: 'rust-backend/src/models.rs',
    language: 'rust',
    content: 'pub struct Task {\n    pub id: String,\n}',
    kind: 'file',
  },
];

function setup(overrides: Partial<React.ComponentProps<typeof CodePanel>> = {}) {
  const props = {
    tabs,
    activeId: 'fil_1',
    onSelect: vi.fn(),
    onCloseTab: vi.fn(),
    onClose: vi.fn(),
    onRun: vi.fn(),
    runBusy: false,
    ...overrides,
  };
  render(<CodePanel {...props} />);
  return props;
}

describe('CodePanel', () => {
  it('renders tabs, breadcrumb and line numbers for the active file', () => {
    setup();
    expect(screen.getByTestId('code-panel')).toBeInTheDocument();
    const fileTabs = screen.getAllByRole('tab');
    expect(fileTabs).toHaveLength(2);
    expect(fileTabs[0]).toHaveAttribute('aria-selected', 'true');
    expect(fileTabs[1]).toHaveAttribute('aria-selected', 'false');
    expect(within(fileTabs[0]).getByText('调研报告.md')).toBeInTheDocument();
    // inside the panel metadata row only, not the tab bar
    expect(screen.getByLabelText('行数')).toBeInTheDocument();
    expect(screen.getByTestId('code-panel-body')).toHaveTextContent('# 调研报告');
  });

  it('moves between file tabs with arrow keys and roving tabindex', () => {
    const props = setup();
    const first = screen.getByRole('tab', { name: /调研报告.md/ });
    const second = screen.getByRole('tab', { name: /models.rs/ });
    expect(first).toHaveAttribute('tabindex', '0');
    expect(second).toHaveAttribute('tabindex', '-1');
    fireEvent.keyDown(first, { key: 'ArrowRight' });
    expect(props.onSelect).toHaveBeenCalledWith('fil_2');
    fireEvent.keyDown(first, { key: 'End' });
    expect(props.onSelect).toHaveBeenCalledWith('fil_2');
    fireEvent.keyDown(second, { key: 'Home' });
    expect(props.onSelect).toHaveBeenCalledWith('fil_1');
  });

  it('selects a tab and closes a tab through callbacks', () => {
    const props = setup();
    fireEvent.click(screen.getByRole('tab', { name: /models.rs/ }));
    expect(props.onSelect).toHaveBeenCalledWith('fil_2');
    fireEvent.click(screen.getByRole('button', { name: '关闭 models.rs' }));
    expect(props.onCloseTab).toHaveBeenCalledWith('fil_2');
  });

  it('toggles markdown source and preview modes', () => {
    setup();
    const preview = screen.getByRole('button', { name: '预览' });
    fireEvent.click(preview);
    expect(preview).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('heading', { name: '调研报告' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '源码' }));
    expect(screen.getByTestId('code-panel-body')).toHaveTextContent('# 调研报告');
  });

  it('keeps a streaming markdown preview lightweight until the file settles', () => {
    const streamingTab: CodeTab = {
      ...tabs[0],
      streaming: true,
      content: '# 调研报告\n\n**正在写入**',
    };
    const props = {
      activeId: 'fil_1',
      onSelect: vi.fn(),
      onCloseTab: vi.fn(),
      onClose: vi.fn(),
      onRun: vi.fn(),
      runBusy: false,
    };
    const { container, rerender } = render(<CodePanel {...props} tabs={[streamingTab]} />);
    fireEvent.click(screen.getByRole('button', { name: '预览' }));

    const body = screen.getByTestId('code-panel-body');
    expect(body.querySelector('[data-streaming="true"]')).not.toBeNull();
    expect(screen.getByTestId('markdown-preview-streaming')).toHaveTextContent('**正在写入**');
    expect(screen.queryByRole('heading', { name: '调研报告' })).not.toBeInTheDocument();

    rerender(<CodePanel {...props} tabs={[{ ...streamingTab, streaming: false }]} />);
    expect(container.querySelector('[data-streaming="true"]')).toBeNull();
    expect(screen.getByRole('heading', { name: '调研报告' })).toBeInTheDocument();
  });

  it('blocks unsafe protocols in the markdown preview', () => {
    const unsafeTab: CodeTab = {
      ...tabs[0],
      content: '[bad](javascript:alert(1)) [also bad](data:text/html,<script>alert(1)</script>) [ok](https://example.com)',
    };
    setup({ tabs: [unsafeTab], activeId: 'fil_1' });
    fireEvent.click(screen.getByRole('button', { name: '预览' }));
    const body = screen.getByTestId('code-panel-body');
    expect(body.querySelectorAll('a[href^="javascript:"]')).toHaveLength(0);
    expect(body.querySelectorAll('a[href^="data:"]')).toHaveLength(0);
    expect(screen.getByText('bad')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'ok' })).toHaveAttribute('href', 'https://example.com');
  });

  it('runs the active file and disables the run button while busy or streaming', () => {
    const props = setup();
    fireEvent.click(screen.getByRole('button', { name: '运行当前文件' }));
    expect(props.onRun).toHaveBeenCalledWith(tabs[0]);

    const busy = setup({ runBusy: true });
    const runButtons = screen.getAllByRole('button', { name: '运行当前文件' });
    expect(runButtons[runButtons.length - 1]).toBeDisabled();
    expect(busy.onRun).toBeInstanceOf(Function);
  });

  it('shows a streaming badge and disables run while the file is still being written', () => {
    setup({
      tabs: [{ ...tabs[0], streaming: true, content: '' }],
      activeId: 'fil_1',
    });
    expect(screen.getByText('正在生成…')).toBeInTheDocument();
    expect(screen.getByTestId('code-panel-streaming')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '运行当前文件' })).toBeDisabled();
  });

  it('closes the panel from the close button', () => {
    const props = setup();
    fireEvent.click(screen.getByRole('button', { name: '关闭代码面板' }));
    expect(props.onClose).toHaveBeenCalled();
  });

  it('copies the active file content and shows the copied state', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    setup();
    fireEvent.click(screen.getByRole('button', { name: '复制文件内容' }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(tabs[0].content));
    expect(await screen.findByText('已复制')).toBeInTheDocument();
  });

  it('renders an empty hint when there are no tabs', () => {
    render(
      <CodePanel
        tabs={[]}
        activeId={null}
        onSelect={vi.fn()}
        onCloseTab={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    expect(screen.getByText('选择一个文件查看内容')).toBeInTheDocument();
  });

  it('builds a collapsible folder tree from file paths and opens files from it', () => {
    const props = setup({
      files: [
        { id: 'fil_1', name: '调研报告.md', path: 'docs/调研报告.md', language: 'markdown' },
        { id: 'fil_2', name: 'models.rs', path: 'rust-backend/src/models.rs', language: 'rust' },
        { id: 'fil_3', name: '评审报告.md', path: 'docs/评审报告.md', language: 'markdown' },
      ],
      onOpenFile: vi.fn(),
    });
    const tree = screen.getByTestId('file-tree');
    expect(tree).toHaveTextContent('docs');
    expect(tree).toHaveTextContent('rust-backend');
    // Folders start expanded.
    expect(within(tree).getByRole('button', { name: '收起目录 docs' })).toHaveAttribute(
      'aria-expanded',
      'true',
    );
    expect(within(tree).getByRole('button', { name: '打开文件 docs/评审报告.md' })).toBeInTheDocument();

    // Collapse a folder hides its children.
    fireEvent.click(within(tree).getByRole('button', { name: '收起目录 docs' }));
    expect(within(tree).queryByRole('button', { name: '打开文件 docs/评审报告.md' })).not.toBeInTheDocument();
    fireEvent.click(within(tree).getByRole('button', { name: '展开目录 docs' }));
    expect(within(tree).getByRole('button', { name: '打开文件 docs/评审报告.md' })).toBeInTheDocument();

    // Clicking a file opens it through the callback.
    fireEvent.click(within(tree).getByRole('button', { name: '打开文件 rust-backend/src/models.rs' }));
    expect(props.onOpenFile).toHaveBeenCalledWith('fil_2');
    // Active file is highlighted via aria-current.
    expect(within(tree).getByRole('button', { name: '打开文件 docs/调研报告.md' })).toHaveAttribute(
      'aria-current',
      'true',
    );
  });

  it('filters the file tree with the search box', () => {
    setup({
      files: [
        { id: 'fil_1', name: '调研报告.md', path: 'docs/调研报告.md', language: 'markdown' },
        { id: 'fil_2', name: 'models.rs', path: 'rust-backend/src/models.rs', language: 'rust' },
      ],
    });
    const tree = screen.getByTestId('file-tree');
    fireEvent.change(within(tree).getByLabelText('搜索文件'), { target: { value: 'models' } });
    expect(within(tree).getByRole('button', { name: '打开文件 rust-backend/src/models.rs' })).toBeInTheDocument();
    expect(within(tree).queryByRole('button', { name: '打开文件 docs/调研报告.md' })).not.toBeInTheDocument();

    fireEvent.change(within(tree).getByLabelText('搜索文件'), { target: { value: 'nope' } });
    expect(within(tree).getByText('没有匹配的文件')).toBeInTheDocument();
  });

  it('formats JSON and Rust content on toggle and toggles line wrapping', () => {
    const jsonTab: CodeTab = {
      id: 'fil_json',
      name: 'config.json',
      path: 'config.json',
      language: 'json',
      content: '{"name":"x","items":[1,2]}',
      kind: 'file',
    };
    setup({ tabs: [jsonTab], activeId: 'fil_json' });
    const formatButton = screen.getByRole('button', { name: '格式化代码' });
    expect(formatButton).toHaveAttribute('aria-pressed', 'false');
    fireEvent.click(formatButton);
    expect(formatButton).toHaveAttribute('aria-pressed', 'true');
    const body = screen.getByTestId('code-panel-body');
    expect(body).toHaveTextContent('"name": "x"');
    expect(body.querySelectorAll('[data-line-number]')).toHaveLength(7);
    // Toggle back returns to the raw one-line content.
    fireEvent.click(formatButton);
    expect(body.querySelectorAll('[data-line-number]')).toHaveLength(1);

    const wrapButton = screen.getByRole('button', { name: '自动换行' });
    expect(wrapButton).toHaveAttribute('aria-pressed', 'false');
    fireEvent.click(wrapButton);
    expect(wrapButton).toHaveAttribute('aria-pressed', 'true');
    expect(body.querySelector('[data-wrap="on"]')).not.toBeNull();
  });

  it('toggles code panel fullscreen and exits with Escape', () => {
    setup();
    const panel = screen.getByTestId('code-panel');
    const toggle = screen.getByRole('button', { name: '代码面板全屏' });
    expect(panel).toHaveAttribute('data-fullscreen', 'false');
    expect(panel).not.toHaveAttribute('role');
    expect(panel).not.toHaveAttribute('aria-modal');
    fireEvent.click(toggle);
    const exit = screen.getByRole('button', { name: '退出代码面板全屏' });
    expect(exit).toHaveAttribute('aria-pressed', 'true');
    expect(panel).toHaveAttribute('data-fullscreen', 'true');
    expect(panel.className).toContain('fixed');
    expect(panel).toHaveAttribute('role', 'dialog');
    expect(panel).toHaveAttribute('aria-modal', 'true');
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.getByRole('button', { name: '代码面板全屏' })).toHaveAttribute(
      'aria-pressed',
      'false',
    );
    expect(panel).toHaveAttribute('data-fullscreen', 'false');
    expect(panel).not.toHaveAttribute('role');
  });

  it('treats the narrow-view overlay as a modal dialog with focus trap and Esc close', () => {
    const listeners: Array<() => void> = [];
    const mql = {
      matches: true,
      media: '(max-width: 1023px)',
      onchange: null,
      addEventListener: (_type: string, cb: () => void) => listeners.push(cb),
      removeEventListener: (_type: string, cb: () => void) => {
        const i = listeners.indexOf(cb);
        if (i >= 0) listeners.splice(i, 1);
      },
      addListener: (cb: () => void) => listeners.push(cb),
      removeListener: (cb: () => void) => {
        const i = listeners.indexOf(cb);
        if (i >= 0) listeners.splice(i, 1);
      },
      dispatchEvent: () => true,
    };
    const originalMatchMedia = window.matchMedia;
    Object.defineProperty(window, 'matchMedia', {
      value: vi.fn().mockReturnValue(mql),
      configurable: true,
      writable: true,
    });
    try {
      const props = setup();
      const panel = screen.getByTestId('code-panel');
      expect(panel).toHaveAttribute('data-overlay', 'true');
      expect(panel).toHaveAttribute('role', 'dialog');
      expect(panel).toHaveAttribute('aria-modal', 'true');

      const focusables = Array.from(
        panel.querySelectorAll<HTMLElement>('button:not([disabled]), input:not([disabled])'),
      );
      expect(focusables.length).toBeGreaterThan(0);
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      expect(document.activeElement).toBe(first);
      // Shift+Tab from the first control wraps to the last one inside the dialog.
      first.focus();
      fireEvent.keyDown(window, { key: 'Tab', shiftKey: true });
      expect(document.activeElement).toBe(last);
      // Tab from the last control wraps back to the first.
      fireEvent.keyDown(window, { key: 'Tab' });
      expect(document.activeElement).toBe(first);

      fireEvent.keyDown(window, { key: 'Escape' });
      expect(props.onClose).toHaveBeenCalledTimes(1);
    } finally {
      Object.defineProperty(window, 'matchMedia', {
        value: originalMatchMedia,
        configurable: true,
        writable: true,
      });
    }
  });
});

describe('CodePanel editing', () => {
  it('edits and saves the active file through onSaveContent', async () => {
    const onSaveContent = vi.fn().mockResolvedValue(undefined);
    setup({ onSaveContent });

    expect(screen.queryByLabelText('编辑文件内容')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '编辑文件' }));
    const editor = screen.getByLabelText('编辑文件内容');
    expect(editor).toHaveValue(tabs[0].content);
    expect(screen.getByRole('button', { name: '保存文件内容' })).toBeDisabled();

    const updated = '# 调研报告\n\n## 背景\n已手动更新';
    fireEvent.change(editor, { target: { value: updated } });
    expect(screen.getByTestId('code-editor-dirty')).toHaveTextContent('未保存');
    expect(screen.getByRole('button', { name: '运行当前文件' })).toBeDisabled();
    const save = screen.getByRole('button', { name: '保存文件内容' });
    expect(save).not.toBeDisabled();
    fireEvent.click(save);

    await waitFor(() => expect(onSaveContent).toHaveBeenCalledWith('fil_1', updated));
    await waitFor(() =>
      expect(screen.queryByLabelText('编辑文件内容')).not.toBeInTheDocument(),
    );
  });

  it('supports Cmd/Ctrl+S to save and Cancel to discard edits', async () => {
    const onSaveContent = vi.fn().mockResolvedValue(undefined);
    setup({ onSaveContent });

    fireEvent.click(screen.getByRole('button', { name: '编辑文件' }));
    const editor = screen.getByLabelText('编辑文件内容');
    fireEvent.change(editor, { target: { value: 'changed' } });
    fireEvent.keyDown(editor, { key: 's', metaKey: true });
    await waitFor(() => expect(onSaveContent).toHaveBeenCalledWith('fil_1', 'changed'));
    await waitFor(() =>
      expect(screen.queryByLabelText('编辑文件内容')).not.toBeInTheDocument(),
    );

    fireEvent.click(screen.getByRole('button', { name: '编辑文件' }));
    const secondEditor = screen.getByLabelText('编辑文件内容');
    fireEvent.change(secondEditor, { target: { value: 'discarded' } });
    fireEvent.click(screen.getByRole('button', { name: '取消编辑' }));
    expect(screen.queryByLabelText('编辑文件内容')).not.toBeInTheDocument();
    expect(screen.getByTestId('code-panel-body')).toHaveTextContent('# 调研报告');
    expect(onSaveContent).toHaveBeenCalledTimes(1);
  });

  it('keeps the editor open and shows the error when saving fails', async () => {
    const onSaveContent = vi.fn().mockRejectedValue(new Error('保存失败：磁盘只读'));
    setup({ onSaveContent });
    fireEvent.click(screen.getByRole('button', { name: '编辑文件' }));
    fireEvent.change(screen.getByLabelText('编辑文件内容'), { target: { value: 'v2' } });
    fireEvent.click(screen.getByRole('button', { name: '保存文件内容' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('保存失败：磁盘只读');
    expect(screen.getByLabelText('编辑文件内容')).toHaveValue('v2');
  });

  it('hides the edit button for streaming files or when no save callback is provided', () => {
    setup({ onSaveContent: vi.fn() });
    expect(screen.getByRole('button', { name: '编辑文件' })).toBeInTheDocument();
    cleanup();

    const streamingTab: CodeTab = { ...tabs[0], streaming: true };
    render(
      <CodePanel
        tabs={[streamingTab]}
        activeId={streamingTab.id}
        onSelect={vi.fn()}
        onCloseTab={vi.fn()}
        onClose={vi.fn()}
        onSaveContent={vi.fn()}
      />,
    );
    expect(screen.queryByRole('button', { name: '编辑文件' })).not.toBeInTheDocument();
    cleanup();

    render(
      <CodePanel
        tabs={tabs}
        activeId={tabs[0].id}
        onSelect={vi.fn()}
        onCloseTab={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    expect(screen.queryByRole('button', { name: '编辑文件' })).not.toBeInTheDocument();
  });
});

function StatefulCodePanel({
  onSaveContent,
}: {
  onSaveContent: (fileId: string, content: string) => Promise<void>;
}) {
  const [activeId, setActiveId] = useState('fil_1');
  return (
    <CodePanel
      tabs={tabs}
      activeId={activeId}
      onSelect={setActiveId}
      onCloseTab={vi.fn()}
      onClose={vi.fn()}
      onSaveContent={onSaveContent}
    />
  );
}

describe('CodePanel async save guards', () => {
  it('makes the editor read-only while saving and keeps another file opened mid-save intact', async () => {
    let resolveSave!: () => void;
    const onSaveContent = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveSave = resolve;
        }),
    );
    render(<StatefulCodePanel onSaveContent={onSaveContent} />);

    fireEvent.click(screen.getByRole('button', { name: '编辑文件' }));
    const editor = screen.getByLabelText('编辑文件内容');
    fireEvent.change(editor, { target: { value: 'changed while saving' } });
    fireEvent.click(screen.getByRole('button', { name: '保存文件内容' }));
    expect(editor).toHaveAttribute('readonly');
    expect(screen.getByRole('button', { name: '取消编辑' })).toBeDisabled();

    // 保存请求尚未返回时切到另一个文件，随后完成保存：不得把新文件重置/写坏。
    fireEvent.click(screen.getByRole('tab', { name: /models.rs/ }));
    await waitFor(() =>
      expect(screen.getByTestId('code-panel-body')).toHaveTextContent('pub struct Task'),
    );
    await act(async () => {
      resolveSave();
    });
    expect(screen.queryByLabelText('编辑文件内容')).not.toBeInTheDocument();
    expect(screen.getByTestId('code-panel-body')).toHaveTextContent('pub struct Task');
    expect(screen.getByRole('button', { name: '编辑文件' })).toBeInTheDocument();
    expect(onSaveContent).toHaveBeenCalledWith('fil_1', 'changed while saving');
  });
});
