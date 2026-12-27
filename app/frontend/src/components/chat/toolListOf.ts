import type { ToolCall } from '@/lib/types';

const singleToolCache = new WeakMap<ToolCall, ToolCall[]>();

/** Returns a stable single-item list for a tool call so memoized lists keep their props. */
export function toolListOf(tool: ToolCall): ToolCall[] {
  let list = singleToolCache.get(tool);
  if (!list) {
    list = [tool];
    singleToolCache.set(tool, list);
  }
  return list;
}
