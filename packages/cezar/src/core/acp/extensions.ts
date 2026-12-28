import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import type { AcpHooks, AcpPermissionRequest } from './protocol.ts';

export function capabilities(hooks: AcpHooks): Record<string, unknown> {
  const extra = { ...hooks.clientCapabilities };
  delete extra.elicitation;
  return {
    ...extra,
    fs: { readTextFile: !!hooks.readTextFile, writeTextFile: false },
    ...(hooks.elicitationAsk ? { elicitation: { form: {} } } : {}),
  };
}

export const formSchema = z.object({
  sessionId: z.string(), mode: z.literal('form'), message: z.string(), requestedSchema: z.object({}).passthrough(),
}).passthrough();

function conflicts(original: Record<string, unknown>, patch: Record<string, unknown>): boolean {
  return ['rawInput', 'kind', 'name'].some(key => key in patch && !isDeepStrictEqual(patch[key], original[key]));
}

/** A permission can carry only an ID. Keep the original call (not a partial progress
 * update) until the decision. A second use of the same ID in this turn is ambiguous. */
export class PermissionCalls {
  private calls = new Map<string, Record<string, unknown> | null>();

  clear(): void { this.calls.clear(); }

  observe(update: Record<string, unknown>): void {
    const { toolCallId, sessionUpdate, status } = update;
    if (typeof toolCallId !== 'string' || !toolCallId.trim()) return;
    if (sessionUpdate !== 'tool_call' && sessionUpdate !== 'tool_call_update') return;
    const original = this.calls.get(toolCallId);
    if (status === 'completed' || status === 'failed' || (original && conflicts(original, update))) this.calls.set(toolCallId, null);
    else if (sessionUpdate === 'tool_call') this.calls.set(toolCallId, this.calls.has(toolCallId) ? null : update);
  }

  resolve(request: AcpPermissionRequest, allow: NonNullable<AcpHooks['allowToolCall']>): AcpPermissionRequest | undefined {
    const tool = request.toolCall;
    const original = this.calls.get(tool.toolCallId);
    if (!original) return undefined;
    this.calls.set(tool.toolCallId, null);
    if (conflicts(original, tool) || allow(original, request) !== true) return undefined;
    // Never let a sparse permission replace the identity, arguments or caller checked above.
    return { ...request, toolCall: { ...original, toolCallId: tool.toolCallId } };
  }
}
