import { z } from 'zod';
import { CARD_NOTIFIES } from '@open-mercato/cezar-contract/cards';
import { registerCardKind, type CardKindDefinition } from './card-kind-registry.ts';

export const manualCardInputSchema = z.object({
  url: z.url().max(2_048).refine((value) => /^https?:\/\//i.test(value), {
    message: 'url must use http or https',
  }).optional(),
  description: z.string().trim().min(1).max(2_000).optional(),
  label: z.string().trim().min(1).max(60).optional(),
}).strict();
export type ManualCardInput = z.infer<typeof manualCardInputSchema>;

export const manualCardSubmitSchema = z.object({
  note: z.string().trim().max(1_000).optional(),
}).strict();
export type ManualCardSubmit = z.infer<typeof manualCardSubmitSchema>;

/** Built-in `manual` Supervisor Card kind (spec §1, §4, §5). */
export const manualCardKind: CardKindDefinition<ManualCardInput, ManualCardSubmit> = {
  kind: 'manual',
  authority: 'supervisor',
  allowBlocking: true,
  allowNonBlocking: true,
  allowedNotify: CARD_NOTIFIES,
  defaultBlocking: false,
  defaultNotify: 'while-open',
  inputSchema: manualCardInputSchema,
  submitSchema: manualCardSubmitSchema,
  describeUi(input) {
    return {
      fields: input.url
        ? [{ id: 'link', type: 'display', label: input.label ?? 'Open link', value: input.url, href: input.url }]
        : [],
      submitLabel: input.label ?? 'Done',
    };
  },
  async execute(ctx) {
    const note = ctx.values.note?.trim();
    const summary = note
      ? `Completed "${ctx.card.title}": ${note}`
      : `Completed "${ctx.card.title}".`;
    return {
      outcomeSummary: summary.slice(0, 1_000),
      ...(note ? { outcomeData: { note } } : {}),
    };
  },
};

export function registerBuiltInCardKinds(): void {
  registerCardKind(manualCardKind);
}
