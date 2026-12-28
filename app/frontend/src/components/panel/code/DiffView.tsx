import { useEffect, useMemo, useRef } from 'react';
import {
  Compartment,
  EditorState,
  RangeSetBuilder,
  type Range,
} from '@codemirror/state';
import {
  Decoration,
  EditorView,
  GutterMarker,
  drawSelection,
  gutter,
} from '@codemirror/view';
import type { DiffLine } from '@/lib/diff';
import {
  codePanelSyntaxHighlighting,
  codePanelTheme,
  languageExtension,
} from '@/lib/codemirror';

interface DiffViewProps {
  compareVersion?: number;
  /** 自定义标题（用于写文件审批等场景）；缺省显示版本对比标题。 */
  title?: string;
  diffResult: DiffLine[];
  diffStat: { additions: number; deletions: number };
  language?: string;
  wrap?: boolean;
  onExit?: () => void;
  emptyMessage?: string;
}

const diffViewTheme = EditorView.theme(
  {
    '&': { height: 'auto', minHeight: '0' },
    '.cm-scroller': { overflow: 'visible' },
    '.cm-content': { paddingTop: '8px', paddingBottom: '8px' },
    '.cm-line.cm-diff-added': { backgroundColor: '#1e3a2a' },
    '.cm-line.cm-diff-removed': { backgroundColor: '#4b1818' },
    '.cm-diff-gutter': {
      backgroundColor: '#1e1e1e',
      color: '#6e7681',
      border: 'none',
    },
    '.cm-diff-gutter .cm-gutterElement': {
      padding: '0 6px 0 4px',
    },
    '.cm-diff-gutter-cell': {
      display: 'inline-flex',
      alignItems: 'center',
      gap: '4px',
      minWidth: '76px',
      justifyContent: 'flex-end',
      fontVariantNumeric: 'tabular-nums',
    },
    '.cm-diff-old-line, .cm-diff-new-line': {
      display: 'inline-block',
      width: '28px',
      textAlign: 'right',
    },
    '.cm-diff-sign': {
      display: 'inline-block',
      width: '12px',
      textAlign: 'center',
    },
    '.cm-diff-sign-added': { color: '#4ec9b0' },
    '.cm-diff-sign-removed': { color: '#f48771' },
  },
  { dark: true },
);

class DiffGutterMarker extends GutterMarker {
  constructor(
    private readonly oldLine: number | null,
    private readonly newLine: number | null,
    private readonly kind: DiffLine['kind'],
  ) {
    super();
  }

  eq(other: GutterMarker): boolean {
    return (
      other instanceof DiffGutterMarker &&
      other.oldLine === this.oldLine &&
      other.newLine === this.newLine &&
      other.kind === this.kind
    );
  }

  toDOM(): Node {
    const cell = document.createElement('span');
    cell.className = 'cm-diff-gutter-cell';
    cell.setAttribute('aria-hidden', 'true');
    const oldSpan = document.createElement('span');
    oldSpan.className = 'cm-diff-old-line';
    oldSpan.textContent = this.oldLine === null ? '' : String(this.oldLine);
    const newSpan = document.createElement('span');
    newSpan.className = 'cm-diff-new-line';
    newSpan.textContent = this.newLine === null ? '' : String(this.newLine);
    const sign = document.createElement('span');
    sign.className =
      this.kind === 'add'
        ? 'cm-diff-sign cm-diff-sign-added'
        : this.kind === 'remove'
          ? 'cm-diff-sign cm-diff-sign-removed'
          : 'cm-diff-sign';
    sign.textContent = this.kind === 'add' ? '+' : this.kind === 'remove' ? '-' : ' ';
    cell.append(oldSpan, newSpan, sign);
    return cell;
  }
}

function buildLineDecorations(diffResult: DiffLine[]): Range<Decoration>[] {
  const ranges: Range<Decoration>[] = [];
  let offset = 0;
  for (const line of diffResult) {
    const attributes: Record<string, string> = {
      'data-testid': `diff-${line.kind}`,
      'data-diff-kind': line.kind,
    };
    if (line.oldLine !== null) attributes['data-old-line'] = String(line.oldLine);
    if (line.newLine !== null) attributes['data-new-line'] = String(line.newLine);
    const spec: { attributes: Record<string, string>; class?: string } = { attributes };
    if (line.kind === 'add') spec.class = 'cm-diff-added';
    else if (line.kind === 'remove') spec.class = 'cm-diff-removed';
    ranges.push(Decoration.line(spec).range(offset));
    offset += line.text.length + 1;
  }
  return ranges;
}

