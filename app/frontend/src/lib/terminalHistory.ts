import type { TerminalLine } from './types';

/**
 * Pure helpers behind the terminal prompt: command history (↑ / ↓), command / file
 * suggestions and Tab completion. History is derived from the persisted `input` lines
 * (`$ <command>`), so it survives a reload without a separate storage key.
 */

/** Commands understood by the mock terminal (kept in sync with `sandboxClient.mockTerminalResult`). */
export const TERMINAL_COMMANDS = [
  'help',
  'ls',
  'pwd',
  'whoami',
  'uname',
  'echo',
  'cat',
  'head',
  'wc',
  'rustc',
  'cargo',
] as const;

/** Commands whose last argument is a session file. */
const FILE_ARG_COMMANDS = new Set(['cat', 'head', 'wc']);

/** Maximum number of remembered commands. */
export const MAX_HISTORY = 50;

/** Extracts executed commands from terminal lines, oldest first, dropping consecutive duplicates. */
export function historyFromLines(lines: TerminalLine[], limit = MAX_HISTORY): string[] {
  const out: string[] = [];
  for (const line of lines) {
    if (line.stream !== 'input') continue;
    const text = line.text.replace(/\n+$/, '');
    if (!text.startsWith('$ ')) continue;
    const command = text.slice(2).trim();
    if (!command) continue;
    if (out[out.length - 1] !== command) out.push(command);
  }
  return limit > 0 ? out.slice(-limit) : [];
}

export interface HistoryStep {
  /** New cursor; `null` means the prompt is back on the user's draft. */
  cursor: number | null;
  /** Value to place in the prompt. */
  value: string;
}

/**
 * Moves through the history list. `cursor === null` means the user is editing a fresh draft;
 * pressing ↑ enters history at the newest entry, pressing ↓ past the newest restores `draft`.
 * Returns `null` when the move would leave the history range (caller keeps the current input).
 */
export function stepHistory(
  history: string[],
  cursor: number | null,
  draft: string,
  direction: 'up' | 'down',
): HistoryStep | null {
  if (history.length === 0) return null;
  if (direction === 'up') {
    if (cursor === null) return { cursor: history.length - 1, value: history[history.length - 1] };
    if (cursor <= 0) return null;
    return { cursor: cursor - 1, value: history[cursor - 1] };
  }
  if (cursor === null) return null;
  if (cursor >= history.length - 1) return { cursor: null, value: draft };
  return { cursor: cursor + 1, value: history[cursor + 1] };
}

/**
 * Suggestions for the current prompt:
 * - a bare command prefix (no space yet) completes against `TERMINAL_COMMANDS`;
 * - `cat ` / `head ` / `wc ` complete the first argument against the session files.
 * Exact matches are omitted so the list never suggests what is already typed.
 */
export function suggestCommands(input: string, files: string[] = [], limit = 6): string[] {
  const trimmed = input.trimStart();
  if (!trimmed) return [];
  if (!trimmed.includes(' ')) {
    const prefix = trimmed.toLowerCase();
    return TERMINAL_COMMANDS.filter((cmd) => cmd.startsWith(prefix) && cmd !== prefix).slice(0, limit);
  }
  const [cmd, ...rest] = trimmed.split(/\s+/);
  if (!FILE_ARG_COMMANDS.has(cmd) || rest.length > 1) return [];
  const partial = rest[0] ?? '';
  return files
    .filter((name) => name.startsWith(partial) && name !== partial)
    .slice(0, limit)
    .map((name) => `${cmd} ${name}`);
}

/** Applies Tab: returns the first suggestion, or `null` when there is nothing to complete. */
export function completeCommand(input: string, files: string[] = []): string | null {
  return suggestCommands(input, files, 1)[0] ?? null;
}
