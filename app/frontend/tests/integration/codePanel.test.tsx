import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { useState } from 'react';
import { EditorView } from '@codemirror/view';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CodePanel, type CodeTab } from '@/components/panel/CodePanel';
import { confirmEditorLeave } from '@/lib/editorLeaveGuard';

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

afterEach(() => {
  vi.restoreAllMocks();
});

/** Returns the CodeMirror view backing a rendered editor or source view element. */
function viewForElement(element: HTMLElement): EditorView {
  const content = element.classList.contains('cm-content')
    ? element
    : element.querySelector<HTMLElement>('.cm-content');
  const view = EditorView.findFromDOM(content ?? element);
  if (!view) throw new Error('CodeMirror view not found');
  return view;
}

function editorText(element: HTMLElement): string {
  return viewForElement(element).state.doc.toString();
}

/** Replaces the full document through a CodeMirror transaction (equivalent to typing). */
function setEditorText(element: HTMLElement, value: string) {
  const view = viewForElement(element);
  act(() => {
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: value } });
  });
}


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
    expect(viewForElement(body).state.doc.lines).toBe(7);
    // Toggle back returns to the raw one-line content.
    fireEvent.click(formatButton);
    expect(viewForElement(body).state.doc.lines).toBe(1);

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
    expect(editorText(editor)).toBe(tabs[0].content);
    expect(screen.getByRole('button', { name: '保存文件内容' })).toBeDisabled();

    const updated = '# 调研报告\n\n## 背景\n已手动更新';
    setEditorText(editor, updated);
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
    setEditorText(editor, 'changed');
    fireEvent.keyDown(editor, { key: 's', metaKey: true });
    await waitFor(() => expect(onSaveContent).toHaveBeenCalledWith('fil_1', 'changed'));
    await waitFor(() =>
      expect(screen.queryByLabelText('编辑文件内容')).not.toBeInTheDocument(),
    );

    fireEvent.click(screen.getByRole('button', { name: '编辑文件' }));
    const secondEditor = screen.getByLabelText('编辑文件内容');
    setEditorText(secondEditor, 'discarded');
    fireEvent.click(screen.getByRole('button', { name: '取消编辑' }));
    expect(screen.queryByLabelText('编辑文件内容')).not.toBeInTheDocument();
    expect(screen.getByTestId('code-panel-body')).toHaveTextContent('# 调研报告');
    expect(onSaveContent).toHaveBeenCalledTimes(1);
  });

  it('keeps the editor open and shows the error when saving fails', async () => {
    const onSaveContent = vi.fn().mockRejectedValue(new Error('保存失败：磁盘只读'));
    setup({ onSaveContent });
    fireEvent.click(screen.getByRole('button', { name: '编辑文件' }));
    setEditorText(screen.getByLabelText('编辑文件内容'), 'v2');
    fireEvent.click(screen.getByRole('button', { name: '保存文件内容' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('保存失败：磁盘只读');
    expect(editorText(screen.getByLabelText('编辑文件内容'))).toBe('v2');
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
    vi.spyOn(window, 'confirm').mockReturnValue(true);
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
    setEditorText(editor, 'changed while saving');
    fireEvent.click(screen.getByRole('button', { name: '保存文件内容' }));
    expect(editor).toHaveAttribute('contenteditable', 'false');
    expect(editor).toHaveAttribute('aria-readonly', 'true');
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

const fileTreeFiles = [
  { id: 'fil_1', name: '调研报告.md', path: 'docs/调研报告.md', language: 'markdown' },
  { id: 'fil_2', name: 'models.rs', path: 'rust-backend/src/models.rs', language: 'rust' },
];

function enterEditAndChange(value: string) {
  fireEvent.click(screen.getByRole('button', { name: '编辑文件' }));
  const editor = screen.getByLabelText('编辑文件内容');
  setEditorText(editor, value);
  return editor;
}

describe('CodePanel unsaved draft guards', () => {
  it('asks before switching tabs, opening tree files, or closing the dirty tab and keeps the draft on cancel', () => {
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(false);
    const props = setup({
      onSaveContent: vi.fn(),
      onOpenFile: vi.fn(),
      files: fileTreeFiles,
    });
    enterEditAndChange('local draft');

    fireEvent.click(screen.getByRole('tab', { name: /models.rs/ }));
    expect(confirmSpy).toHaveBeenCalledTimes(1);
    expect(confirmSpy.mock.calls[0]?.[0]).toContain('未保存');
    expect(props.onSelect).not.toHaveBeenCalled();
    expect(editorText(screen.getByLabelText('编辑文件内容'))).toBe('local draft');

    const tree = screen.getByTestId('file-tree');
    fireEvent.click(within(tree).getByRole('button', { name: '打开文件 rust-backend/src/models.rs' }));
    expect(confirmSpy).toHaveBeenCalledTimes(2);
    expect(props.onOpenFile).not.toHaveBeenCalled();
    expect(editorText(screen.getByLabelText('编辑文件内容'))).toBe('local draft');

    fireEvent.click(screen.getByRole('button', { name: '关闭 调研报告.md' }));
    expect(confirmSpy).toHaveBeenCalledTimes(3);
    expect(props.onCloseTab).not.toHaveBeenCalled();
    expect(editorText(screen.getByLabelText('编辑文件内容'))).toBe('local draft');
  });

  it('discards the draft and invokes callbacks after confirming switch, tree open, or close', () => {
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(true);
    const props = setup({
      onSaveContent: vi.fn(),
      onOpenFile: vi.fn(),
      files: fileTreeFiles,
    });

    enterEditAndChange('draft 1');
    fireEvent.click(screen.getByRole('tab', { name: /models.rs/ }));
    expect(confirmSpy).toHaveBeenCalledTimes(1);
    expect(props.onSelect).toHaveBeenCalledWith('fil_2');
    expect(screen.queryByLabelText('编辑文件内容')).not.toBeInTheDocument();

    enterEditAndChange('draft 2');
    fireEvent.click(screen.getByRole('button', { name: '关闭 调研报告.md' }));
    expect(confirmSpy).toHaveBeenCalledTimes(2);
    expect(props.onCloseTab).toHaveBeenCalledWith('fil_1');
    expect(screen.queryByLabelText('编辑文件内容')).not.toBeInTheDocument();

    enterEditAndChange('draft 3');
    const tree = screen.getByTestId('file-tree');
    fireEvent.click(within(tree).getByRole('button', { name: '打开文件 rust-backend/src/models.rs' }));
    expect(confirmSpy).toHaveBeenCalledTimes(3);
    expect(props.onOpenFile).toHaveBeenCalledWith('fil_2');
    expect(screen.queryByLabelText('编辑文件内容')).not.toBeInTheDocument();
  });

  it('does not prompt when clean or when closing a non-active tab', () => {
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(false);
    const props = setup({
      onSaveContent: vi.fn(),
      onOpenFile: vi.fn(),
      files: fileTreeFiles,
    });

    fireEvent.click(screen.getByRole('tab', { name: /models.rs/ }));
    expect(confirmSpy).not.toHaveBeenCalled();
    expect(props.onSelect).toHaveBeenCalledWith('fil_2');

    fireEvent.click(screen.getByRole('button', { name: '编辑文件' }));
    const tree = screen.getByTestId('file-tree');
    fireEvent.click(within(tree).getByRole('button', { name: '打开文件 rust-backend/src/models.rs' }));
    expect(confirmSpy).not.toHaveBeenCalled();
    expect(props.onOpenFile).toHaveBeenCalledWith('fil_2');

    setEditorText(screen.getByLabelText('编辑文件内容'), 'dirty draft');
    fireEvent.click(screen.getByRole('button', { name: '关闭 models.rs' }));
    expect(confirmSpy).not.toHaveBeenCalled();
    expect(props.onCloseTab).toHaveBeenCalledWith('fil_2');
  });

  it('asks before closing the panel while dirty and keeps the draft on cancel', () => {
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(false);
    const props = setup({ onSaveContent: vi.fn() });
    enterEditAndChange('close draft');

    fireEvent.click(screen.getByRole('button', { name: '关闭代码面板' }));
    expect(confirmSpy).toHaveBeenCalledTimes(1);
    expect(confirmSpy.mock.calls[0]?.[0]).toContain('未保存');
    expect(props.onClose).not.toHaveBeenCalled();
    expect(editorText(screen.getByLabelText('编辑文件内容'))).toBe('close draft');

    confirmSpy.mockReturnValue(true);
    fireEvent.click(screen.getByRole('button', { name: '关闭代码面板' }));
    expect(confirmSpy).toHaveBeenCalledTimes(2);
    expect(props.onClose).toHaveBeenCalledTimes(1);
  });

  it('confirms before an external active-file switch and restores the draft on cancel', () => {
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(false);
    const onSaveContent = vi.fn();
    const onSelect = vi.fn();
    const base = {
      tabs,
      onSelect,
      onCloseTab: vi.fn(),
      onClose: vi.fn(),
      onSaveContent,
    };
    const { rerender } = render(<CodePanel {...base} activeId="fil_1" />);
    enterEditAndChange('external switch draft');

    rerender(<CodePanel {...base} activeId="fil_2" />);
    expect(confirmSpy).toHaveBeenCalledTimes(1);
    expect(onSelect).toHaveBeenCalledWith('fil_1');

    // 父级按 onSelect 切回原文件后草稿仍在。
    rerender(<CodePanel {...base} activeId="fil_1" />);
    expect(editorText(screen.getByLabelText('编辑文件内容'))).toBe('external switch draft');
  });

  it('keeps the draft when an external switch to a read-only file is cancelled', () => {
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(false);
    const onSaveContent = vi.fn();
    const onSelect = vi.fn();
    const streamingTabs = [tabs[0], { ...tabs[1], streaming: true }];
    const base = {
      tabs: streamingTabs,
      onSelect,
      onCloseTab: vi.fn(),
      onClose: vi.fn(),
      onSaveContent,
    };
    const { rerender } = render(<CodePanel {...base} activeId="fil_1" />);
    enterEditAndChange('draft before read-only switch');

    rerender(<CodePanel {...base} activeId="fil_2" />);
    expect(confirmSpy).toHaveBeenCalledTimes(1);
    expect(onSelect).toHaveBeenCalledWith('fil_1');

    rerender(<CodePanel {...base} activeId="fil_1" />);
    expect(editorText(screen.getByLabelText('编辑文件内容'))).toBe('draft before read-only switch');
  });

  it('keeps the draft and leave guards after cancelling an external switch to a read-only or tool tab', () => {
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(false);
    const onSaveContent = vi.fn();
    const onSelect = vi.fn();
    const streamingTab: CodeTab = { ...tabs[1], streaming: true };
    const toolTab: CodeTab = {
      id: 'tool_1',
      name: '工具调用',
      path: 'tool/1',
      language: 'text',
      content: 'tool output',
      kind: 'tool',
    };
    const base = {
      tabs: [tabs[0], streamingTab, toolTab],
      onSelect,
      onCloseTab: vi.fn(),
      onClose: vi.fn(),
      onSaveContent,
    };
    const { rerender } = render(<CodePanel {...base} activeId="fil_1" />);
    enterEditAndChange('draft before read-only switch');

    // 外部切到只读/流式页签：取消放弃草稿；父组件未按 onSelect 切回原文件。
    rerender(<CodePanel {...base} activeId="fil_2" />);
    expect(confirmSpy).toHaveBeenCalledTimes(1);
    expect(onSelect).toHaveBeenCalledWith('fil_1');

    // 草稿仍在：beforeunload 与命令式站内导航守卫仍然生效。
    const beforeUnload = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(beforeUnload);
    expect(beforeUnload.defaultPrevented).toBe(true);
    expect(confirmEditorLeave()).toBe(false);
    confirmSpy.mockClear();

    // 外部再切到工具页签并取消回退，草稿保护依旧生效。
    rerender(<CodePanel {...base} activeId="tool_1" />);
    expect(confirmSpy).toHaveBeenCalledTimes(1);
    expect(onSelect).toHaveBeenLastCalledWith('fil_1');
    const secondBeforeUnload = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(secondBeforeUnload);
    expect(secondBeforeUnload.defaultPrevented).toBe(true);
    expect(confirmEditorLeave()).toBe(false);

    // 切回原编辑文件时草稿仍完整保留。
    rerender(<CodePanel {...base} activeId="fil_1" />);
    expect(editorText(screen.getByLabelText('编辑文件内容'))).toBe('draft before read-only switch');
  });

  it('asks again and clears an unrecoverable draft when the edited file leaves the tabs', () => {
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(false);
    const onSaveContent = vi.fn();
    const thirdTab: CodeTab = {
      ...tabs[1],
      id: 'fil_3',
      name: 'other.rs',
      path: 'rust-backend/src/other.rs',
    };
    const remainingTabs = [tabs[1], thirdTab];
    const base = {
      onSelect: vi.fn(),
      onCloseTab: vi.fn(),
      onClose: vi.fn(),
      onSaveContent,
    };
    const { rerender } = render(<CodePanel {...base} tabs={tabs} activeId="fil_1" />);
    enterEditAndChange('orphan draft');

    // 原编辑文件已从 tabs 移除：第一次取消回退后无法恢复，需要再次明确确认。
    rerender(<CodePanel {...base} tabs={remainingTabs} activeId="fil_2" />);
    expect(confirmSpy).toHaveBeenCalledTimes(2);
    expect(confirmSpy.mock.calls[0]?.[0]).toContain('确定放弃并切换');
    expect(confirmSpy.mock.calls[1]?.[0]).toContain('无法恢复');

    // 第二次也取消：继续保留草稿保护。
    const beforeUnload = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(beforeUnload);
    expect(beforeUnload.defaultPrevented).toBe(true);
    expect(confirmEditorLeave()).toBe(false);

    // 再次外部切换并确认放弃：清理悬空编辑态与离开守卫。
    confirmSpy.mockReturnValue(true);
    rerender(<CodePanel {...base} tabs={remainingTabs} activeId="fil_3" />);
    expect(screen.queryByLabelText('编辑文件内容')).not.toBeInTheDocument();
    const afterDiscard = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(afterDiscard);
    expect(afterDiscard.defaultPrevented).toBe(false);
    expect(confirmEditorLeave()).toBe(true);
  });

  it('blocks saving while the edited file is streaming, including conflict-strip and Ctrl/Cmd+S', () => {
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(false);
    const onSaveContent = vi.fn().mockResolvedValue(undefined);
    const base = {
      tabs,
      activeId: 'fil_1',
      onSelect: vi.fn(),
      onCloseTab: vi.fn(),
      onClose: vi.fn(),
      onSaveContent,
    };
    const { rerender } = render(<CodePanel {...base} />);
    enterEditAndChange('local draft');

    // 同一文件被外部更新且进入 streaming：确认放弃时选择取消，保留只读编辑态。
    rerender(
      <CodePanel
        {...base}
        tabs={[{ ...tabs[0], content: '外部更新', streaming: true }, tabs[1]]}
      />,
    );
    expect(confirmSpy).toHaveBeenCalled();
    expect(screen.getByTestId('code-panel-conflict')).toBeInTheDocument();
    const stillSave = screen.getByRole('button', { name: '仍然保存' });
    expect(stillSave).toBeDisabled();
    expect(screen.getByRole('button', { name: '保存文件内容' })).toBeDisabled();

    const editor = screen.getByLabelText('编辑文件内容');
    fireEvent.keyDown(editor, { key: 's', metaKey: true });
    expect(onSaveContent).not.toHaveBeenCalled();
  });

  it('blocks browser history traversal with unsaved draft through the Navigation API', () => {
    const listeners = new Set<(event: Event) => void>();
    const fakeNavigation = {
      addEventListener: vi.fn((type: string, listener: EventListener) => {
        if (type === 'navigate') listeners.add(listener);
      }),
      removeEventListener: vi.fn((type: string, listener: EventListener) => {
        if (type === 'navigate') listeners.delete(listener);
      }),
    };
    Object.defineProperty(window, 'navigation', {
      configurable: true,
      value: fakeNavigation,
    });
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(false);
    try {
      setup({ onSaveContent: vi.fn() });
      fireEvent.click(screen.getByRole('button', { name: '编辑文件' }));
      setEditorText(screen.getByLabelText('编辑文件内容'), 'unsaved draft');
      expect(listeners.size).toBe(1);

      const blocked = Object.assign(new Event('navigate', { cancelable: true }), {
        navigationType: 'traverse',
        destination: { url: `${window.location.origin}/other` },
      });
      listeners.forEach((listener) => listener(blocked));
      expect(confirmSpy).toHaveBeenCalledTimes(1);
      expect(blocked.defaultPrevented).toBe(true);

      confirmSpy.mockReturnValue(true);
      const allowed = Object.assign(new Event('navigate', { cancelable: true }), {
        navigationType: 'traverse',
        destination: { url: `${window.location.origin}/other` },
      });
      listeners.forEach((listener) => listener(allowed));
      expect(allowed.defaultPrevented).toBe(false);

      const push = Object.assign(new Event('navigate', { cancelable: true }), {
        navigationType: 'push',
        destination: { url: `${window.location.origin}/other` },
      });
      listeners.forEach((listener) => listener(push));
      expect(push.defaultPrevented).toBe(false);

      fireEvent.click(screen.getByRole('button', { name: '取消编辑' }));
      expect(listeners.size).toBe(0);
    } finally {
      Reflect.deleteProperty(window, 'navigation');
    }
  });

  it('prevents beforeunload only while the draft is dirty', () => {
    setup({ onSaveContent: vi.fn() });

    const clean = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(clean);
    expect(clean.defaultPrevented).toBe(false);

    fireEvent.click(screen.getByRole('button', { name: '编辑文件' }));
    const unchanged = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(unchanged);
    expect(unchanged.defaultPrevented).toBe(false);

    setEditorText(screen.getByLabelText('编辑文件内容'), 'unsaved');
    const dirty = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(dirty);
    expect(dirty.defaultPrevented).toBe(true);

    fireEvent.click(screen.getByRole('button', { name: '取消编辑' }));
    const afterCancel = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(afterCancel);
    expect(afterCancel.defaultPrevented).toBe(false);
  });
});

const EXTERNAL_CONTENT = '# 调研报告\n\n## 背景\n外部更新内容';

function ExternalUpdatePanel({
  onSaveContent,
}: {
  onSaveContent: (fileId: string, content: string) => Promise<void>;
}) {
  const [content, setContent] = useState(tabs[0].content);
  return (
    <>
      <button type="button" onClick={() => setContent(EXTERNAL_CONTENT)}>
        模拟外部更新
      </button>
      <CodePanel
        tabs={[{ ...tabs[0], content }, tabs[1]]}
        activeId="fil_1"
        onSelect={vi.fn()}
        onCloseTab={vi.fn()}
        onClose={vi.fn()}
        onSaveContent={onSaveContent}
      />
    </>
  );
}

describe('CodePanel external update conflicts', () => {
  it('shows a conflict notice on external updates and requires confirmation before overwriting', async () => {
    const onSaveContent = vi.fn().mockResolvedValue(undefined);
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(false);
    render(<ExternalUpdatePanel onSaveContent={onSaveContent} />);

    enterEditAndChange('local draft');
    expect(screen.queryByTestId('code-panel-conflict')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '模拟外部更新' }));
    expect(screen.getByTestId('code-panel-conflict')).toHaveTextContent(
      '文件已被更新，继续保存将覆盖最新内容',
    );
    expect(editorText(screen.getByLabelText('编辑文件内容'))).toBe('local draft');

    const save = screen.getByRole('button', { name: '保存文件内容' });
    expect(save).not.toBeDisabled();
    fireEvent.click(save);
    expect(confirmSpy).toHaveBeenCalledTimes(1);
    expect(confirmSpy.mock.calls[0]?.[0]).toContain('覆盖最新内容');
    expect(onSaveContent).not.toHaveBeenCalled();
    expect(editorText(screen.getByLabelText('编辑文件内容'))).toBe('local draft');

    // 冲突条的“仍然保存”已由用户显式确认，不再重复弹窗，直接保存草稿。
    fireEvent.click(screen.getByRole('button', { name: '仍然保存' }));
    expect(confirmSpy).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(onSaveContent).toHaveBeenCalledWith('fil_1', 'local draft'));
    await waitFor(() =>
      expect(screen.queryByLabelText('编辑文件内容')).not.toBeInTheDocument(),
    );
    expect(screen.queryByTestId('code-panel-conflict')).not.toBeInTheDocument();
  });

  it('confirms before closing the out-of-date edit via the normal save button', async () => {
    const onSaveContent = vi.fn().mockResolvedValue(undefined);
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(true);
    render(<ExternalUpdatePanel onSaveContent={onSaveContent} />);

    enterEditAndChange('local draft');
    fireEvent.click(screen.getByRole('button', { name: '模拟外部更新' }));
    fireEvent.click(screen.getByRole('button', { name: '保存文件内容' }));
    expect(confirmSpy).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(onSaveContent).toHaveBeenCalledWith('fil_1', 'local draft'));
  });

  it('reloads the latest external content and discards the draft from the conflict notice', () => {
    const onSaveContent = vi.fn().mockResolvedValue(undefined);
    const confirmSpy = vi.spyOn(window, 'confirm');
    render(<ExternalUpdatePanel onSaveContent={onSaveContent} />);

    enterEditAndChange('local draft');
    fireEvent.click(screen.getByRole('button', { name: '模拟外部更新' }));
    expect(screen.getByTestId('code-panel-conflict')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '重新加载最新内容' }));
    expect(confirmSpy).not.toHaveBeenCalled();
    expect(onSaveContent).not.toHaveBeenCalled();
    expect(screen.queryByLabelText('编辑文件内容')).not.toBeInTheDocument();
    expect(screen.queryByTestId('code-panel-conflict')).not.toBeInTheDocument();
    expect(screen.getByTestId('code-panel-body')).toHaveTextContent('外部更新内容');
  });
});

