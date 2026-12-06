import { z } from 'zod';
import { ASK_LIMITS } from './ask-schema.ts';

export const CARD_OPEN_LIMIT = 5;
export const CARD_CLOSED_RETENTION_LIMIT = 16;

export const CARD_LIMITS = {
  title: 160,
  key: 120,
  kind: 64,
  context: ASK_LIMITS.context,
  outcomeSummary: 1_000,
  fieldId: 64,
  fieldLabel: 120,
  optionLabel: 80,
  optionDescription: 280,
  header: ASK_LIMITS.header,
} as const;

export const archivePullRequestIdentitySchema = z.object({
  host: z.string().min(1).optional(),
  owner: z.string().min(1),
  repo: z.string().min(1),
  number: z.number().int().positive(),
});
export type ArchivePullRequestIdentity = z.infer<typeof archivePullRequestIdentitySchema>;

export const CARD_PHASE = {
  open: 'open',
  submitting: 'submitting',
  submitted: 'submitted',
  dismissed: 'dismissed',
  cleared: 'cleared',
} as const;

export const cardPhaseSchema = z.enum(['open', 'submitting', 'submitted', 'dismissed', 'cleared']);
export type CardPhase = z.infer<typeof cardPhaseSchema>;

export const cardAuthoritySchema = z.enum(['supervisor', 'operator']);
export type CardAuthority = z.infer<typeof cardAuthoritySchema>;

export const cardNotifySchema = z.enum(['never', 'while-open', 'always']);
export type CardNotify = z.infer<typeof cardNotifySchema>;

export const cardResolvedBySchema = z.enum(['operator', 'parent', 'agent', 'auto-clear', 'archive', 'stop']);
export type CardResolvedBy = z.infer<typeof cardResolvedBySchema>;

export const cardDeliveryPendingSchema = z.enum(['notify', 'continue']);
export type CardDeliveryPending = z.infer<typeof cardDeliveryPendingSchema>;

export const cardFieldOptionSchema = z.object({
  value: z.string().min(1),
  label: z.string().min(1).max(CARD_LIMITS.optionLabel),
  description: z.string().max(CARD_LIMITS.optionDescription).optional(),
}).strict();
export type CardFieldOption = z.infer<typeof cardFieldOptionSchema>;

const selectFieldBase = {
  id: z.string().min(1).max(CARD_LIMITS.fieldId),
  label: z.string().min(1).max(CARD_LIMITS.fieldLabel),
  header: z.string().min(1).max(CARD_LIMITS.header).optional(),
  options: z.array(cardFieldOptionSchema),
  allowFreeText: z.boolean().optional(),
};

export const cardFieldSchema = z.discriminatedUnion('type', [
  z.object({
    id: z.string().min(1).max(CARD_LIMITS.fieldId),
    type: z.literal('text'),
    label: z.string().min(1).max(CARD_LIMITS.fieldLabel),
    defaultValue: z.string().optional(),
    placeholder: z.string().optional(),
    multiline: z.boolean().optional(),
    required: z.boolean().optional(),
  }).strict(),
  z.object({ ...selectFieldBase, type: z.literal('single_select'), defaultValue: z.string().optional() }).strict(),
  z.object({ ...selectFieldBase, type: z.literal('multi_select'), defaultValues: z.array(z.string()).optional() }).strict(),
  z.object({
    id: z.string().min(1).max(CARD_LIMITS.fieldId),
    type: z.literal('toggle'),
    label: z.string().min(1).max(CARD_LIMITS.fieldLabel),
    description: z.string().max(CARD_LIMITS.optionDescription).optional(),
    defaultValue: z.boolean().optional(),
  }).strict(),
  z.object({
    id: z.string().min(1).max(CARD_LIMITS.fieldId),
    type: z.literal('display'),
    label: z.string().min(1).max(CARD_LIMITS.fieldLabel),
    value: z.string(),
    href: z.string().optional(),
  }).strict(),
]);
export type CardField = z.infer<typeof cardFieldSchema>;

export const cardUiDescriptorSchema = z.object({
  fields: z.array(cardFieldSchema),
  submitLabel: z.string().min(1).max(60).optional(),
  continueSubmitLabel: z.string().min(1).max(60).optional(),
  dismissLabel: z.string().min(1).max(60).optional(),
}).strict();
export type CardUiDescriptor = z.infer<typeof cardUiDescriptorSchema>;

