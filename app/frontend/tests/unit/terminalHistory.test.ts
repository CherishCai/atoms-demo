import { describe, expect, it } from 'vitest';
import {
  completeCommand,
  historyFromLines,
  stepHistory,
  suggestCommands,
} from '@/lib/terminalHistory';
import type { TerminalLine } from '@/lib/types';

function line(overrides: Partial<TerminalLine>): TerminalLine {
  return { id: 't', stream: 'stdout', text: '', ...overrides };
}

describe('historyFromLines', () => {
  it('extracts input commands oldest first, trimming the prompt and trailing newline', () => {
    const lines: TerminalLine[] = [
      line({ id: '1', stream: 'input', text: '$ ls\n' }),
      line({ id: '2', stream: 'stdout', text: 'docs/\n' }),
      line({ id: '3', stream: 'input', text: '$  cat docs/a.md \n' }),
    ];
    expect(historyFromLines(lines)).toEqual(['ls', 'cat docs/a.md']);
  });

  it('drops consecutive duplicates and ignores empty or non-input lines', () => {
    const lines: TerminalLine[] = [
      line({ id: '1', stream: 'input', text: '$ ls\n' }),
      line({ id: '2', stream: 'input', text: '$ ls\n' }),
      line({ id: '3', stream: 'input', text: '$ \n' }),
      line({ id: '4', stream: 'stderr', text: '$ oops\n' }),
      line({ id: '5', stream: 'input', text: '$ pwd\n' }),
    ];
    expect(historyFromLines(lines)).toEqual(['ls', 'pwd']);
  });

  it('respects the limit and keeps the newest entries', () => {
    const lines = ['a', 'b', 'c', 'd'].map((cmd, i) =>
      line({ id: String(i), stream: 'input', text: `$ ${cmd}\n` }),
    );
    expect(historyFromLines(lines, 2)).toEqual(['c', 'd']);
    expect(historyFromLines(lines, 0)).toEqual([]);
  });
});

describe('stepHistory', () => {
  const history = ['ls', 'pwd', 'help'];

  it('enters at the newest entry from a draft and walks backwards', () => {
    expect(stepHistory(history, null, 'dra', 'up')).toEqual({ cursor: 2, value: 'help' });
    expect(stepHistory(history, 2, 'dra', 'up')).toEqual({ cursor: 1, value: 'pwd' });
    expect(stepHistory(history, 0, 'dra', 'up')).toBeNull();
  });

  it('walks forward and restores the draft past the newest entry', () => {
    expect(stepHistory(history, 1, 'dra', 'down')).toEqual({ cursor: 2, value: 'help' });
    expect(stepHistory(history, 2, 'dra', 'down')).toEqual({ cursor: null, value: 'dra' });
  });

  it('does nothing without history or when already on the draft going down', () => {
    expect(stepHistory([], null, 'dra', 'up')).toBeNull();
    expect(stepHistory(history, null, 'dra', 'down')).toBeNull();
  });
});

describe('suggestCommands / completeCommand', () => {
  it('matches command prefixes without repeating an exact match', () => {
    expect(suggestCommands('he')).toEqual(['help', 'head']);
    expect(suggestCommands('c')).toEqual(['cat', 'cargo']);
    expect(suggestCommands('ls')).toEqual([]);
    expect(suggestCommands('')).toEqual([]);
  });

  it('completes file arguments for cat / head / wc with a trailing space', () => {
    const files = ['调研报告.md', 'docs/调研报告.md', 'models.rs'];
    expect(suggestCommands('cat 调', files)).toEqual(['cat 调研报告.md']);
    expect(suggestCommands('cat d', files)).toEqual(['cat docs/调研报告.md']);
    expect(suggestCommands('head ', files)).toEqual(['head 调研报告.md', 'head docs/调研报告.md', 'head models.rs']);
    expect(suggestCommands('echo 调', files)).toEqual([]);
  });

  it('returns the first suggestion from completeCommand', () => {
    expect(completeCommand('pw')).toBe('pwd');
    expect(completeCommand('cat mod', ['models.rs'])).toBe('cat models.rs');
    expect(completeCommand('zzz')).toBeNull();
  });
});
