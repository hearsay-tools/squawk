import { z } from '@hearsay-tools/squawk/plugin';
import type { AcpHooks } from '@hearsay-tools/squawk/plugin/acp';
import { devinTool } from './tool-normalization.ts';
import { devinUsage } from './usage.ts';

const textSchema = z.object({ text: z.string() });
const ERROR_SHAPE = /^\n⚠ \S[^]*\n$/u;

export function devinUpdateError(update: Record<string, unknown>): string | undefined {
  const content = textSchema.safeParse(update.content);
  if (update.sessionUpdate !== 'agent_message_chunk' || !content.success) return undefined;
  return ERROR_SHAPE.test(content.data.text) ? content.data.text.trim() : undefined;
}

export function devinWireHooks(): AcpHooks {
  return {
    normalizeTool: (update, previous) => devinTool(update, previous),
    normalizeUsage: devinUsage,
    updateError: devinUpdateError,
  };
}
