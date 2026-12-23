import type { Message, MessageSegment, ToolCall } from './types';

/** Appends a text delta into the trailing segment of the same type, else starts a new segment. */
export function appendTextSegment(
  segments: MessageSegment[],
  type: 'thinking' | 'message',
  delta: string,
  messageId: string,
): MessageSegment[] {
  if (!delta) return segments;
  const last = segments[segments.length - 1];
  if (last && last.type === type) {
    const next = segments.slice();
    next[next.length - 1] = { ...last, content: `${last.content ?? ''}${delta}` };
    return next;
  }
  return [
    ...segments,
    { id: `${messageId}:${type}:${segments.length}`, type, content: delta },
  ];
}

/** Inserts a tool segment at its first appearance, or updates it in place without reordering. */
export function upsertToolSegment(
  segments: MessageSegment[],
  tool: ToolCall,
  messageId: string,
): MessageSegment[] {
  const idx = segments.findIndex((s) => s.type === 'tool' && s.tool?.id === tool.id);
  if (idx >= 0) {
    const next = segments.slice();
    next[idx] = { ...next[idx], tool };
    return next;
  }
  return [...segments, { id: `${messageId}:tool:${tool.id}`, type: 'tool', tool }];
}

/**
 * Resolves the chronological output blocks of a message.
 * Messages without `segments` fall back to tools first (process) then text (result).
 */
export function resolveMessageSegments(message: Message): MessageSegment[] {
  if (message.segments && message.segments.length > 0) return message.segments;
  const segments: MessageSegment[] = (message.tools ?? []).map((tool) => ({
    id: `${message.id}:tool:${tool.id}`,
    type: 'tool',
    tool,
    created_at: tool.started_at,
  }));
  if (message.content) {
    segments.push({
      id: `${message.id}:message:0`,
      type: 'message',
      content: message.content,
      created_at: message.created_at,
    });
  }
  return segments;
}
