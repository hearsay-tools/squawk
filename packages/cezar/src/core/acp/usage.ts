import { z } from 'zod';
import type { TokenUsage } from '../ui-events.ts';

/** The usage of every prompt one logical turn carried. */
export function addUsage(total: TokenUsage | undefined, usage: TokenUsage): TokenUsage {
  if (!total) return usage;
  const result: TokenUsage = { input: total.input + usage.input, output: total.output + usage.output, total: total.total + usage.total };
  for (const key of ['reasoning', 'cacheRead', 'cacheWrite'] as const) {
    if (total[key] !== undefined || usage[key] !== undefined) result[key] = (total[key] ?? 0) + (usage[key] ?? 0);
  }
  return result;
}

const promptUsageSchema = z.object({ totalTokens: z.number(), inputTokens: z.number(), outputTokens: z.number(),
  thoughtTokens: z.number().optional(), cachedReadTokens: z.number().optional(), cachedWriteTokens: z.number().optional() });

/** The `usage` of a `session/prompt` response: the `normalizeUsage` hook of an agent that sends it. */
export function acpPromptUsage(value: unknown): TokenUsage | undefined {
  const usage = promptUsageSchema.safeParse(value);
  if (!usage.success) return undefined;
  return { input: usage.data.inputTokens, output: usage.data.outputTokens, total: usage.data.totalTokens,
    ...(usage.data.thoughtTokens === undefined ? {} : { reasoning: usage.data.thoughtTokens }),
    ...(usage.data.cachedReadTokens === undefined ? {} : { cacheRead: usage.data.cachedReadTokens }),
    ...(usage.data.cachedWriteTokens === undefined ? {} : { cacheWrite: usage.data.cachedWriteTokens }),
  };
}
