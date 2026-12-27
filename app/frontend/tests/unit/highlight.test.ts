import { describe, expect, it } from 'vitest';
import { TOKEN_COLORS, languageLabel, tokenizeLine, type TokenKind } from '@/lib/highlight';

const kindsOf = (line: string, language: string): TokenKind[] =>
  tokenizeLine(line, language).map((t) => t.kind);

describe('highlight', () => {
  it('returns a single plain token for an empty line', () => {
    expect(tokenizeLine('', 'rust')).toEqual([{ text: '', kind: 'plain' }]);
  });

  it('tokenizes Rust keywords, types, strings and numbers', () => {
    const line = 'let x: String = "hi";';
    const tokens = tokenizeLine(line, 'rust');
    expect(tokens.map((t) => t.text).join('')).toBe(line);
    expect(tokens.some((t) => t.kind === 'keyword' && t.text === 'let')).toBe(true);
    expect(tokens.some((t) => t.kind === 'type' && t.text === 'String')).toBe(true);
    expect(tokens.some((t) => t.kind === 'string' && t.text === '"hi"')).toBe(true);

    const num = tokenizeLine('let n = 42;', 'rust');
    expect(num.some((t) => t.kind === 'number' && t.text === '42')).toBe(true);
  });

  it('highlights line comments and preserves the full text', () => {
    const line = 'let a = 1; // note';
    const tokens = tokenizeLine(line, 'rust');
    expect(tokens.map((t) => t.text).join('')).toBe(line);
    expect(tokens[tokens.length - 1]).toEqual({ text: '// note', kind: 'comment' });
  });

  it('does not treat the // in a URL as a comment', () => {
    const tokens = tokenizeLine('let url = "http://x";', 'rust');
    expect(tokens.some((t) => t.kind === 'comment')).toBe(false);
  });

  it('tokenizes markdown headings, lists, quotes, code fences and inline styles', () => {
    const heading = tokenizeLine('# Title', 'markdown');
    expect(heading).toEqual([
      { text: '# ', kind: 'punctuation' },
      { text: 'Title', kind: 'heading' },
    ]);

    const list = tokenizeLine('- item', 'markdown');
    expect(list[0]).toEqual({ text: '- ', kind: 'punctuation' });
    expect(list[1]).toEqual({ text: 'item', kind: 'plain' });

    expect(kindsOf('> quote', 'markdown')).toEqual(['comment']);
    expect(kindsOf('```rust', 'markdown')).toEqual(['meta']);
    expect(kindsOf('| a | b |', 'markdown')).toEqual(['property']);

    const inline = tokenizeLine('Some **bold** and `code` and [link](u)', 'markdown');
    expect(inline.some((t) => t.kind === 'type' && t.text === '**bold**')).toBe(true);
    expect(inline.some((t) => t.kind === 'string' && t.text === '`code`')).toBe(true);
    expect(inline.some((t) => t.kind === 'meta' && t.text === '[link](u)')).toBe(true);
  });

  it('marks JSON keys as properties', () => {
    const tokens = tokenizeLine('{"name": "x", "n": 1}', 'json');
    expect(tokens.some((t) => t.kind === 'property' && t.text === '"name"')).toBe(true);
    expect(tokens.some((t) => t.kind === 'string' && t.text === '"x"')).toBe(true);
    expect(tokens.some((t) => t.kind === 'number' && t.text === '1')).toBe(true);
  });

  it('handles SQL comments and keywords', () => {
    const tokens = tokenizeLine('SELECT * FROM projects -- all', 'sql');
    expect(tokens.some((t) => t.kind === 'keyword' && t.text === 'SELECT')).toBe(true);
    expect(tokens[tokens.length - 1]).toEqual({ text: '-- all', kind: 'comment' });
  });

  it('falls back to TypeScript keywords for unknown languages', () => {
    const tokens = tokenizeLine('const a = 1;', 'unknown-lang');
    expect(tokens.some((t) => t.kind === 'keyword' && t.text === 'const')).toBe(true);
    expect(tokenizeLine('plain words', 'unknown-lang').every((t) => t.kind === 'plain')).toBe(true);
  });

  it('highlights Python keywords, decorators, comments and triple-quoted strings', () => {
    const def = tokenizeLine('def run(items):  # note', 'python');
    expect(def.map((t) => t.text).join('')).toBe('def run(items):  # note');
    expect(def.some((t) => t.kind === 'keyword' && t.text === 'def')).toBe(true);
    expect(def[def.length - 1]).toEqual({ text: '# note', kind: 'comment' });

    const deco = tokenizeLine('@app.route("/x")', 'python');
    expect(deco.some((t) => t.kind === 'meta' && t.text === '@')).toBe(true);
    expect(deco.some((t) => t.kind === 'string' && t.text === '"/x"')).toBe(true);

    const triple = tokenizeLine('"""doc"""', 'python');
    expect(triple).toEqual([{ text: '"""doc"""', kind: 'string' }]);
    expect(tokenizeLine('x = True', 'python').some((t) => t.kind === 'keyword' && t.text === 'True')).toBe(true);
  });

  it('highlights Shell keywords, variables and flags', () => {
    const line = 'export PATH=$HOME/bin --flag # note';
    const tokens = tokenizeLine(line, 'shell');
    expect(tokens.map((t) => t.text).join('')).toBe(line);
    expect(tokens.some((t) => t.kind === 'keyword' && t.text === 'export')).toBe(true);
    expect(tokens.some((t) => t.kind === 'property' && t.text === '$HOME')).toBe(true);
    expect(tokens.some((t) => t.kind === 'property' && t.text === 'flag')).toBe(true);
    expect(tokens[tokens.length - 1]).toEqual({ text: '# note', kind: 'comment' });
    // Variables inside double quotes stay part of the string token.
    const quoted = tokenizeLine('echo "$HOME"', 'shell');
    expect(quoted.some((t) => t.kind === 'string' && t.text === '"$HOME"')).toBe(true);
  });

  it('highlights CSS selectors, declarations, at-rules and hex colors', () => {
    const decl = tokenizeLine('.card { color: #C8322B; display: flex; }', 'css');
    expect(decl.map((t) => t.text).join('')).toBe('.card { color: #C8322B; display: flex; }');
    expect(decl.some((t) => t.kind === 'property' && t.text === 'color')).toBe(true);
    expect(decl.some((t) => t.kind === 'number' && t.text === '#C8322B')).toBe(true);
    expect(decl.some((t) => t.kind === 'keyword' && t.text === 'flex')).toBe(true);

    const at = tokenizeLine('@media (max-width: 768px) {', 'css');
    expect(at.some((t) => t.kind === 'meta' && t.text === '@media')).toBe(true);
    expect(at.some((t) => t.kind === 'type' && t.text === 'max-width')).toBe(true);

    const comment = tokenizeLine('/* note */', 'css');
    expect(comment).toEqual([{ text: '/* note */', kind: 'comment' }]);
  });

  it('highlights HTML tags, attributes, strings and comments', () => {
    const line = '<a href="/docs" class="link">Docs</a>';
    const tokens = tokenizeLine(line, 'html');
    expect(tokens.map((t) => t.text).join('')).toBe(line);
    expect(tokens.some((t) => t.kind === 'type' && t.text === 'a')).toBe(true);
    expect(tokens.some((t) => t.kind === 'property' && t.text === 'href')).toBe(true);
    expect(tokens.some((t) => t.kind === 'string' && t.text === '"/docs"')).toBe(true);

    expect(tokenizeLine('<!-- comment -->', 'html')).toEqual([
      { text: '<!-- comment -->', kind: 'comment' },
    ]);
    expect(tokenizeLine('<!DOCTYPE html>', 'html')[0].kind).toBe('meta');
  });

  it('highlights TOML tables and keys, and YAML keys', () => {
    const toml = tokenizeLine('[package]', 'toml');
    expect(toml.some((t) => t.kind === 'type')).toBe(true);
    const keyLine = tokenizeLine('name = "demo"', 'toml');
    expect(keyLine.some((t) => t.kind === 'property' && t.text === 'name')).toBe(true);
    expect(keyLine.some((t) => t.kind === 'string' && t.text === '"demo"')).toBe(true);

    const yaml = tokenizeLine('name: 中文', 'yaml');
    expect(yaml.some((t) => t.kind === 'property' && t.text === 'name')).toBe(true);
  });

  it('provides language labels for the code panel meta row', () => {
    expect(languageLabel('rust')).toBe('Rust');
    expect(languageLabel('python')).toBe('Python');
    expect(languageLabel('shell')).toBe('Shell');
    expect(languageLabel('unknown-lang')).toBe('UNKNOWN-LANG');
  });

  it('reuses cached tokens for identical line and language', () => {
    const first = tokenizeLine('let cached = 1;', 'rust');
    const second = tokenizeLine('let cached = 1;', 'rust');
    expect(second).toBe(first);
    expect(tokenizeLine('let cached = 1;', 'python')).not.toBe(first);
  });

  it('provides a color for every token kind', () => {
    const kinds: TokenKind[] = [
      'plain',
      'comment',
      'string',
      'keyword',
      'type',
      'number',
      'property',
      'punctuation',
      'heading',
      'meta',
    ];
    for (const kind of kinds) {
      expect(TOKEN_COLORS[kind]).toMatch(/^#[0-9A-Fa-f]{6}$/);
    }
  });
});
