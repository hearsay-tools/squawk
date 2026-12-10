import { z } from 'zod';
import {
  CARD_OUTCOME_SUMMARY_MAX,
  cardPullRequestFromRecord,
  cardPullRequestIdentitySchema,
  type CardUiDescriptor,
} from '@open-mercato/cezar-contract/cards';
import {
  registerCardKind,
  type CardKindDefinition,
} from './card-kind-registry.ts';

export const manualCardInputSchema = z.object({
  url: z.string().url().max(2_048).optional(),
  linkLabel: z.string().trim().min(1).max(120).optional(),
  pr: cardPullRequestIdentitySchema.optional(),
}).strict();
export type ManualCardInput = z.infer<typeof manualCardInputSchema>;

export const manualCardSubmitSchema = z.object({
  note: z.string().trim().max(CARD_OUTCOME_SUMMARY_MAX).optional(),
}).strict();
export type ManualCardSubmit = z.infer<typeof manualCardSubmitSchema>;

/** Built-in `manual` supervisor card kind (§1, §4, §5). */
export const manualCardKind: CardKindDefinition<ManualCardInput, ManualCardSubmit> = {
  kind: 'manual',
  authority: 'supervisor',
  defaultBlocking: false,
  defaultNotify: 'while-open',
  inputSchema: manualCardInputSchema,
  submitSchema: manualCardSubmitSchema,
  extractPr(input) {
    return cardPullRequestFromRecord(input);
  },
  describeUi(input): CardUiDescriptor {
    return {
      fields: input.url
        ? [{ id: 'link', type: 'display', label: input.linkLabel ?? 'Link', value: input.url, href: input.url }]
        : [],
      view: { id: 'checklist' },
      submitLabel: 'Done',
      dismissLabel: 'Dismiss',
    };
  },
  async execute({ card, submit }) {
    const base = `Completed "${card.title}"`;
    const outcomeSummary = submit.note ? `${base}: ${submit.note}`.slice(0, CARD_OUTCOME_SUMMARY_MAX) : base;
    return {
      outcomeSummary,
      ...(submit.note ? { outcomeData: { note: submit.note } } : {}),
    };
  },
};

export function registerBuiltInCardKinds(): void {
  registerCardKind(manualCardKind);
}
