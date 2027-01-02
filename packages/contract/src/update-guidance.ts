import { z } from 'zod';

export const updateChannelSchema = z.enum(['stable', 'nightly', 'dev']);
export type UpdateChannel = z.infer<typeof updateChannelSchema>;
const id = z.uuid();
export const updateGuidanceRequestSchema = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('inspect') }),
  z.strictObject({ action: z.literal('review'), id, channel: updateChannelSchema.optional() }),
  z.strictObject({ action: z.literal('confirm'), id }),
  z.strictObject({ action: z.literal('copy'), id }),
]);
export type UpdateGuidanceRequest = z.infer<typeof updateGuidanceRequestSchema>;

const session = { id, dev: z.boolean(), remainingMs: z.number().positive().max(300_000) };
const result = { ...session, channel: updateChannelSchema, message: z.string().min(1) };
export const updateGuidanceSchema = z.discriminatedUnion('state', [
  z.strictObject({ ...session, state: z.literal('inspected') }),
  z.strictObject({ ...result, state: z.literal('held') }),
  z.strictObject({ ...result, state: z.literal('lower') }),
  z.strictObject({ ...result, state: z.literal('ready'), command: z.string().min(1) }),
  z.strictObject({ state: z.literal('copied'), command: z.string().min(1) }),
  z.strictObject({ state: z.literal('unavailable'), message: z.string().min(1) }),
]);
export type UpdateGuidance = z.infer<typeof updateGuidanceSchema>;
