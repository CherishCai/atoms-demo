import { useEffect, useMemo, useRef } from 'react';
import { defaultKeymap, history, historyKeymap } from '@codemirror/commands';
import {
  bracketMatching,
  foldGutter,
  foldKeymap,
  indentOnInput,
  indentUnit,
} from '@codemirror/language';
import { search, searchKeymap } from '@codemirror/search';
import { Compartment, EditorState, Prec } from '@codemirror/state';
import {
  drawSelection,
  dropCursor,
  EditorView,
  highlightActiveLine,
  highlightActiveLineGutter,
  keymap,
  lineNumbers,
  rectangularSelection,
} from '@codemirror/view';
import {
  codePanelSyntaxHighlighting,
  codePanelTheme,
  languageExtension,
  syncDocument,
} from '@/lib/codemirror';
import { cn } from '@/lib/utils';

interface CodeEditorProps {
  value: string;
  onChange: (value: string) => void;
  onSave?: () => void;
  language?: string;
  wrap?: boolean;
  readOnly?: boolean;
  ariaLabel?: string;
}

function contentAttributes(ariaLabel: string, readOnly: boolean): Record<string, string> {
  const attrs: Record<string, string> = {
    'aria-label': ariaLabel,
    spellcheck: 'false',
    autocorrect: 'off',
    autocapitalize: 'off',
  };
  if (readOnly) {
    attrs['aria-busy'] = 'true';
    attrs['aria-readonly'] = 'true';
  }
  return attrs;
}

/**
 * CodeMirror 6 based editor for manual file edits. The EditorView is created once per mount
 * and kept across React renders; external value / language / wrap / readOnly changes are
 * applied through transactions and compartments so cursor, selection and undo history survive.
 */
export function CodeEditor({
  value,
  onChange,
  onSave,
  language = 'text',
  wrap = false,
  readOnly = false,
  ariaLabel = '编辑文件内容',
}: CodeEditorProps) {
  const hostRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  const onSaveRef = useRef(onSave);
  onSaveRef.current = onSave;
  const readOnlyRef = useRef(readOnly);
  readOnlyRef.current = readOnly;
  const initialValueRef = useRef(value);
  const initialLanguageRef = useRef(language);
  const initialWrapRef = useRef(wrap);
  const initialReadOnlyRef = useRef(readOnly);
  const initialAriaLabelRef = useRef(ariaLabel);
  /** Last value emitted by this editor, so echoing parent updates skip O(n) doc comparison. */
  const lastValueRef = useRef(value);
  /** True while an external value transaction is being applied (suppresses onChange echo). */
  const applyingExternalValueRef = useRef(false);
  const compartments = useMemo(
    () => ({
      language: new Compartment(),
      wrap: new Compartment(),
      readOnly: new Compartment(),
      attributes: new Compartment(),
    }),
    [],
  );

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;

    const saveCommand = () => {
      // 只读/保存中不触发保存；由 CodePanel 的保存守卫决定是否真正提交。
      if (!readOnlyRef.current) onSaveRef.current?.();
      return true;
    };
    const saveKeymap = Prec.highest(
      keymap.of([
        { key: 'Mod-s', run: saveCommand },
        { key: 'Meta-s', run: saveCommand },
        { key: 'Ctrl-s', run: saveCommand },
      ]),
    );

    const state = EditorState.create({
      doc: initialValueRef.current,
      extensions: [
        lineNumbers(),
        highlightActiveLineGutter(),
        highlightActiveLine(),
        foldGutter(),
        bracketMatching(),
        history(),
        drawSelection(),
        dropCursor(),
        rectangularSelection(),
        EditorState.allowMultipleSelections.of(true),
        EditorState.tabSize.of(2),
        indentUnit.of('  '),
        indentOnInput(),
        search({ top: true }),
        codePanelSyntaxHighlighting,
        codePanelTheme,
        compartments.language.of(languageExtension(initialLanguageRef.current)),
        compartments.wrap.of(initialWrapRef.current ? EditorView.lineWrapping : []),
        compartments.readOnly.of([
          EditorState.readOnly.of(initialReadOnlyRef.current),
          EditorView.editable.of(!initialReadOnlyRef.current),
        ]),
        compartments.attributes.of(
          EditorView.contentAttributes.of(
            contentAttributes(initialAriaLabelRef.current, initialReadOnlyRef.current),
          ),
        ),
        saveKeymap,
        keymap.of([
          ...defaultKeymap,
          ...searchKeymap,
          ...historyKeymap,
          ...foldKeymap,
        ]),
        EditorView.updateListener.of((update) => {
          if (!update.docChanged) return;
          const next = update.state.doc.toString();
          lastValueRef.current = next;
          if (applyingExternalValueRef.current) return;
          onChangeRef.current(next);
        }),
      ],
    });

    const view = new EditorView({ state, parent: host });
    viewRef.current = view;
    return () => {
      view.destroy();
      viewRef.current = null;
    };
  }, [compartments]);

  // Sync external value changes (e.g. draft reset) without clobbering local typing/cursor.
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    if (value === lastValueRef.current) return;
    const previous = lastValueRef.current;
    applyingExternalValueRef.current = true;
    try {
      syncDocument(view, value, previous);
    } finally {
      applyingExternalValueRef.current = false;
    }
    lastValueRef.current = value;
  }, [value]);

  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    view.dispatch({
      effects: [
        compartments.readOnly.reconfigure([
          EditorState.readOnly.of(readOnly),
          EditorView.editable.of(!readOnly),
        ]),
        compartments.attributes.reconfigure(
          EditorView.contentAttributes.of(contentAttributes(ariaLabel, readOnly)),
        ),
      ],
    });
  }, [readOnly, ariaLabel, compartments]);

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
      effects: compartments.language.reconfigure(languageExtension(language)),
    });
  }, [language, compartments]);

  return (
    <div
      ref={hostRef}
      className={cn(
        'code-editor h-full min-h-[360px] min-w-0 font-mono-num',
        readOnly && 'cursor-wait opacity-90',
      )}
      data-testid="code-editor"
      data-readonly={readOnly ? 'true' : 'false'}
      data-wrap={wrap ? 'on' : 'off'}
    />
  );
}
