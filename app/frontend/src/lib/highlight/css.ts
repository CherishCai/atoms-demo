import type { Token, TokenKind } from './types';
import { mergeToken } from './types';
import { KEYWORDS } from './code';

function cssSelectorTokens(text: string): Token[] {
  const out: Token[] = [];
  const push = (t: string, k: TokenKind) => mergeToken(out, t, k);
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '"' || ch === "'") {
      let j = i + 1;
      while (j < text.length && text[j] !== ch) j += 1;
      push(text.slice(i, Math.min(j + 1, text.length)), 'string');
      i = Math.min(j + 1, text.length);
    } else if (/[A-Za-z_-]/.test(ch)) {
      let j = i + 1;
      while (j < text.length && /[A-Za-z0-9_-]/.test(text[j])) j += 1;
      push(text.slice(i, j), 'type');
      i = j;
    } else if (/[.#>~+*,:[\]()]/.test(ch)) {
      push(ch, 'punctuation');
      i += 1;
    } else {
      push(ch, 'plain');
      i += 1;
    }
  }
  return out;
}

function cssDeclarationTokens(text: string): Token[] {
  const out: Token[] = [];
  const keywords = new Set(KEYWORDS.css);
  const push = (t: string, k: TokenKind) => mergeToken(out, t, k);
  let i = 0;
  let afterColon = false;
  while (i < text.length) {
    if (text.startsWith('/*', i)) {
      const end = text.indexOf('*/', i + 2);
      const stop = end === -1 ? text.length : end + 2;
      push(text.slice(i, stop), 'comment');
      i = stop;
      continue;
    }
    const ch = text[i];
    if (ch === '"' || ch === "'") {
      let j = i + 1;
      while (j < text.length && text[j] !== ch) j += 1;
      push(text.slice(i, Math.min(j + 1, text.length)), 'string');
      i = Math.min(j + 1, text.length);
    } else if (text.startsWith('!important', i)) {
      push('!important', 'meta');
      i += '!important'.length;
    } else if (ch === '#' && /[0-9A-Fa-f]{3}/.test(text.slice(i + 1, i + 4))) {
      let j = i + 1;
      while (j < text.length && /[0-9A-Fa-f]/.test(text[j])) j += 1;
      push(text.slice(i, j), 'number');
      i = j;
    } else if (/[0-9]/.test(ch) && (i === 0 || !/[A-Za-z0-9_-]/.test(text[i - 1]))) {
      let j = i + 1;
      while (j < text.length && /[0-9.%a-zA-Z]/.test(text[j])) j += 1;
      push(text.slice(i, j), 'number');
      i = j;
    } else if (/[A-Za-z_-]/.test(ch)) {
      let j = i + 1;
      while (j < text.length && /[A-Za-z0-9_-]/.test(text[j])) j += 1;
      const word = text.slice(i, j);
      const rest = text.slice(j);
      let kind: TokenKind = 'plain';
      if (!afterColon && /^\s*:/.test(rest)) kind = 'property';
      else if (keywords.has(word)) kind = 'keyword';
      else if (/^\s*\(/.test(rest)) kind = 'type';
      push(word, kind);
      i = j;
    } else if (ch === ':') {
      afterColon = true;
      push(ch, 'punctuation');
      i += 1;
    } else if (ch === ';' || ch === '{' || ch === '}') {
      afterColon = false;
      push(ch, 'punctuation');
      i += 1;
    } else if (/[(),]/.test(ch)) {
      push(ch, 'punctuation');
      i += 1;
    } else {
      push(ch, 'plain');
      i += 1;
    }
  }
  return out;
}

/** Tokenizes one line of CSS (selectors, declarations, at-rules, comments, colors). */
export function tokenizeCss(line: string): Token[] {
  const out: Token[] = [];
  const push = (t: string, k: TokenKind) => mergeToken(out, t, k);

  // At-rule line or selector/declaration split at the first `{`.
  const brace = line.indexOf('{');
  if (brace !== -1) {
    const before = line.slice(0, brace);
    const after = line.slice(brace + 1);
    const atMatch = /^(\s*)(@[\w-]+)/.exec(before);
    if (atMatch) {
      push(atMatch[1], 'plain');
      push(atMatch[2], 'meta');
      out.push(...cssSelectorTokens(before.slice(atMatch[0].length)));
    } else {
      out.push(...cssSelectorTokens(before));
    }
    push('{', 'punctuation');
    const close = after.lastIndexOf('}');
    const decl = close === -1 ? after : after.slice(0, close);
    out.push(...cssDeclarationTokens(decl));
    if (close !== -1) push('}', 'punctuation');
    return out;
  }

  const trimmed = line.trimStart();
  if (trimmed.startsWith('/*')) {
    push(line, 'comment');
    return out;
  }
  if (/^\s*[A-Za-z-]+\s*:/.test(line)) return cssDeclarationTokens(line);
  if (/^\s*@/.test(line)) {
    const atMatch = /^(\s*)(@[\w-]+)/.exec(line)!;
    push(atMatch[1], 'plain');
    push(atMatch[2], 'meta');
    out.push(...cssSelectorTokens(line.slice(atMatch[0].length)));
    return out;
  }
  return cssSelectorTokens(line);
}
