import type { ContentBlock } from '@hearsay-tools/squawk/plugin';

export function textOf(content: ContentBlock[]): string {
  return content
    .filter((b): b is Extract<ContentBlock, { type: 'text' }> => b.type === 'text')
    .map((b) => b.text)
    .join('\n')
    .trim();
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function stringField(obj: Record<string, unknown>, key: string): string | undefined {
  const v = obj[key];
  return typeof v === 'string' ? v : undefined;
}

export function numField(obj: Record<string, unknown>, key: string): number {
  const v = obj[key];
  return typeof v === 'number' ? v : 0;
}

export function safeStringify(value: unknown): string {
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

export interface PendingQuestionSelection {
  readonly id: string;
  readonly staleIds: readonly string[];
}

/** Pick the `/question` entry for `sessionId` matching `callId` (when entries expose `tool.callID`)
 *  or the first/latest unrejected entry, returning any skipped earlier IDs when `preferLatest`. */
export function selectPendingQuestion(
  value: unknown,
  sessionId: string | undefined,
  excluded: ReadonlySet<string>,
  callId?: string,
  preferLatest = false,
): PendingQuestionSelection | undefined {
  if (!Array.isArray(value)) return undefined;
  const matches: Array<{ id: string; callId: string | undefined }> = [];
  for (const entry of value) {
    if (!isRecord(entry) || stringField(entry, 'sessionID') !== sessionId) continue;
    const id = stringField(entry, 'id');
    if (!id || excluded.has(id)) continue;
    const tool = isRecord(entry.tool) ? entry.tool : undefined;
    matches.push({ id, callId: tool ? stringField(tool, 'callID') : undefined });
  }
  if (matches.length === 0) return undefined;
  if (callId) {
    const exact = matches.find((entry) => entry.callId === callId);
    if (exact) {
      const staleIds = preferLatest ? matches.filter((entry) => entry.id !== exact.id).map((entry) => entry.id) : [];
      return { id: exact.id, staleIds };
    }
    if (matches.some((entry) => entry.callId !== undefined)) return undefined;
  }
  if (preferLatest) {
    const chosen = matches[matches.length - 1]!;
    return { id: chosen.id, staleIds: matches.slice(0, -1).map((entry) => entry.id) };
  }
  return { id: matches[0]!.id, staleIds: [] };
}