describe('CodePanel on-demand content loading', () => {
  const pendingTab: CodeTab = { ...tabs[0], content: '' };

  function baseProps(overrides: Partial<React.ComponentProps<typeof CodePanel>> = {}) {
    return {
      tabs: [pendingTab],
      activeId: pendingTab.id,
      onSelect: vi.fn(),
      onCloseTab: vi.fn(),
      onClose: vi.fn(),
      onRun: vi.fn(),
      runBusy: false,
      onSaveContent: vi.fn().mockResolvedValue(undefined),
      ...overrides,
    };
  }

  it('loads pending content once, shows a loading placeholder and disables body-dependent actions', async () => {
    let resolveLoad!: () => void;
    const onLoadContent = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveLoad = resolve;
        }),
    );
    const props = baseProps({ onLoadContent });
    const { rerender } = render(<CodePanel {...props} />);

    expect(onLoadContent).toHaveBeenCalledTimes(1);
    expect(onLoadContent).toHaveBeenCalledWith(pendingTab.id);
    expect(screen.getByTestId('code-panel-content-loading')).toHaveTextContent(
      '正在加载文件内容…',
    );
    expect(screen.queryByRole('button', { name: '编辑文件' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '格式化代码' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: '复制文件内容' })).toBeDisabled();
    expect(screen.getByRole('button', { name: '复制文件内容' })).toHaveAttribute(
      'aria-disabled',
      'true',
    );
    expect(screen.getByRole('button', { name: '下载当前文件' })).toBeDisabled();
    expect(screen.getByRole('button', { name: '下载当前文件' })).toHaveAttribute(
      'aria-disabled',
      'true',
    );
    expect(screen.getByRole('button', { name: '运行当前文件' })).toBeDisabled();

    await act(async () => {
      resolveLoad();
    });
    rerender(<CodePanel {...props} tabs={[{ ...pendingTab, content: tabs[0].content }]} />);

    expect(screen.queryByTestId('code-panel-content-loading')).not.toBeInTheDocument();
    expect(screen.getByTestId('code-panel-body')).toHaveTextContent('# 调研报告');
    expect(screen.getByRole('button', { name: '编辑文件' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '复制文件内容' })).not.toBeDisabled();
    expect(screen.getByRole('button', { name: '复制文件内容' })).not.toHaveAttribute(
      'aria-disabled',
    );
    expect(screen.getByRole('button', { name: '下载当前文件' })).not.toBeDisabled();
    expect(screen.getByRole('button', { name: '下载当前文件' })).not.toHaveAttribute(
      'aria-disabled',
    );
    expect(onLoadContent).toHaveBeenCalledTimes(1);
  });

  it('does not request again after a successful load even when the file stays empty', async () => {
    const onLoadContent = vi.fn().mockResolvedValue(undefined);
    const props = baseProps({ onLoadContent });
    const { rerender } = render(<CodePanel {...props} />);

    await waitFor(() => expect(onLoadContent).toHaveBeenCalledTimes(1));
    await waitFor(() =>
      expect(screen.queryByTestId('code-panel-content-loading')).not.toBeInTheDocument(),
    );
    expect(screen.getByTestId('code-panel-body')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '编辑文件' })).toBeInTheDocument();
    expect(onLoadContent).toHaveBeenCalledTimes(1);

    rerender(<CodePanel {...props} />);
    expect(onLoadContent).toHaveBeenCalledTimes(1);
  });

  it('shows an error and retries the failed load', async () => {
    const onLoadContent = vi
      .fn()
      .mockRejectedValueOnce(new Error('后端暂不可用'))
      .mockResolvedValueOnce(undefined);
    const props = baseProps({ onLoadContent });
    const { rerender } = render(<CodePanel {...props} />);

    const alert = await screen.findByTestId('code-panel-content-error');
    expect(alert).toHaveTextContent('文件内容加载失败');
    expect(alert).toHaveTextContent('后端暂不可用');
    expect(screen.getByRole('button', { name: '复制文件内容' })).toBeDisabled();
    expect(screen.queryByRole('button', { name: '编辑文件' })).not.toBeInTheDocument();
    expect(onLoadContent).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: '重试加载文件内容' }));
    await waitFor(() => expect(onLoadContent).toHaveBeenCalledTimes(2));
    await waitFor(() =>
      expect(screen.queryByTestId('code-panel-content-error')).not.toBeInTheDocument(),
    );

    rerender(<CodePanel {...props} tabs={[{ ...pendingTab, content: tabs[0].content }]} />);
    expect(screen.getByTestId('code-panel-body')).toHaveTextContent('# 调研报告');
  });
});

