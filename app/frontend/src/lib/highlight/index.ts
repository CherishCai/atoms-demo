/**
 * Lightweight per-line syntax highlighter for the code panel (no external dependency).
 *
 * Tokens carry a semantic kind; the panel maps kinds to dark-theme colors. The tokenizer
 * highlights comments, strings, numbers, keywords, types, properties, variables and markup
 * inside a single line. Covered languages: Rust, TypeScript / JavaScript, JSON, Markdown, HTML,
 * CSS, Python, Shell, SQL, TOML and YAML; unknown languages fall back to TypeScript keywords.
 */
import type { Token, TokenKind } from './types';
import { tokenizeCode } from './code';
import { tokenizeMarkdown } from './markdown';
import { tokenizeHtml } from './html';
import { tokenizeCss } from './css';

export type { TokenKind } from './types';
export type { Token } from './types';
export { LANGUAGE_LABELS, normalizeLanguage, languageLabel } from './types';

/** Tokenizes one line according to the artifact language. */
export function tokenizeLine(line: string, language: string): Token[] {
  if (!line) return [{ text: '', kind: 'plain' }];
  if (language === 'markdown') return tokenizeMarkdown(line);
  if (language === 'html') return tokenizeHtml(line);
  if (language === 'css') return tokenizeCss(line);
  return tokenizeCode(line, language);
}

/** Dark-theme colors (VS Code Dark+ inspired) for each token kind. */
export const TOKEN_COLORS: Record<TokenKind, string> = {
  plain: '#D4D4D4',
  comment: '#6A9955',
  string: '#CE9178',
  keyword: '#569CD6',
  type: '#4EC9B0',
  number: '#B5CEA8',
  property: '#9CDCFE',
  punctuation: '#808080',
  heading: '#DCDCAA',
  meta: '#C586C0',
};
