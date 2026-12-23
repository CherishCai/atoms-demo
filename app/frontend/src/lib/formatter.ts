/**
 * Basic code formatting for the read-only code panel (no external dependency).
 *
 * Supports JSON (pretty print), Markdown (heading spacing, blank lines, trailing spaces),
 * brace-delimited languages (indent by `{}` depth), HTML (tag nesting), Python (tab → 4 spaces),
 * Shell (trailing whitespace) and TOML / YAML (trailing whitespace, collapsed blank lines).
 * Invalid JSON or unknown languages are returned unchanged.
 */
export const FORMATTABLE_LANGUAGES = [
  'json',
  'markdown',
  'rust',
  'typescript',
  'javascript',
  'java',
  'go',
  'c',
  'cpp',
  'css',
  'html',
  'python',
  'shell',
  'toml',
  'yaml',
  'sql',
] as const;

const BRACE_LANGUAGES = new Set([
  'rust',
  'typescript',
  'javascript',
  'java',
  'go',
  'c',
  'cpp',
  'css',
  'sql',
]);

const VOID_TAGS = new Set([
  'area',
  'base',
  'br',
  'col',
  'embed',
  'hr',
  'img',
  'input',
  'link',
  'meta',
  'param',
  'source',
  'track',
  'wbr',
]);

function normalizeNewlines(text: string): string {
  return text.replace(/\r\n?/g, '\n');
}

function stripTrailing(line: string): string {
  return line.replace(/[ \t]+$/g, '');
}

/** Removes trailing whitespace and collapses runs of 2+ blank lines into one. */
export function tidyWhitespace(content: string): string {
  const lines = normalizeNewlines(content).split('\n').map(stripTrailing);
  const out: string[] = [];
  let blank = 0;
  for (const line of lines) {
    if (line === '') {
      blank += 1;
      if (blank > 1 && out.length > 0) continue;
      out.push('');
      continue;
    }
    blank = 0;
    out.push(line);
  }
  while (out.length > 0 && out[out.length - 1] === '') out.pop();
  while (out.length > 0 && out[0] === '') out.shift();
  return out.join('\n');
}

function formatJson(content: string): string {
  try {
    const value = JSON.parse(content) as unknown;
    return JSON.stringify(value, null, 2);
  } catch {
    return tidyWhitespace(content);
  }
}

function formatMarkdown(content: string): string {
  const tidy = tidyWhitespace(content);
  return tidy
    .split('\n')
    .map((line) => line.replace(/^(\s*#{1,6})([^\s#].*)$/, '$1 $2'))
    .join('\n');
}

/** Re-indents lines by `{}` depth, ignoring braces inside strings and comments. */
function formatBraceLanguage(content: string): string {
  const lines = normalizeNewlines(content).split('\n');
  const out: string[] = [];
  let depth = 0;
  let inBlockComment = false;

  for (const raw of lines) {
    const stripped = raw.trim();
    if (!stripped) {
      if (out.length > 0 && out[out.length - 1] !== '') out.push('');
      continue;
    }
    if (inBlockComment) {
      out.push('  '.repeat(depth) + stripped);
      if (stripped.includes('*/')) inBlockComment = false;
      continue;
    }
    const leadingCloser = stripped[0] === '}';
    const lineDepth = leadingCloser ? Math.max(0, depth - 1) : depth;
    out.push('  '.repeat(lineDepth) + stripped);

    // Update depth by scanning braces outside strings / comments.
    let quote = '';
    let lineComment = false;
    for (let i = 0; i < stripped.length; i += 1) {
      const ch = stripped[i];
      if (lineComment) break;
      if (quote) {
        if (ch === '\\') {
          i += 1;
          continue;
        }
        if (ch === quote) quote = '';
        continue;
      }
      if (stripped.startsWith('//', i)) {
        lineComment = true;
        break;
      }
      if (stripped.startsWith('/*', i)) {
        const end = stripped.indexOf('*/', i + 2);
        if (end === -1) {
          inBlockComment = true;
          break;
        }
        i = end + 1;
        continue;
      }
      if (ch === '"' || ch === "'" || ch === '`') {
        quote = ch;
        continue;
      }
      if (ch === '{') depth += 1;
      else if (ch === '}') depth = Math.max(0, depth - 1);
    }
  }
  while (out.length > 0 && out[out.length - 1] === '') out.pop();
  return out.join('\n');
}

function formatHtml(content: string): string {
  const lines = normalizeNewlines(content).split('\n').map((line) => line.trim());
  const out: string[] = [];
  let depth = 0;
  for (const line of lines) {
    if (!line) continue;
    const closing = line.startsWith('</');
    if (closing) depth = Math.max(0, depth - 1);
    out.push('  '.repeat(depth) + line);
    const tagMatch = /^<([a-zA-Z][\w-]*)/.exec(line);
    if (closing || !tagMatch) continue;
    const tag = tagMatch[1].toLowerCase();
    const selfClosing = line.endsWith('/>') || VOID_TAGS.has(tag);
    const sameLineClose = new RegExp(`</${tag}\\s*>`, 'i').test(line);
    const sameLineOpen = (line.match(/<([a-zA-Z][\w-]*)/g) ?? []).length;
    if (!selfClosing && !sameLineClose) depth += 1;
    else if (sameLineClose && sameLineOpen > 2) depth = Math.max(0, depth);
  }
  return out.join('\n');
}

function formatPython(content: string): string {
  const lines = normalizeNewlines(content)
    .split('\n')
    .map((line) => stripTrailing(line.replace(/\t/g, '    ')));
  const out: string[] = [];
  let blank = 0;
  for (const line of lines) {
    if (line.trim() === '') {
      blank += 1;
      if (blank > 1) continue;
      out.push('');
      continue;
    }
    blank = 0;
    out.push(line);
  }
  while (out.length > 0 && out[out.length - 1] === '') out.pop();
  while (out.length > 0 && out[0] === '') out.shift();
  return out.join('\n');
}

/** Returns true when `formatCode` has a formatter for the language. */
export function canFormat(language: string): boolean {
  return (FORMATTABLE_LANGUAGES as readonly string[]).includes(language);
}

/** Applies the basic formatter for `language`; unknown languages are returned tidy-trimmed. */
export function formatCode(content: string, language: string): string {
  switch (language) {
    case 'json':
      return formatJson(content);
    case 'markdown':
      return formatMarkdown(content);
    case 'html':
      return formatHtml(content);
    case 'python':
      return formatPython(content);
    case 'shell':
    case 'toml':
    case 'yaml':
      return tidyWhitespace(content);
    default:
      if (BRACE_LANGUAGES.has(language)) return formatBraceLanguage(content);
      return tidyWhitespace(content);
  }
}
