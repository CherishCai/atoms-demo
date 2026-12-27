import type { Token, TokenKind } from './types';
import { mergeToken } from './types';

export const KEYWORDS: Record<string, string[]> = {
  rust: [
    'as', 'async', 'await', 'break', 'const', 'continue', 'crate', 'dyn', 'else', 'enum', 'extern',
    'false', 'fn', 'for', 'if', 'impl', 'in', 'let', 'loop', 'match', 'mod', 'move', 'mut', 'pub',
    'ref', 'return', 'self', 'Self', 'static', 'struct', 'super', 'trait', 'true', 'type', 'unsafe',
    'use', 'where', 'while',
  ],
  typescript: [
    'abstract', 'as', 'async', 'await', 'break', 'case', 'catch', 'class', 'const', 'continue',
    'declare', 'default', 'else', 'enum', 'export', 'extends', 'false', 'finally', 'for', 'from',
    'function', 'get', 'if', 'implements', 'import', 'in', 'instanceof', 'interface', 'keyof', 'let',
    'namespace', 'new', 'null', 'of', 'override', 'private', 'protected', 'public', 'readonly',
    'return', 'satisfies', 'set', 'static', 'switch', 'this', 'throw', 'true', 'try', 'type',
    'typeof', 'undefined', 'var', 'void', 'while', 'yield',
  ],
  python: [
    'and', 'as', 'assert', 'async', 'await', 'break', 'case', 'class', 'continue', 'def', 'del',
    'elif', 'else', 'except', 'False', 'finally', 'for', 'from', 'global', 'if', 'import', 'in',
    'is', 'lambda', 'match', 'None', 'nonlocal', 'not', 'or', 'pass', 'raise', 'return', 'True',
    'try', 'while', 'with', 'yield',
  ],
  shell: [
    'alias', 'case', 'declare', 'do', 'done', 'elif', 'else', 'esac', 'exit', 'export', 'fi', 'for',
    'function', 'if', 'in', 'local', 'readonly', 'return', 'select', 'shift', 'source', 'then',
    'time', 'until', 'unset', 'while',
  ],
  sql: [
    'ALTER', 'AND', 'AS', 'ASC', 'BLOB', 'BY', 'CASCADE', 'COLUMN', 'CONSTRAINT', 'CREATE',
    'DEFAULT', 'DELETE', 'DESC', 'DROP', 'EXISTS', 'FOREIGN', 'FROM', 'IF', 'INDEX', 'INSERT',
    'INTEGER', 'INTO', 'KEY', 'NOT', 'NULL', 'ON', 'OR', 'ORDER', 'PRIMARY', 'REAL', 'REFERENCES',
    'SELECT', 'SET', 'TABLE', 'TEXT', 'UNIQUE', 'UPDATE', 'VALUES', 'WHERE',
  ],
  json: ['true', 'false', 'null'],
  toml: ['true', 'false'],
  yaml: ['true', 'false', 'null', 'yes', 'no'],
  css: [
    'absolute', 'auto', 'block', 'bold', 'center', 'column', 'fixed', 'flex', 'grid', 'hidden',
    'inherit', 'initial', 'inline', 'inline-block', 'italic', 'none', 'normal', 'relative', 'row',
    'sticky', 'unset', 'visible', 'wrap',
  ],
};
KEYWORDS.javascript = KEYWORDS.typescript;

interface LanguageSpec {
  keywords: string[];
  lineComments: string[];
  blockComments: Array<[string, string]>;
  caseInsensitive?: boolean;
}

const LINE_COMMENTS: Record<string, string[]> = {
  rust: ['//'],
  typescript: ['//'],
  javascript: ['//'],
  java: ['//'],
  go: ['//'],
  c: ['//'],
  cpp: ['//'],
  python: ['#'],
  shell: ['#'],
  sql: ['--'],
  toml: ['#'],
  yaml: ['#'],
};

const BLOCK_COMMENTS: Record<string, Array<[string, string]>> = {
  rust: [['/*', '*/']],
  typescript: [['/*', '*/']],
  javascript: [['/*', '*/']],
  java: [['/*', '*/']],
  go: [['/*', '*/']],
  c: [['/*', '*/']],
  cpp: [['/*', '*/']],
  css: [['/*', '*/']],
  sql: [['/*', '*/']],
};

function specFor(language: string): LanguageSpec {
  const key = language === 'jsx' ? 'javascript' : language;
  return {
    keywords: KEYWORDS[key] ?? KEYWORDS.typescript,
    lineComments: LINE_COMMENTS[key] ?? ['//'],
    blockComments: BLOCK_COMMENTS[key] ?? [['/*', '*/']],
    caseInsensitive: key === 'sql',
  };
}

