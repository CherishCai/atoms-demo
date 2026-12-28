import { describe, expect, it } from 'vitest';
import { EditorState } from '@codemirror/state';
import { language, syntaxTree } from '@codemirror/language';
import { EditorView } from '@codemirror/view';
import { languageExtension, syncDocument } from '@/lib/codemirror';

const SAMPLES: Record<string, string> = {
  rust: 'pub struct Task {\n    id: String,\n}',
  typescript: 'const x: number = 1;',
  javascript: 'function f() { return 1; }',
  json: '{"a": 1}',
  markdown: '# 标题\n\n**粗体** 与 `code`',
  html: '<div class="a">x</div>',
  css: '.card { color: #fff; }',
  python: 'def f(x):\n    return x',
  shell: 'export PATH=$HOME/bin',
  sql: 'SELECT * FROM projects',
  toml: '[package]\nname = "demo"',
  yaml: 'name: demo\nitems:\n  - a',
};

describe('codemirror language extensions', () => {
  it('activates a parser for every supported code panel language', () => {
    for (const [lang, sample] of Object.entries(SAMPLES)) {
      const state = EditorState.create({
        doc: sample,
        extensions: [languageExtension(lang)],
      });
      expect(state.facet(language), `${lang} parser`).toBeTruthy();
      expect(syntaxTree(state).length, `${lang} syntax tree`).toBeGreaterThan(0);
    }
  });

  it('normalizes language aliases before selecting a parser', () => {
    for (const alias of ['ts', 'tsx', 'js', 'jsx', 'rs', 'py', 'sh', 'bash', 'yml', 'md', 'htm', 'jsonc']) {
      const state = EditorState.create({
        doc: 'const a = 1;',
        extensions: [languageExtension(alias)],
      });
      expect(state.facet(language), `${alias} alias parser`).toBeTruthy();
    }
  });

  it('leaves plain text and unknown languages readable without a parser', () => {
    for (const lang of ['text', '', 'unknown-lang']) {
      const state = EditorState.create({
        doc: 'plain words',
        extensions: [languageExtension(lang)],
      });
      expect(state.facet(language)).toBeNull();
      expect(syntaxTree(state).length).toBe(0);
    }
  });
});

describe('syncDocument', () => {
  function createView(doc: string): EditorView {
    return new EditorView({
      state: EditorState.create({ doc }),
      parent: document.createElement('div'),
    });
  }

  it('skips transactions when the value is unchanged', () => {
    const view = createView('alpha');
    expect(syncDocument(view, 'alpha')).toBe(false);
    expect(view.state.doc.toString()).toBe('alpha');
    view.destroy();
  });

  it('applies incremental changes and preserves the cursor position', () => {
    const view = createView('alpha\nbeta');
    view.dispatch({ selection: { anchor: 2 } });
    expect(syncDocument(view, 'alpha\nbeta gamma')).toBe(true);
    expect(view.state.doc.toString()).toBe('alpha\nbeta gamma');
    expect(view.state.selection.main.head).toBe(2);

    expect(syncDocument(view, 'alpha\nbeta')).toBe(true);
    expect(view.state.doc.toString()).toBe('alpha\nbeta');
    view.destroy();
  });
});