describe('CodePanel large-file protection', () => {
  const LARGE_LINE_COUNT = 2000;
  const largeContent = Array.from({ length: LARGE_LINE_COUNT }, (_, i) => `const line_${i + 1} = ${i + 1};`).join('\n');
  const largeTab: CodeTab = {
    id: 'fil_large',
    name: 'huge.ts',
    path: 'src/huge.ts',
    language: 'typescript',
    content: largeContent,
    kind: 'file',
  };

  it('renders large files through CodeMirror with native viewport virtualization', () => {
    setup({ tabs: [largeTab], activeId: 'fil_large' });
    const body = screen.getByTestId('code-panel-body');
    expect(body.querySelector('[data-renderer="codemirror"]')).not.toBeNull();
    expect(body.querySelector('.cm-editor')).not.toBeNull();
    expect(body.querySelector('[data-highlighting="on"]')).not.toBeNull();
    const view = viewForElement(body);
    expect(view.state.doc.lines).toBe(LARGE_LINE_COUNT);
    expect(view.state.doc.line(201).text).toBe('const line_201 = 201;');
    // CodeMirror renders a viewport slice rather than one DOM node per line.
    expect(body.querySelectorAll('.cm-line').length).toBeLessThan(LARGE_LINE_COUNT);
  });

  it('renders small files fully with line numbers and wrap state', () => {
    setup();
    const body = screen.getByTestId('code-panel-body');
    expect(body.querySelector('[data-renderer="codemirror"]')).not.toBeNull();
    const view = viewForElement(body);
    expect(view.state.doc.lines).toBe(4);
    expect(view.state.doc.toString()).toBe(tabs[0].content);
    expect(body.querySelectorAll('.cm-lineNumbers .cm-gutterElement').length).toBeGreaterThan(0);
    expect(body.querySelector('[data-wrap="off"]')).not.toBeNull();
  });

  it('toggles line wrapping through a compartment without recreating the EditorView', () => {
    setup({ tabs: [largeTab], activeId: 'fil_large' });
    const body = screen.getByTestId('code-panel-body');
    const view = viewForElement(body);
    expect(view.contentDOM.classList.contains('cm-lineWrapping')).toBe(false);

    fireEvent.click(screen.getByRole('button', { name: '自动换行' }));
    expect(body.querySelector('[data-wrap="on"]')).not.toBeNull();
    expect(viewForElement(body)).toBe(view);
    expect(view.contentDOM.classList.contains('cm-lineWrapping')).toBe(true);

    fireEvent.click(screen.getByRole('button', { name: '自动换行' }));
    expect(body.querySelector('[data-wrap="off"]')).not.toBeNull();
    expect(viewForElement(body)).toBe(view);
    expect(view.contentDOM.classList.contains('cm-lineWrapping')).toBe(false);
  });

  it('highlights streaming files live and keeps the streaming indicator', () => {
    const streamingTab: CodeTab = {
      ...largeTab,
      streaming: true,
      content: Array.from({ length: 500 }, (_, i) => `line ${i + 1}`).join('\n'),
    };
    setup({ tabs: [streamingTab], activeId: streamingTab.id });
    const body = screen.getByTestId('code-panel-body');
    expect(body.querySelector('[data-renderer="codemirror"]')).not.toBeNull();
    expect(viewForElement(body).state.doc.lines).toBe(500);
  });

  it('turns off syntax parsing for extremely large readonly files', () => {
    const hugeTab: CodeTab = {
      ...largeTab,
      content: 'x'.repeat(500_001),
    };
    setup({ tabs: [hugeTab], activeId: 'fil_large' });
    const body = screen.getByTestId('code-panel-body');
    const wrapper = body.querySelector<HTMLElement>('[data-renderer="codemirror"]');
    expect(wrapper).toHaveAttribute('data-highlighting', 'off');
    expect(viewForElement(body).state.doc.length).toBe(500_001);
  });

  it('creates, renames and deletes files through the file management dialogs', async () => {
    const onCreateFile = vi.fn().mockResolvedValue({ id: 'fil_new' });
    const onOpenFile = vi.fn();
    const onRenameFile = vi.fn().mockResolvedValue(undefined);
    const onDeleteFile = vi.fn().mockResolvedValue(undefined);
    setup({ onCreateFile, onOpenFile, onRenameFile, onDeleteFile });

    // 新建文件：输入路径与初始内容，成功后自动打开新文件。
    fireEvent.click(screen.getByRole('button', { name: '新建文件' }));
    expect(screen.getByRole('heading', { name: '新建文件' })).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('文件路径'), {
      target: { value: 'notes/todo.md' },
    });
    fireEvent.change(screen.getByLabelText('初始内容（可选）'), {
      target: { value: '# Todo' },
    });
    fireEvent.click(screen.getByRole('button', { name: '创建文件' }));
    await waitFor(() =>
      expect(onCreateFile).toHaveBeenCalledWith({ path: 'notes/todo.md', content: '# Todo' }),
    );
    await waitFor(() => expect(onOpenFile).toHaveBeenCalledWith('fil_new'));
    await waitFor(() =>
      expect(screen.queryByTestId('new-file-dialog')).not.toBeInTheDocument(),
    );

    // 重命名：不含斜杠按 name 提交（保留原目录）。
    fireEvent.click(screen.getByRole('button', { name: '重命名文件 调研报告.md' }));
    fireEvent.change(screen.getByLabelText('新路径或文件名'), {
      target: { value: 'renamed.md' },
    });
    fireEvent.click(screen.getByRole('button', { name: '确认重命名' }));
    await waitFor(() =>
      expect(onRenameFile).toHaveBeenCalledWith('fil_1', { name: 'renamed.md' }),
    );
    await waitFor(() =>
      expect(screen.queryByTestId('rename-file-dialog')).not.toBeInTheDocument(),
    );

    // 含斜杠按完整 path 提交。
    fireEvent.click(screen.getByRole('button', { name: '重命名文件 调研报告.md' }));
    fireEvent.change(screen.getByLabelText('新路径或文件名'), {
      target: { value: 'docs/moved.md' },
    });
    fireEvent.click(screen.getByRole('button', { name: '确认重命名' }));
    await waitFor(() =>
      expect(onRenameFile).toHaveBeenLastCalledWith('fil_1', { path: 'docs/moved.md' }),
    );
    await waitFor(() =>
      expect(screen.queryByTestId('rename-file-dialog')).not.toBeInTheDocument(),
    );

    // 删除需确认。
    fireEvent.click(screen.getByRole('button', { name: '删除文件 调研报告.md' }));
    expect(screen.getByRole('heading', { name: '删除文件？' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '确认删除' }));
    await waitFor(() => expect(onDeleteFile).toHaveBeenCalledWith('fil_1'));
  });

  it('blocks closing the file dialog while an operation is pending', async () => {
    let resolveCreate!: (value: { id: string }) => void;
    const onCreateFile = vi.fn(
      (_input: { path: string; content?: string }) =>
        new Promise<{ id: string }>((resolve) => {
          resolveCreate = resolve;
        }),
    );
    setup({ onCreateFile });
    fireEvent.click(screen.getByRole('button', { name: '新建文件' }));
    fireEvent.change(screen.getByLabelText('文件路径'), {
      target: { value: 'docs/busy.md' },
    });
    fireEvent.click(screen.getByRole('button', { name: '创建文件' }));
    expect(screen.getByTestId('new-file-dialog')).toBeInTheDocument();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.getByTestId('new-file-dialog')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '关闭文件操作弹窗' })).toBeDisabled();
    await act(async () => {
      resolveCreate({ id: 'fil_busy' });
    });
    await waitFor(() =>
      expect(screen.queryByTestId('new-file-dialog')).not.toBeInTheDocument(),
    );
  });

  it('shows dialog errors and keeps the dialog open when file operations fail', async () => {
    const onCreateFile = vi.fn().mockRejectedValue(new Error('文件路径已存在'));
    setup({ onCreateFile });
    fireEvent.click(screen.getByRole('button', { name: '新建文件' }));
    fireEvent.change(screen.getByLabelText('文件路径'), { target: { value: 'docs/a.md' } });
    fireEvent.click(screen.getByRole('button', { name: '创建文件' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('文件路径已存在');
    expect(screen.getByTestId('new-file-dialog')).toBeInTheDocument();
  });

  it('confirms before discarding an unsaved draft on file actions and disables streaming actions', async () => {
    const onCreateFile = vi.fn().mockResolvedValue({ id: 'fil_new' });
    const onRenameFile = vi.fn().mockResolvedValue(undefined);
    const onDeleteFile = vi.fn().mockResolvedValue(undefined);
    const onSaveContent = vi.fn();
    setup({ onCreateFile, onRenameFile, onDeleteFile, onSaveContent });

    fireEvent.click(screen.getByRole('button', { name: '编辑文件' }));
    setEditorText(screen.getByLabelText('编辑文件内容'), 'draft change');

    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(false);
    fireEvent.click(screen.getByRole('button', { name: '新建文件' }));
    expect(confirmSpy).toHaveBeenCalledWith(expect.stringContaining('未保存'));
    expect(screen.queryByTestId('new-file-dialog')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '删除文件 调研报告.md' }));
    expect(screen.queryByTestId('delete-file-dialog')).not.toBeInTheDocument();

    confirmSpy.mockReturnValue(true);
    fireEvent.click(screen.getByRole('button', { name: '新建文件' }));
    expect(screen.getByTestId('new-file-dialog')).toBeInTheDocument();
  });

  it('disables rename and delete for a streaming file', () => {
    const streamingTab: CodeTab = { ...tabs[0], streaming: true };
    setup({
      tabs: [streamingTab],
      activeId: 'fil_1',
      onRenameFile: vi.fn(),
      onDeleteFile: vi.fn(),
    });
    expect(screen.getByRole('button', { name: '重命名文件 调研报告.md' })).toBeDisabled();
    expect(screen.getByRole('button', { name: '删除文件 调研报告.md' })).toBeDisabled();
  });
});
