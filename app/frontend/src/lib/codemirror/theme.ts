import { HighlightStyle, syntaxHighlighting } from '@codemirror/language';
import { EditorView } from '@codemirror/view';
import { tags } from '@lezer/highlight';

const MONO_FONT = "'JetBrains Mono', ui-monospace, SFMono-Regular, Menlo, Consolas, monospace";

/** VS Code Dark+ inspired syntax palette shared with the legacy highlighter colors. */
export const codePanelHighlightStyle = HighlightStyle.define([
  {
    tag: [tags.comment, tags.lineComment, tags.blockComment, tags.docComment],
    color: '#6A9955',
    fontStyle: 'italic',
  },
  {
    tag: [tags.string, tags.special(tags.string), tags.regexp, tags.escape, tags.url],
    color: '#CE9178',
  },
  {
    tag: [
      tags.keyword,
      tags.controlKeyword,
      tags.operatorKeyword,
      tags.definitionKeyword,
      tags.moduleKeyword,
      tags.self,
    ],
    color: '#569CD6',
  },
  {
    tag: [
      tags.typeName,
      tags.className,
      tags.namespace,
      tags.tagName,
      tags.standard(tags.typeName),
    ],
    color: '#4EC9B0',
  },
  {
    tag: [tags.number, tags.bool, tags.null, tags.atom],
    color: '#B5CEA8',
  },
  {
    tag: [
      tags.propertyName,
      tags.attributeName,
      tags.definition(tags.propertyName),
      tags.function(tags.variableName),
    ],
    color: '#9CDCFE',
  },
  {
    tag: [tags.variableName, tags.labelName, tags.constant(tags.variableName)],
    color: '#9CDCFE',
  },
  {
    tag: [tags.operator, tags.punctuation, tags.bracket, tags.separator],
    color: '#808080',
  },
  {
    tag: [tags.meta, tags.annotation, tags.processingInstruction, tags.documentMeta],
    color: '#C586C0',
  },
  {
    tag: [
      tags.heading,
      tags.heading1,
      tags.heading2,
      tags.heading3,
      tags.heading4,
      tags.heading5,
      tags.heading6,
    ],
    color: '#DCDCAA',
    fontWeight: 'bold',
  },
  { tag: tags.strong, fontWeight: 'bold' },
  { tag: tags.emphasis, fontStyle: 'italic' },
  { tag: tags.link, color: '#3794FF', textDecoration: 'underline' },
  { tag: tags.monospace, color: '#CE9178' },
  { tag: tags.invalid, color: '#F44747' },
]);

export const codePanelSyntaxHighlighting = syntaxHighlighting(codePanelHighlightStyle);

/** Dark editor chrome matching the code panel's existing visual language. */
export const codePanelTheme = EditorView.theme(
  {
    '&': {
      height: '100%',
      minHeight: '360px',
      backgroundColor: '#1e1e1e',
      color: '#d4d4d4',
      fontSize: '12.5px',
    },
    '&.cm-focused': { outline: 'none' },
    '.cm-scroller': {
      fontFamily: MONO_FONT,
      fontVariantNumeric: 'tabular-nums',
      lineHeight: '1.6',
      overflow: 'auto',
    },
    '.cm-content': {
      padding: '8px 0',
      caretColor: '#aeafad',
      minHeight: '100%',
    },
    '.cm-line': { padding: '0 12px 0 4px' },
    '.cm-gutters': {
      backgroundColor: '#1e1e1e',
      color: '#6e7681',
      border: 'none',
      paddingLeft: '4px',
    },
    '.cm-lineNumbers .cm-gutterElement': {
      padding: '0 12px 0 4px',
      minWidth: '44px',
      textAlign: 'right',
    },
    '.cm-activeLine': { backgroundColor: 'rgba(255,255,255,0.03)' },
    '.cm-activeLineGutter': { backgroundColor: 'transparent', color: '#c5c5c5' },
    '.cm-selectionBackground, .cm-content ::selection': { backgroundColor: '#264f78' },
    '&.cm-focused .cm-selectionBackground': { backgroundColor: '#264f78' },
    '.cm-cursor, .cm-dropCursor': { borderLeftColor: '#aeafad' },
    '.cm-matchingBracket, &.cm-focused .cm-matchingBracket': {
      backgroundColor: 'rgba(78,201,176,0.18)',
      outline: '1px solid rgba(78,201,176,0.55)',
    },
    '.cm-nonmatchingBracket': { backgroundColor: 'rgba(244,135,113,0.2)' },
    '.cm-foldGutter .cm-gutterElement': {
      color: '#6e7681',
      padding: '0 2px 0 4px',
      cursor: 'pointer',
    },
    '.cm-foldGutter .cm-gutterElement:hover': { color: '#d4d4d4' },
    '.cm-foldPlaceholder': {
      backgroundColor: '#2d2d2d',
      border: '1px solid #3c3c3c',
      color: '#9d9d9d',
      padding: '0 6px',
      margin: '0 4px',
      borderRadius: '3px',
    },
    '.cm-searchMatch': {
      backgroundColor: 'rgba(59,130,246,0.25)',
      outline: '1px solid rgba(59,130,246,0.6)',
    },
    '.cm-searchMatch.cm-searchMatch-selected': {
      backgroundColor: 'rgba(245,158,11,0.35)',
    },
    '.cm-selectionMatch': { backgroundColor: 'rgba(59,130,246,0.16)' },
    '.cm-panels': {
      backgroundColor: '#252526',
      color: '#d4d4d4',
      borderColor: '#3c3c3c',
    },
    '.cm-panels.cm-panels-top': { borderBottom: '1px solid #3c3c3c' },
    '.cm-panels.cm-panels-bottom': { borderTop: '1px solid #3c3c3c' },
    '.cm-textfield': {
      backgroundColor: '#1e1e1e',
      color: '#d4d4d4',
      border: '1px solid #3c3c3c',
      borderRadius: '3px',
      padding: '2px 6px',
      fontSize: '12px',
    },
    '.cm-button': {
      backgroundColor: '#333',
      backgroundImage: 'none',
      color: '#d4d4d4',
      border: '1px solid #3c3c3c',
      borderRadius: '3px',
      fontSize: '12px',
      cursor: 'pointer',
    },
    '.cm-button:hover': { backgroundColor: '#3c3c3c' },
    '.cm-tooltip': {
      backgroundColor: '#252526',
      color: '#d4d4d4',
      border: '1px solid #3c3c3c',
    },
  },
  { dark: true },
);
