/**
 * Lightweight per-line syntax highlighter for the code panel (no external dependency).
 *
 * Tokens carry a semantic kind; the panel maps kinds to dark-theme colors. The tokenizer
 * highlights comments, strings, numbers, keywords, types, properties, variables and markup
 * inside a single line. Covered languages: Rust, TypeScript / JavaScript, JSON, Markdown, HTML,
 * CSS, Python, Shell, SQL, TOML and YAML; unknown languages fall back to TypeScript keywords.
 */
export type TokenKind =
  | 'plain'
  | 'comment'
  | 'string'
  | 'keyword'
  | 'type'
  | 'number'
  | 'property'
  | 'punctuation'
  | 'heading'
  | 'meta';

export interface Token {
  text: string;
  kind: TokenKind;
}

export const LANGUAGE_LABELS: Record<string, string> = {
  rust: 'Rust',
  typescript: 'TypeScript',
  javascript: 'JavaScript',
  json: 'JSON',
  markdown: 'Markdown',
  html: 'HTML',
  css: 'CSS',
  python: 'Python',
  shell: 'Shell',
  sql: 'SQL',
  toml: 'TOML',
  yaml: 'YAML',
  text: '纯文本',
};

/** Human-readable language label used in the code panel meta row. */
export function languageLabel(language: string): string {
  return LANGUAGE_LABELS[language] ?? language.toUpperCase();
}

const KEYWORDS: Record<string, string[]> = {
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

function mergeToken(out: Token[], text: string, kind: TokenKind): void {
  if (!text) return;
  const last = out[out.length - 1];
  if (last && last.kind === kind) last.text += text;
  else out.push({ text, kind });
}

/** Tokenizes a single line of source code (non-markup / non-CSS / non-markdown languages). */
function tokenizeCode(line: string, language: string): Token[] {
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

function tokenizeMarkdown(line: string): Token[] {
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

/** Tokenizes one line of HTML: tags, attributes, strings, comments and doctype. */
function tokenizeHtml(line: string): Token[] {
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
function tokenizeCss(line: string): Token[] {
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
