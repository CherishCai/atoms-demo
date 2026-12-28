import { act, fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { redo, undo } from '@codemirror/commands';
import { foldAll, foldedRanges, language, unfoldAll } from '@codemirror/language';
import { openSearchPanel, searchPanelOpen } from '@codemirror/search';
import { EditorSelection, EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { CodeEditor } from '@/components/panel/code/CodeEditor';
import { SourceCodeView } from '@/components/panel/code/SourceCodeView';
import type { CodeTab } from '@/components/panel/code/types';

function viewFor(element: Element): EditorView {
  const content = element.classList.contains('cm-content')
    ? (element as HTMLElement)
    : element.querySelector<HTMLElement>('.cm-content');
  const view = EditorView.findFromDOM(content ?? (element as HTMLElement));
  if (!view) throw new Error('CodeMirror view not found');
  return view;
}

describe('CodeEditor (CodeMirror 6)', () => {
  it('mounts line numbers, fold gutter, bracket matching and syntax highlighting', () => {
    render(
      <CodeEditor
        value={'pub struct Task {\n    id: String,\n}'}
        onChange={vi.fn()}
        language="rust"
      />,
    );
    const editor = screen.getByLabelText('编辑文件内容');
    const view = viewFor(editor);
    expect(editor).toHaveAttribute('contenteditable', 'true');
    expect(document.querySelector('.cm-editor')).not.toBeNull();
    expect(document.querySelector('.cm-lineNumbers')).not.toBeNull();
    expect(document.querySelector('.cm-foldGutter')).not.toBeNull();
    expect(view.state.facet(language)).toBeTruthy();
    expect(view.state.facet(EditorState.allowMultipleSelections)).toBe(true);
    expect(document.querySelectorAll('.cm-line span').length).toBeGreaterThan(0);
    expect(screen.getByTestId('code-editor')).toHaveAttribute('data-readonly', 'false');
  });

  it('supports undo and redo through the history stack', () => {
    const onChange = vi.fn();
    render(<CodeEditor value="const a = 1;" onChange={onChange} language="typescript" />);
    const view = viewFor(screen.getByLabelText('编辑文件内容'));

    act(() => {
      view.dispatch({ changes: { from: 0, to: 0, insert: '// note\n' }, userEvent: 'input.type' });
    });
    expect(view.state.doc.toString()).toBe('// note\nconst a = 1;');
    expect(onChange).toHaveBeenLastCalledWith('// note\nconst a = 1;');

    act(() => {
      expect(undo(view)).toBe(true);
    });
    expect(view.state.doc.toString()).toBe('const a = 1;');
    expect(onChange).toHaveBeenLastCalledWith('const a = 1;');

    act(() => {
      expect(redo(view)).toBe(true);
    });
    expect(view.state.doc.toString()).toBe('// note\nconst a = 1;');
  });

  it('opens the search panel and replaces all matches', () => {
    render(<CodeEditor value="hello world hello" onChange={vi.fn()} language="text" />);
    const view = viewFor(screen.getByLabelText('编辑文件内容'));
    act(() => {
      openSearchPanel(view);
    });
    expect(searchPanelOpen(view.state)).toBe(true);
    const panel = document.querySelector('.cm-search');
    expect(panel).not.toBeNull();
    const searchInput = panel?.querySelector<HTMLInputElement>('input[name="search"]');
    const replaceInput = panel?.querySelector<HTMLInputElement>('input[name="replace"]');
    expect(searchInput).not.toBeNull();
    expect(replaceInput).not.toBeNull();

    fireEvent.change(searchInput!, { target: { value: 'hello' } });
    fireEvent.change(replaceInput!, { target: { value: 'hi' } });
    const replaceAll = panel?.querySelector<HTMLButtonElement>('button[name="replaceAll"]');
    expect(replaceAll).not.toBeNull();
    fireEvent.click(replaceAll!);
    expect(view.state.doc.toString()).toBe('hi world hi');
  });

  it('supports multiple cursors and simultaneous editing', () => {
    render(<CodeEditor value="abcdef" onChange={vi.fn()} language="text" />);
    const view = viewFor(screen.getByLabelText('编辑文件内容'));
    act(() => {
      view.dispatch({
        selection: EditorSelection.create([EditorSelection.cursor(0), EditorSelection.cursor(3)]),
      });
    });
    expect(view.state.selection.ranges).toHaveLength(2);
    act(() => {
      view.dispatch(view.state.replaceSelection('X'));
    });
    expect(view.state.doc.toString()).toBe('XabcXdef');
  });

  it('folds and unfolds code regions', () => {
    render(
      <CodeEditor
        value={'function f() {\n  const a = 1;\n  return a;\n}\nconst after = 2;'}
        onChange={vi.fn()}
        language="typescript"
      />,
    );
    const view = viewFor(screen.getByLabelText('编辑文件内容'));
    act(() => {
      expect(foldAll(view)).toBe(true);
    });
    expect(foldedRanges(view.state).size).toBeGreaterThan(0);
    act(() => {
      expect(unfoldAll(view)).toBe(true);
    });
    expect(foldedRanges(view.state).size).toBe(0);
  });

  it('syncs external value, language, wrap and readOnly changes without recreating the view', () => {
    const onChange = vi.fn();
    const { rerender } = render(
      <CodeEditor value="hello world" onChange={onChange} language="typescript" />,
    );
    const editor = screen.getByLabelText('编辑文件内容');
    const view = viewFor(editor);
    act(() => {
      view.dispatch({ selection: { anchor: 5 } });
    });

    rerender(
      <CodeEditor value="hello brave world" onChange={onChange} language="python" wrap readOnly />,
    );
    expect(viewFor(screen.getByLabelText('编辑文件内容'))).toBe(view);
    expect(view.state.doc.toString()).toBe('hello brave world');
    expect(view.state.selection.main.head).toBe(5);
    expect(onChange).not.toHaveBeenCalled();
    expect(view.contentDOM.classList.contains('cm-lineWrapping')).toBe(true);
    expect(screen.getByLabelText('编辑文件内容')).toHaveAttribute('contenteditable', 'false');
    expect(screen.getByLabelText('编辑文件内容')).toHaveAttribute('aria-busy', 'true');

    rerender(
      <CodeEditor value="hello brave world" onChange={onChange} language="python" wrap={false} />,
    );
    expect(viewFor(screen.getByLabelText('编辑文件内容'))).toBe(view);
    expect(view.contentDOM.classList.contains('cm-lineWrapping')).toBe(false);
    expect(screen.getByLabelText('编辑文件内容')).toHaveAttribute('contenteditable', 'true');
  });

  it('does not call onSave for Mod-s while readOnly', () => {
    const onSave = vi.fn();
    const { rerender } = render(
      <CodeEditor value="abc" onChange={vi.fn()} onSave={onSave} readOnly language="text" />,
    );
    const editor = screen.getByLabelText('编辑文件内容');
    fireEvent.keyDown(editor, { key: 's', metaKey: true });
    expect(onSave).not.toHaveBeenCalled();

    rerender(
      <CodeEditor value="abc" onChange={vi.fn()} onSave={onSave} readOnly={false} language="text" />,
    );
    fireEvent.keyDown(editor, { key: 's', metaKey: true });
    expect(onSave).toHaveBeenCalledTimes(1);
  });
});

describe('SourceCodeView (CodeMirror 6)', () => {
  const rustTab: CodeTab = {
    id: 'fil_rust',
    name: 'main.rs',
    path: 'src/main.rs',
    language: 'rust',
    content: 'pub struct Task {\n    id: String,\n}',
    kind: 'file',
  };

  it('renders a read-only highlighted viewer with line numbers and fold gutter', () => {
    render(
      <SourceCodeView active={rustTab} displayContent={rustTab.content} wrap={false} formatted={false} />,
    );
    const content = document.querySelector<HTMLElement>('.cm-content');
    expect(content).not.toBeNull();
    const view = viewFor(content!);
    expect(content).toHaveAttribute('contenteditable', 'false');
    expect(document.querySelector('.cm-editor')).not.toBeNull();
    expect(document.querySelector('.cm-lineNumbers')).not.toBeNull();
    expect(document.querySelector('.cm-foldGutter')).not.toBeNull();
    expect(view.state.facet(language)).toBeTruthy();
    expect(document.querySelectorAll('.cm-line span').length).toBeGreaterThan(0);
  });

  it('streams content updates through transactions and keeps the view instance', () => {
    const { rerender } = render(
      <SourceCodeView active={rustTab} displayContent={rustTab.content} wrap={false} formatted={false} />,
    );
    const content = document.querySelector<HTMLElement>('.cm-content')!;
    const view = viewFor(content);
    const streaming = `${rustTab.content}\n// streaming tail`;
    rerender(
      <SourceCodeView
        active={{ ...rustTab, streaming: true }}
        displayContent={streaming}
        wrap={false}
        formatted={false}
      />,
    );
    expect(viewFor(document.querySelector<HTMLElement>('.cm-content')!)).toBe(view);
    expect(view.state.doc.toString()).toBe(streaming);
    expect(document.querySelector('.stream-caret-dark')).not.toBeNull();
  });

  it('updates wrap and formatting through transactions without rebuilding the view', () => {
    const { rerender } = render(
      <SourceCodeView active={rustTab} displayContent={rustTab.content} wrap={false} formatted={false} />,
    );
    const content = document.querySelector<HTMLElement>('.cm-content')!;
    const view = viewFor(content);
    rerender(
      <SourceCodeView active={rustTab} displayContent={rustTab.content} wrap formatted />,
    );
    expect(viewFor(document.querySelector<HTMLElement>('.cm-content')!)).toBe(view);
    expect(view.contentDOM.classList.contains('cm-lineWrapping')).toBe(true);
    expect(document.querySelector('[data-wrap="on"]')).not.toBeNull();
    expect(document.querySelector('[data-formatted="true"]')).not.toBeNull();
  });
});
