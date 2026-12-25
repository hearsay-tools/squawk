import { z } from 'zod';
import { utf8Bytes } from './utf8.ts';

/** The most bytes `config` may take as JSON on a start request. */
export const EXECUTION_POLICY_CONFIG_MAX_BYTES = 16 * 1024;

/** The id a plugin registers an execution provider under. */
export const executionProviderIdSchema = z.string().min(1).max(64)
  .refine(id => id === id.trim() && !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(id), 'must be trimmed and hold no control characters');

const configSchema = z.record(z.string(), z.unknown());

/** The execution policy of a saved task (ADR 0090). A task whose stored policy does not parse is
 *  unreadable, so it never starts without the policy. */
export const executionPolicySchema = z.looseObject({
  provider: executionProviderIdSchema,
  config: configSchema.optional(),
});
export type ExecutionPolicy = z.infer<typeof executionPolicySchema>;

/** The execution policy an operator's start request names. */
export const startExecutionPolicySchema = z.strictObject({
  provider: executionProviderIdSchema,
  config: configSchema.refine(config => utf8Bytes(JSON.stringify(config)) <= EXECUTION_POLICY_CONFIG_MAX_BYTES,
    `must be at most ${EXECUTION_POLICY_CONFIG_MAX_BYTES} bytes as JSON`).optional(),
});
