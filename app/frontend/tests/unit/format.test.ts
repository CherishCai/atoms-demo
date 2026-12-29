import { describe, expect, it, vi } from 'vitest';
import {
  byteLength,
  copyText,
  fileLanguage,
  formatBytes,
  formatCost,
  formatTime,
  formatTokens,
  relativeTime,
  truncate,
  uid,
} from '@/lib/format';

describe('format', () => {
  it('uid prefixes and stays unique', () => {
    const a = uid('msg');
    const b = uid('msg');
    expect(a).toMatch(/^msg_[a-z0-9-]+$/i);
    expect(a).not.toBe(b);
  });

  it('formatTime renders MM-DD HH:mm in local time', () => {
    const d = new Date(2026, 0, 5, 9, 7);
    expect(formatTime(d.toISOString())).toBe('01-05 09:07');
  });

  it('relativeTime switches units by age', () => {
    const now = Date.now();
    const ago = (ms: number) => new Date(now - ms).toISOString();
    expect(relativeTime(ago(10 * 1000))).toBe('刚刚');
    expect(relativeTime(ago(5 * 60 * 1000))).toBe('5 分钟前');
    expect(relativeTime(ago(2 * 3600 * 1000))).toBe('2 小时前');
    expect(relativeTime(ago(3 * 24 * 3600 * 1000))).toBe('3 天前');
    const old = ago(40 * 24 * 3600 * 1000);
    expect(relativeTime(old)).toBe(formatTime(old));
  });

  it('formatBytes formats B/KB/MB', () => {
    expect(formatBytes(512)).toBe('512 B');
    expect(formatBytes(2048)).toBe('2.0 KB');
    expect(formatBytes(1024 * 1024)).toBe('1.0 MB');
  });

  it('fileLanguage maps extensions and falls back to text', () => {
    expect(fileLanguage('调研报告.md')).toBe('markdown');
    expect(fileLanguage('models.RS')).toBe('rust');
    expect(fileLanguage('a.tsx')).toBe('typescript');
    expect(fileLanguage('a.js')).toBe('javascript');
    expect(fileLanguage('data.json')).toBe('json');
    expect(fileLanguage('schema.sql')).toBe('sql');
    expect(fileLanguage('Cargo.toml')).toBe('toml');
    expect(fileLanguage('a.yml')).toBe('yaml');
    expect(fileLanguage('a.css')).toBe('css');
    expect(fileLanguage('index.html')).toBe('html');
    expect(fileLanguage('main.py')).toBe('python');
    expect(fileLanguage('deploy.sh')).toBe('shell');
    expect(fileLanguage('run.bash')).toBe('shell');
    expect(fileLanguage('notes.txt')).toBe('text');
    expect(fileLanguage('README')).toBe('text');
  });

  it('formats token counts and costs compactly', () => {
    expect(formatTokens(0)).toBe('0');
    expect(formatTokens(999)).toBe('999');
    expect(formatTokens(1234)).toBe('1.2k');
    expect(formatTokens(1500)).toBe('1.5k');
    expect(formatTokens(2_000_000)).toBe('2M');
    expect(formatCost(0)).toBe('$0.0000');
    expect(formatCost(0.01234)).toBe('$0.0123');
  });

  it('byteLength counts UTF-8 bytes', () => {
    expect(byteLength('abc')).toBe(3);
    expect(byteLength('中文')).toBe(6);
  });

  it('truncate collapses whitespace and adds an ellipsis', () => {
    expect(truncate('  hello   world  ')).toBe('hello world');
    expect(truncate('abcdef', 3)).toBe('abc…');
    expect(truncate('abc', 10)).toBe('abc');
  });

  it('copyText prefers the async clipboard API', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    await expect(copyText('hello')).resolves.toBe(true);
    expect(writeText).toHaveBeenCalledWith('hello');
  });

  it('copyText falls back to execCommand when the clipboard is blocked', async () => {
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText: vi.fn().mockRejectedValue(new Error('blocked')) },
      configurable: true,
    });
    const execCommand = vi.fn().mockReturnValue(true);
    Object.defineProperty(document, 'execCommand', { value: execCommand, configurable: true });
    await expect(copyText('hello')).resolves.toBe(true);
    expect(execCommand).toHaveBeenCalledWith('copy');
  });

  it('copyText returns false when both paths fail', async () => {
    Object.defineProperty(navigator, 'clipboard', { value: undefined, configurable: true });
    Object.defineProperty(document, 'execCommand', {
      value: vi.fn().mockReturnValue(false),
      configurable: true,
    });
    await expect(copyText('hello')).resolves.toBe(false);
  });
});
