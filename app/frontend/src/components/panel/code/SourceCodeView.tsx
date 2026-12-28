import { memo, useEffect, useMemo, useRef } from 'react';
import { bracketMatching, foldGutter } from '@codemirror/language';
import { search, searchKeymap } from '@codemirror/search';
import { Compartment, EditorState } from '@codemirror/state';
import {
  drawSelection,
  EditorView,
  keymap,
  lineNumbers,
} from '@codemirror/view';
import {
  codePanelSyntaxHighlighting,
  codePanelTheme,
  languageExtension,
  syncDocument,
} from '@/lib/codemirror';
import { cn } from '@/lib/utils';
import type { CodeTab } from './types';

/** 超过该字符数的超大文件关闭语法解析与折叠，保留行号与只读浏览以避免解析开销。 */
export const MAX_HIGHLIGHTED_SOURCE_CHARS = 500_000;

interface SourceCodeViewProps {
  active: CodeTab;
  displayContent: string;
  wrap: boolean;
  formatted: boolean;
}

/**
 * Read-only CodeMirror 6 viewer for the active tab: line numbers, fold gutter,
 * bracket matching, syntax highlighting and search. CodeMirror virtualizes the
 * viewport natively, so large files stay responsive without manual windowing.
 */
export const SourceCodeView = memo(function SourceCodeView({
  active,
  displayContent,
  wrap,
  formatted,
}: SourceCodeViewProps) {
  const mountRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  const initialContentRef = useRef(displayContent);
  const initialLanguageRef = useRef(active.language);
  const initialWrapRef = useRef(wrap);
  const lastValueRef = useRef(displayContent);
  const activeNameRef = useRef(active.name);
  activeNameRef.current = active.name;
  const languageEnabled = displayContent.length <= MAX_HIGHLIGHTED_SOURCE_CHARS;
  const languageRef = useRef(active.language);
  languageRef.current = active.language;
  const languageEnabledRef = useRef(languageEnabled);
  languageEnabledRef.current = languageEnabled;
  const wrapRef = useRef(wrap);
  wrapRef.current = wrap;
  const initialNameRef = useRef(active.name);
  const compartments = useMemo(
    () => ({
      language: new Compartment(),
      wrap: new Compartment(),
      attributes: new Compartment(),
    }),
    [],
  );

  useEffect(() => {
    const host = mountRef.current;
    if (!host) return;
    const initialLanguage = initialLanguageRef.current;
    const initialHighlight =
      initialContentRef.current.length <= MAX_HIGHLIGHTED_SOURCE_CHARS;
    const state = EditorState.create({
      doc: initialContentRef.current,
      extensions: [
        lineNumbers(),
        foldGutter(),
        bracketMatching(),
        drawSelection(),
        EditorState.readOnly.of(true),
        EditorState.tabSize.of(2),
        EditorView.editable.of(false),
        compartments.attributes.of(
          EditorView.contentAttributes.of({
            'aria-label': `${initialNameRef.current} 内容`,
            'aria-readonly': 'true',
            spellcheck: 'false',
          }),
        ),
        search({ top: true }),
        codePanelSyntaxHighlighting,
        codePanelTheme,
        compartments.language.of(
          initialHighlight ? languageExtension(initialLanguage) : [],
        ),
        compartments.wrap.of(initialWrapRef.current ? EditorView.lineWrapping : []),
        keymap.of(searchKeymap),
      ],
    });
    const view = new EditorView({ state, parent: host });
    viewRef.current = view;
    return () => {
      view.destroy();
      viewRef.current = null;
    };
  }, [compartments]);

  // External content updates (file switch, streaming deltas, formatting) apply as
  // incremental transactions; streaming appends only replace the changed suffix.
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    if (displayContent === lastValueRef.current) return;
    syncDocument(view, displayContent, lastValueRef.current);
    lastValueRef.current = displayContent;
  }, [displayContent]);

  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    view.dispatch({
      effects: compartments.language.reconfigure(
        languageEnabled ? languageExtension(languageRef.current) : [],
      ),
    });
  }, [active.language, languageEnabled, compartments]);

  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    view.dispatch({
      effects: compartments.wrap.reconfigure(wrap ? EditorView.lineWrapping : []),
    });
  }, [wrap, compartments]);

  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    view.dispatch({
      effects: compartments.attributes.reconfigure(
        EditorView.contentAttributes.of({
          'aria-label': `${activeNameRef.current} 内容`,
          'aria-readonly': 'true',
          spellcheck: 'false',
        }),
      ),
    });
  }, [active.name, compartments]);

  // Switching tabs reuses the same EditorView: reset scroll position to the top of the new file.
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    view.scrollDOM.scrollTop = 0;
    view.scrollDOM.scrollLeft = 0;
  }, [active.id]);

  // Follow the write cursor while the agent streams a file.
  useEffect(() => {
    const view = viewRef.current;
    if (!view || !active.streaming) return;
    view.scrollDOM.scrollTop = view.scrollDOM.scrollHeight;
  }, [active.streaming, displayContent]);

  return (
    <div
      className={cn('relative flex h-full min-h-0 min-w-0 flex-col')}
      data-wrap={wrap ? 'on' : 'off'}
      data-formatted={formatted ? 'true' : 'false'}
      data-renderer="codemirror"
      data-highlighting={languageEnabled ? 'on' : 'off'}
    >
      {displayContent === '' && active.streaming && (
        <div className="px-4 py-2 text-[12px] text-[#9d9d9d]" data-testid="code-panel-streaming">
          正在写入文件…
        </div>
      )}
      <div ref={mountRef} className="min-h-0 min-w-0 flex-1" />
      {active.streaming && displayContent !== '' && (
        <span className="stream-caret-dark" aria-hidden />
      )}
    </div>
  );
});
