import { describe, expect, it } from 'vitest';
import { canFormat, formatCode, tidyWhitespace } from '@/lib/formatter';

describe('formatter', () => {
  it('pretty prints valid JSON and leaves invalid JSON tidy-trimmed', () => {
    expect(formatCode('{"name":"x","items":[1,2]}', 'json')).toBe(
      '{\n  "name": "x",\n  "items": [\n    1,\n    2\n  ]\n}',
    );
    expect(formatCode('{\n  "a": 1   \n\n\n}\n', 'json')).toBe('{\n  "a": 1\n}');
    expect(formatCode('{ not json', 'json')).toBe('{ not json');
  });

  it('normalizes markdown headings and blank lines', () => {
    expect(formatCode('#Title\n\n\n\n##Sub  \n- item  \n', 'markdown')).toBe(
      '# Title\n\n## Sub\n- item',
    );
  });

  it('re-indents brace languages by nesting depth and ignores strings / comments', () => {
    const rust = 'pub struct Task {\npub id: String,\nfn run() {\nlet s = "}";\n// }\n}\n}';
    expect(formatCode(rust, 'rust')).toBe(
      [
        'pub struct Task {',
        '  pub id: String,',
        '  fn run() {',
        '    let s = "}";',
        '    // }',
        '  }',
        '}',
      ].join('\n'),
    );
    expect(formatCode('const a = {x: 1};', 'typescript')).toBe('const a = {x: 1};');
  });

  it('indents HTML tags by nesting and keeps void / inline-closed tags flat', () => {
    const html = '<div>\n<p>Hello</p>\n<img src="a.png">\n<span><b>x</b></span>\n</div>';
    expect(formatCode(html, 'html')).toBe(
      ['<div>', '  <p>Hello</p>', '  <img src="a.png">', '  <span><b>x</b></span>', '</div>'].join(
        '\n',
      ),
    );
  });

  it('converts Python tabs to four spaces and trims trailing blanks', () => {
    expect(formatCode('def run():\n\tx = 1  \n\treturn x  \n\n\n\nprint(x)', 'python')).toBe(
      'def run():\n    x = 1\n    return x\n\nprint(x)',
    );
  });

  it('tidies whitespace for shell / toml / yaml and collapses blank runs', () => {
    expect(formatCode('export A=1   \n\n\n\nls  \n', 'shell')).toBe('export A=1\n\nls');
    expect(formatCode('[pkg]   \nname = "x"  \n', 'toml')).toBe('[pkg]\nname = "x"');
    expect(tidyWhitespace('\n\na  \n\n\n\nb \n\n')).toBe('a\n\nb');
  });

  it('reports formattable languages and falls back for unknown ones', () => {
    for (const lang of ['json', 'markdown', 'rust', 'typescript', 'python', 'html', 'css', 'shell']) {
      expect(canFormat(lang)).toBe(true);
    }
    expect(canFormat('unknown-lang')).toBe(false);
    expect(formatCode('plain  \n\n\n\nmore  ', 'text')).toBe('plain\n\nmore');
  });
});
