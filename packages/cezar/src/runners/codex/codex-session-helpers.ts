import type { ContentBlock } from '@hearsay-tools/squawk/plugin';
import { stringField } from './codex-native-frames.ts';

/** Only model/tool output proves recovery; bookkeeping, user input and retry
 * chatter do not. Unknown notifications are deliberately not heartbeats. */
export function isStreamProgress(method: string, params: Record<string, unknown>): boolean {
  if (STREAM_PROGRESS_DELTAS.has(method)) {
    return typeof params.delta === 'string' && params.delta.length > 0;
  }
  if (method !== 'item/started' && method !== 'item/completed') return false;
  const item = params.item;
  if (!item || typeof item !== 'object' || Array.isArray(item)) return false;
  const record = item as Record<string, unknown>;
  return !!stringField(record, 'id') && !!stringField(record, 'type') && record.type !== 'userMessage';
}

const STREAM_PROGRESS_DELTAS = new Set([
  'item/agentMessage/delta', 'item/reasoning/textDelta', 'item/reasoning/summaryDelta',
  'item/reasoning/summaryTextDelta', 'item/commandExecution/outputDelta',
]);

/** ThreadItem `type`s that are conversation text, not tool activity. */
export const NON_TOOL_ITEMS = new Set(['agentMessage', 'userMessage', 'reasoning', 'plan']);

/** Turn-lifecycle notification methods — the only frames whose child-thread copies must be
 *  dropped so a sub-agent turn can't be mistaken for the parent's (#600). */
export const TURN_LIFECYCLE_METHODS = new Set(['turn/started', 'turn/completed', 'turn/failed']);

/** True when a turn notification belongs to a sub-agent CHILD thread rather than this run's
 *  own main thread — its lifecycle must not start or end the parent turn (#600). Fail-open:
 *  an absent `threadId` (the single-thread wire shape) or our own id counts as ours. */
export function isForeignThreadTurn(params: Record<string, unknown>, threadId: string | undefined): boolean {
  const eventThreadId = stringField(params, 'threadId');
  return !!eventThreadId && !!threadId && eventThreadId !== threadId;
}

/** A `turn/started|completed|failed` notification for a sub-agent child thread — dropped
 *  before either channel processes it (#600). Only turn lifecycle is filtered; child item
 *  events still map, so nested sub-agent activity keeps rendering. */
export function isForeignTurnLifecycle(msg: { method?: string; params?: Record<string, unknown> }, threadId: string | undefined): boolean {
  const method = typeof msg.method === 'string' ? msg.method : undefined;
  if (!method || !TURN_LIFECYCLE_METHODS.has(method)) return false;
  return isForeignThreadTurn(msg.params ?? {}, threadId);
}

export function textOf(content: ContentBlock[]): string {
  const parts: string[] = [];
  for (const block of content) {
    if (block.type === 'text') parts.push(block.text);
  }
  return parts.join('\n').trim();
}

/** Drop undefined values so we never send `"model": null` to the server. */
export function clean<T extends Record<string, unknown>>(obj: T): Partial<T> {
  const out: Partial<T> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v !== undefined && v !== null) out[k as keyof T] = v as T[keyof T];
  }
  return out;
}

export function threadIdOf(res: Record<string, unknown>): string | undefined {
  const thread = res.thread as { id?: unknown } | undefined;
  return typeof thread?.id === 'string' ? thread.id : stringField(res, 'threadId');
}

/** Cumulative tokens from a `thread/tokenUsage/updated` notification:
 *  `params.tokenUsage.total.totalTokens`. */
export function tokenTotal(params: Record<string, unknown>): number {
  const usage = params.tokenUsage as { total?: { totalTokens?: unknown } } | undefined;
  const total = usage?.total?.totalTokens;
  return typeof total === 'number' ? total : 0;
}

export function safeStringify(value: unknown): string {
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}
