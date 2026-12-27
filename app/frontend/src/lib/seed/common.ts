import type { ToolCall } from '../types';

const now = Date.now();
export const iso = (minutesAgo: number) => new Date(now - minutesAgo * 60000).toISOString();

/** Completed tool call used by the seeded sample conversation. */
export const tool = (
  id: string,
  name: string,
  action: string,
  target: string,
  note: string,
  input: Record<string, unknown>,
  output: string,
  minutesAgo: number,
): ToolCall => ({
  id,
  name,
  action,
  target,
  note,
  input: JSON.stringify(input, null, 2),
  output,
  status: 'done',
  started_at: iso(minutesAgo),
  finished_at: iso(minutesAgo - 0.4),
});