function isIdentStart(ch: string): boolean {
  return /[A-Za-z_$]/.test(ch);
}

function isIdent(ch: string): boolean {
  return /[A-Za-z0-9_$]/.test(ch);
}


/** Tokenizes a single line of source code (non-markup / non-CSS / non-markdown languages). */
export function tokenizeCode(line: string, language: string): Token[] {
  const out: Token[] = [];
  const spec = specFor(language);
  const keywords = new Set(spec.keywords);
  const trimmed = line.trimStart();
  const isTomlTable = language === 'toml' && trimmed.startsWith('[');

  const push = (text: string, kind: TokenKind) => mergeToken(out, text, kind);

  let i = 0;
  while (i < line.length) {
    // Comments (checked outside strings).
    const lineMarker = spec.lineComments.find((m) => line.startsWith(m, i));
    if (lineMarker) {
      push(line.slice(i), 'comment');
      break;
    }
    const block = spec.blockComments.find(([open]) => line.startsWith(open, i));
    if (block) {
      const closeIdx = line.indexOf(block[1], i + block[0].length);
      const stop = closeIdx === -1 ? line.length : closeIdx + block[1].length;
      push(line.slice(i, stop), 'comment');
      i = stop;
      continue;
    }

    const ch = line[i];

    // Python decorators: `@app.route`.
    if (language === 'python' && ch === '@' && /[A-Za-z_]/.test(line[i + 1] ?? '')) {
      push('@', 'meta');
      i += 1;
      continue;
    }

    // Shell variables: `$HOME`, `${VAR}`, `$?`.
    if (language === 'shell' && ch === '$') {
      const match = /^\$(?:\{[A-Za-z_][A-Za-z0-9_]*\}|[A-Za-z_][A-Za-z0-9_]*|[0-9@#?*!$-])/.exec(
        line.slice(i),
      );
      if (match) {
        push(match[0], 'property');
        i += match[0].length;
        continue;
      }
    }

    // Strings (quoted, template literals, Python triple-quoted).
    if (ch === '"' || ch === "'" || ch === '`') {
      const triple = language === 'python' && line.startsWith(ch.repeat(3), i);
      const quote = triple ? ch.repeat(3) : ch;
      let j = i + quote.length;
      while (j < line.length) {
        if (!triple && line[j] === '\\') {
          j += 2;
          continue;
        }
        if (line.startsWith(quote, j)) {
          j += quote.length;
          break;
        }
        j += 1;
      }
      const text = line.slice(i, j);
      const isJsonKey = language === 'json' && /^\s*:/.test(line.slice(j));
      push(text, isJsonKey ? 'property' : 'string');
      i = j;
      continue;
    }

    // Numbers (including hex / floats — CSS hex colors handled in tokenizeCss).
    if (/[0-9]/.test(ch) && (i === 0 || !isIdent(line[i - 1]))) {
      let j = i + 1;
      while (j < line.length && /[0-9A-Fa-fxXoObB._]/.test(line[j])) j += 1;
      push(line.slice(i, j), 'number');
      i = j;
      continue;
    }

    // Identifiers, keywords, types, properties.
    if (isIdentStart(ch)) {
      let j = i + 1;
      while (j < line.length && isIdent(line[j])) j += 1;
      const word = line.slice(i, j);
      const rest = line.slice(j);
      const prev = i > 0 ? line[i - 1] : '';
      let kind: TokenKind = 'plain';
      if (spec.caseInsensitive ? keywords.has(word.toUpperCase()) : keywords.has(word)) {
        kind = 'keyword';
      } else if (isTomlTable) {
        kind = 'type';
      } else if (/^[A-Z][A-Za-z0-9_]*$/.test(word) && language !== 'shell' && language !== 'yaml') {
        kind = 'type';
      } else if (
        (language === 'typescript' || language === 'javascript' || language === 'jsx') &&
        /^\s*:/.test(rest) &&
        prev !== ':'
      ) {
        kind = 'property';
      } else if ((language === 'yaml' || language === 'toml') && /^\s*[:=]/.test(rest)) {
        kind = 'property';
      } else if (language === 'shell' && prev === '-') {
        kind = 'property';
      } else if (/^\s*\(/.test(rest)) {
        kind = 'type';
      }
      push(word, kind);
      i = j;
      continue;
    }

    // Punctuation / whitespace.
    if (/[{}()[\];,.:=<>+\-*/&|!?@#%]/.test(ch)) {
      push(ch, 'punctuation');
    } else {
      push(ch, 'plain');
    }
    i += 1;
  }
  return out;
}
