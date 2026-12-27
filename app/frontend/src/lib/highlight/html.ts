import type { Token, TokenKind } from './types';
import { mergeToken } from './types';

/** Tokenizes one line of HTML: tags, attributes, strings, comments and doctype. */
export function tokenizeHtml(line: string): Token[] {
  const out: Token[] = [];
  const push = (text: string, kind: TokenKind) => mergeToken(out, text, kind);
  let i = 0;
  while (i < line.length) {
    const lt = line.indexOf('<', i);
    if (lt === -1) {
      push(line.slice(i), 'plain');
      break;
    }
    if (lt > i) push(line.slice(i, lt), 'plain');
    if (line.startsWith('<!--', lt)) {
      const end = line.indexOf('-->', lt + 4);
      const stop = end === -1 ? line.length : end + 3;
      push(line.slice(lt, stop), 'comment');
      i = stop;
      continue;
    }
    // Find tag end outside quotes.
    let j = lt + 1;
    let quote = '';
    while (j < line.length) {
      const c = line[j];
      if (quote) {
        if (c === quote) quote = '';
      } else if (c === '"' || c === "'") {
        quote = c;
      } else if (c === '>') {
        j += 1;
        break;
      }
      j += 1;
    }
    const tag = line.slice(lt, j);
    if (/^<!/.test(tag)) {
      push(tag, 'meta');
      i = j;
      continue;
    }
    let k = 0;
    let expectTagName = true;
    while (k < tag.length) {
      const ch = tag[k];
      if (ch === '<' || ch === '>' || ch === '/' || ch === '=') {
        push(ch, 'punctuation');
        k += 1;
      } else if (ch === '"' || ch === "'") {
        let e = k + 1;
        while (e < tag.length && tag[e] !== ch) e += 1;
        e = Math.min(e + 1, tag.length);
        push(tag.slice(k, e), 'string');
        k = e;
      } else if (/\s/.test(ch)) {
        push(ch, 'plain');
        k += 1;
      } else {
        let e = k + 1;
        while (e < tag.length && !/[\s<>/="']/.test(tag[e])) e += 1;
        const word = tag.slice(k, e);
        if (expectTagName) {
          push(word, 'type');
          expectTagName = false;
        } else {
          push(word, 'property');
        }
        k = e;
      }
    }
    i = j;
  }
  return out;
}