export const supervisorCardSchema = z.object({
  id: z.uuid(),
  key: z.string().min(1).max(CARD_LIMITS.key).optional(),
  kind: z.string().min(1).max(CARD_LIMITS.kind),
  authority: cardAuthoritySchema,
  blocking: z.boolean(),
  notify: cardNotifySchema,
  phase: cardPhaseSchema,
  title: z.string().min(1).max(CARD_LIMITS.title),
  context: z.string().max(CARD_LIMITS.context).optional(),
  payload: z.record(z.string(), z.unknown()),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
  createdByRunId: z.string().min(1),
  resolvedAt: z.iso.datetime().optional(),
  resolvedBy: cardResolvedBySchema.optional(),
  outcomeSummary: z.string().max(CARD_LIMITS.outcomeSummary).optional(),
  outcomeData: z.record(z.string(), z.unknown()).optional(),
  waitId: z.string().min(1).optional(),
  submitToken: z.uuid().optional(),
  submitStartedAt: z.iso.datetime().optional(),
  submittedValues: z.record(z.string(), z.unknown()).optional(),
  effectiveTarget: z.record(z.string(), z.unknown()).optional(),
  deliveryPending: cardDeliveryPendingSchema.optional(),
});
export type SupervisorCard = z.infer<typeof supervisorCardSchema>;

export const supervisorCardSummarySchema = z.object({
  id: z.uuid(),
  kind: z.string().min(1).max(CARD_LIMITS.kind),
  authority: cardAuthoritySchema,
  blocking: z.boolean(),
  notify: cardNotifySchema,
  phase: z.enum(['open', 'submitting']),
  title: z.string().min(1).max(CARD_LIMITS.title),
  pr: archivePullRequestIdentitySchema.optional(),
});
export type SupervisorCardSummary = z.infer<typeof supervisorCardSummarySchema>;

export const cardErrorCodeSchema = z.enum([
  'invalid_request',
  'invalid_input',
  'unknown_kind',
  'invalid_card_policy',
  'cards_full',
  'card_not_found',
  'card_not_open',
  'card_already_submitting',
  'card_already_submitted',
  'blocking_card_not_dismissible',
  'unsupported_forge',
  'denied_scope',
  'incompatible_state',
  'unavailable',
]);
export type CardErrorCode = z.infer<typeof cardErrorCodeSchema>;

export const squawkActionRequestSchema = z.object({
  action: z.enum(['set', 'clear']),
  kind: z.string().min(1).max(CARD_LIMITS.kind).optional(),
  title: z.string().min(1).max(CARD_LIMITS.title).optional(),
  key: z.string().min(1).max(CARD_LIMITS.key).optional(),
  context: z.string().max(CARD_LIMITS.context).optional(),
  payload: z.record(z.string(), z.unknown()).optional(),
  blocking: z.boolean().optional(),
  notify: cardNotifySchema.optional(),
  cardId: z.uuid().optional(),
}).strict();
export type SquawkActionRequest = z.infer<typeof squawkActionRequestSchema>;

export const squawkActionAnswerSchema = z.union([
  z.object({
    ok: z.literal(true),
    action: z.enum(['set', 'clear']),
    card: supervisorCardSchema,
    open_cards: z.number().int().min(0),
  }),
  z.object({
    ok: z.literal(false),
    code: cardErrorCodeSchema,
    message: z.string(),
  }),
]);
export type SquawkActionAnswer = z.infer<typeof squawkActionAnswerSchema>;

export const cardIdParamSchema = z.object({
  id: z.string().min(1),
  cardId: z.string().min(1),
});

export const submitCardRequestSchema = z.object({
  values: z.record(z.string(), z.unknown()).optional(),
}).strict();
export type SubmitCardRequest = z.infer<typeof submitCardRequestSchema>;

export const dismissCardRequestSchema = z.object({}).strict();
export type DismissCardRequest = z.infer<typeof dismissCardRequestSchema>;

export const submitCardResponseSchema = z.object({
  submitted: z.literal(true),
  card: supervisorCardSchema,
  resumed: z.boolean().optional(),
  resumeRefusal: z.string().optional(),
});
export type SubmitCardResponse = z.infer<typeof submitCardResponseSchema>;

