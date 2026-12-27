import type { Token, TokenKind } from './types';

/** Tokenizes inline markdown (bold, inline code, links). */
function tokenizeInline(text: string, kind: TokenKind = 'plain'): Token[] {
  const out: Token[] = [];
  const re = /(`[^`]+`|\*\*[^*]+\*\*|\[[^\]]+\]\([^)]+\))/g;
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    if (m.index > last) out.push({ text: text.slice(last, m.index), kind });
    const part = m[0];
    if (part.startsWith('`')) out.push({ text: part, kind: 'string' });
    else if (part.startsWith('**')) out.push({ text: part, kind: 'type' });
    else out.push({ text: part, kind: 'meta' });
    last = m.index + part.length;
  }
  if (last < text.length) out.push({ text: text.slice(last), kind });
  return out;
}

export function tokenizeMarkdown(line: string): Token[] {
  const heading = /^(#{1,6}\s+)(.*)$/.exec(line);
  if (heading) {
    return [{ text: heading[1], kind: 'punctuation' }, ...tokenizeInline(heading[2], 'heading')];
  }
  if (/^\s*[-*+]\s+/.test(line) || /^\s*\d+\.\s+/.test(line)) {
    const m = /^(\s*(?:[-*+]|\d+\.)\s+)(.*)$/.exec(line)!;
    return [{ text: m[1], kind: 'punctuation' }, ...tokenizeInline(m[2])];
  }
  if (/^\s*\|.*\|\s*$/.test(line)) {
    return [{ text: line, kind: 'property' }];
  }
  if (/^\s*>/.test(line)) {
    return [{ text: line, kind: 'comment' }];
  }
  if (/^\s*```/.test(line)) {
    return [{ text: line, kind: 'meta' }];
  }
  return tokenizeInline(line);
}