/** Unified line diff between a historical version (or approval old/new) and current content. */
export function DiffView({
  compareVersion,
  title,
  diffResult,
  diffStat,
  language = 'text',
  wrap = false,
  onExit,
  emptyMessage = '该版本与当前内容一致',
}: DiffViewProps) {
  const heading =
    title ?? (compareVersion !== undefined ? `对比：v${compareVersion} → 当前` : '变更预览');
  const ariaLabel =
    compareVersion !== undefined
      ? `v${compareVersion} 与当前内容差异`
      : `${heading}差异`;
  const mountRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  const wrapRef = useRef(wrap);
  wrapRef.current = wrap;
  const wrapCompartment = useMemo(() => new Compartment(), []);

  useEffect(() => {
    const host = mountRef.current;
    if (!host || diffResult.length === 0) return;
    const docText = diffResult.map((line) => line.text).join('\n');
    const lineDecorations = buildLineDecorations(diffResult);
    const decorations = Decoration.set(lineDecorations, true);
    const markers = (view: EditorView) => {
      const builder = new RangeSetBuilder<GutterMarker>();
      for (let index = 1; index <= view.state.doc.lines; index += 1) {
        const line = view.state.doc.line(index);
        const item = diffResult[index - 1];
        if (!item) continue;
        builder.add(
          line.from,
          line.from,
          new DiffGutterMarker(item.oldLine, item.newLine, item.kind),
        );
      }
      return builder.finish();
    };

    const state = EditorState.create({
      doc: docText,
      extensions: [
        gutter({
          class: 'cm-diff-gutter',
          markers,
          initialSpacer: () => new DiffGutterMarker(999, 999, 'same'),
        }),
        drawSelection(),
        EditorState.readOnly.of(true),
        EditorState.tabSize.of(2),
        EditorView.editable.of(false),
        EditorView.contentAttributes.of({
          'aria-label': ariaLabel,
          'aria-readonly': 'true',
          spellcheck: 'false',
        }),
        codePanelSyntaxHighlighting,
        codePanelTheme,
        diffViewTheme,
        languageExtension(language),
        wrapCompartment.of(wrapRef.current ? EditorView.lineWrapping : []),
        EditorView.decorations.of(decorations),
      ],
    });
    const view = new EditorView({ state, parent: host });
    viewRef.current = view;
    return () => {
      view.destroy();
      viewRef.current = null;
    };
    // Recreate only when the diff payload, language or compared version changes.
  }, [diffResult, language, ariaLabel, wrapCompartment]);

  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    view.dispatch({
      effects: wrapCompartment.reconfigure(wrap ? EditorView.lineWrapping : []),
    });
  }, [wrap, wrapCompartment]);

  return (
    <div data-testid="code-diff" className="min-w-0">
      <div className="sticky top-0 z-10 flex flex-wrap items-center gap-2 border-b border-black/40 bg-[#252526] px-3 py-1.5 text-[11.5px] text-[#c5c5c5]">
        <span className="font-medium text-[#f3f3f3]">{heading}</span>
        <span className="font-mono-num text-[#4ec9b0]" data-testid="diff-additions">
          +{diffStat.additions}
        </span>
        <span className="font-mono-num text-[#f48771]" data-testid="diff-deletions">
          -{diffStat.deletions}
        </span>
        {onExit && (
          <button
            type="button"
            onClick={onExit}
            aria-label="退出对比"
            className="ml-auto rounded px-1.5 py-0.5 text-[11px] text-[#c5c5c5] transition-colors hover:bg-white/10 hover:text-white"
          >
            退出对比
          </button>
        )}
      </div>
      {diffResult.length === 0 ? (
        <p className="px-4 py-3 text-[12px] text-[#9d9d9d]">{emptyMessage}</p>
      ) : (
        <div ref={mountRef} className="min-w-0" data-testid="code-diff-editor" />
      )}
    </div>
  );
}
