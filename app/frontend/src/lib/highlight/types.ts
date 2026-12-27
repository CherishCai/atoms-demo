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

const LANGUAGE_ALIASES: Record<string, string> = {
  ts: 'typescript',
  tsx: 'typescript',
  js: 'javascript',
  jsx: 'javascript',
  mjs: 'javascript',
  cjs: 'javascript',
  rs: 'rust',
  py: 'python',
  sh: 'shell',
  bash: 'shell',
  zsh: 'shell',
  shellscript: 'shell',
  yml: 'yaml',
  md: 'markdown',
  htm: 'html',
  xml: 'html',
  svg: 'html',
  jsonc: 'json',
  json5: 'json',
};

/** Normalizes fenced-code language hints (e.g. `ts`, `py`, `yml`) to canonical names. */
export function normalizeLanguage(raw?: string): string {
  const lang = (raw ?? '').trim().toLowerCase();
  if (!lang) return 'text';
  return LANGUAGE_ALIASES[lang] ?? lang;
}

/** Human-readable language label used in the code panel meta row. */
export function languageLabel(language: string): string {
  return LANGUAGE_LABELS[language] ?? language.toUpperCase();
}


export function mergeToken(out: Token[], text: string, kind: TokenKind): void {
  if (!text) return;
  const last = out[out.length - 1];
  if (last && last.kind === kind) last.text += text;
  else out.push({ text, kind });
}
