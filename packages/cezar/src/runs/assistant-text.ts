import type { RunEvent } from './store.ts';

/**
 * The text of a top-level assistant message event, v1 `text` or v2 `item.completed`; the newest
 * one is what result collection reports and what a park notice quotes (hearsay-tools/cezarion#1327).
 */
export function topLevelAssistantText(event: RunEvent): string | undefined {
  const item = event.item as { kind?: string; role?: string; text?: string; parentItemId?: string } | undefined;
  const text = event.type === 'text' && !event.parentItemId
    ? event.text
    : event.type === 'item.completed' && item?.kind === 'message' && item.role === 'assistant' && item.parentItemId === undefined
      ? item.text
      : undefined;
  return typeof text === 'string' ? text : undefined;
}