export const dismissCardResponseSchema = z.object({
  dismissed: z.literal(true),
  card: supervisorCardSchema,
});
export type DismissCardResponse = z.infer<typeof dismissCardResponseSchema>;

/** Valid `(blocking, notify)` pairs from spec §1 & Decision D4. */
export function isValidCardPolicy(blocking: boolean, notify: CardNotify): boolean {
  return blocking ? notify === 'while-open' : true;
}

export function isOpenCard(card: Pick<SupervisorCard, 'phase'>): card is Pick<SupervisorCard, 'phase'> & { phase: 'open' | 'submitting' } {
  return card.phase === 'open' || card.phase === 'submitting';
}

export interface CardPresenceInput {
  openCards?: readonly SupervisorCardSummary[] | undefined;
  cards?: readonly SupervisorCard[] | undefined;
  hasPendingCardDelivery?: true | undefined;
}

export function hasOpenCard(run: CardPresenceInput): boolean {
  return (run.openCards?.length ?? 0) > 0 || (run.cards?.some(isOpenCard) ?? false);
}

export function hasBlockingOpenCard(run: CardPresenceInput): boolean {
  return (run.openCards?.some(card => card.blocking) ?? false) || (run.cards?.some(card => isOpenCard(card) && card.blocking) ?? false);
}

export function openCardCount(run: CardPresenceInput): number {
  if (run.cards !== undefined) return run.cards.filter(isOpenCard).length;
  return run.openCards?.length ?? 0;
}

export function hasPendingCardDelivery(run: CardPresenceInput): boolean {
  return run.hasPendingCardDelivery === true || (run.cards?.some(card => card.deliveryPending !== undefined) ?? false);
}

export function hasCardArchiveBlocker(run: CardPresenceInput): boolean {
  return hasOpenCard(run) || hasPendingCardDelivery(run);
}

export function cardPullRequestIdentity(card: Pick<SupervisorCard, 'effectiveTarget' | 'payload'>): ArchivePullRequestIdentity | undefined {
  const fromTarget = archivePullRequestIdentitySchema.safeParse(card.effectiveTarget?.pr ?? card.effectiveTarget);
  if (fromTarget.success) return fromTarget.data;
  const fromPayload = archivePullRequestIdentitySchema.safeParse(card.payload.pr);
  return fromPayload.success ? fromPayload.data : undefined;
}

export function summarizeOpenCards(cards: readonly SupervisorCard[] | undefined): SupervisorCardSummary[] | undefined {
  if (!cards?.length) return undefined;
  const summaries: SupervisorCardSummary[] = [];
  for (const card of cards) {
    if (!isOpenCard(card)) continue;
    const pr = cardPullRequestIdentity(card);
    summaries.push({
      id: card.id,
      kind: card.kind,
      authority: card.authority,
      blocking: card.blocking,
      notify: card.notify,
      phase: card.phase,
      title: card.title,
      ...(pr ? { pr } : {}),
    });
  }
  return summaries.length > 0 ? summaries : undefined;
}

export function trimClosedCards(
  cards: readonly SupervisorCard[],
  protectedClosedIds?: ReadonlySet<string>,
): SupervisorCard[] {
  const open = cards.filter(isOpenCard);
  const closed = cards.filter(card => !isOpenCard(card));
  if (closed.length <= CARD_CLOSED_RETENTION_LIMIT) return [...open, ...closed];
  const exempt = closed.filter(card => card.deliveryPending !== undefined || (protectedClosedIds?.has(card.id) ?? false));
  const evictable = closed
    .map((card, index) => ({ card, index }))
    .filter(({ card }) => card.deliveryPending === undefined && !(protectedClosedIds?.has(card.id) ?? false))
    .sort((a, b) => {
      const aTime = a.card.resolvedAt ?? a.card.updatedAt;
      const bTime = b.card.resolvedAt ?? b.card.updatedAt;
      return aTime.localeCompare(bTime) || a.index - b.index;
    });
  const keptEvictable = evictable.slice(-CARD_CLOSED_RETENTION_LIMIT).map(({ card }) => card);
  const keptClosedIds = new Set([...exempt, ...keptEvictable].map(card => card.id));
  return [...open, ...closed.filter(card => keptClosedIds.has(card.id))];
}
