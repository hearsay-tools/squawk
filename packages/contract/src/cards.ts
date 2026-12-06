import { z } from 'zod';
import { ASK_LIMITS } from './ask-schema.ts';
import { pullRequestUrlParts } from './pull-request-urls.ts';

/**
 * Supervisor Cards contract (`.ai/specs/2026-12-06-supervisor-cards.md`, Slice 1a).
 * Node-free and independent of `delegation.ts` and `runs.ts` so every layer can import it directly.
 */

export const CARD_OPEN_LIMIT = 5;
export const CARD_RECENT_CLOSED_LIMIT = 16;

export const CARD_LIMITS = {
  kind: 64,
  key: 160,
  title: 160,
  context: ASK_LIMITS.context,
  outcomeSummary: 1_000,
  message: 1_000,
  fieldId: 64,
  fieldLabel: 120,
  fieldHeader: ASK_LIMITS.header,
  fieldDescription: 280,
} as const;

export const CARD_PHASES = ['open', 'submitting', 'submitted', 'dismissed', 'cleared'] as const;
export const cardPhaseSchema = z.enum(CARD_PHASES);
export type CardPhase = z.infer<typeof cardPhaseSchema>;

export const CARD_AUTHORITIES = ['supervisor', 'operator'] as const;
export const cardAuthoritySchema = z.enum(CARD_AUTHORITIES);
export type CardAuthority = z.infer<typeof cardAuthoritySchema>;

export const CARD_NOTIFIES = ['never', 'while-open', 'always'] as const;
export const cardNotifySchema = z.enum(CARD_NOTIFIES);
export type CardNotify = z.infer<typeof cardNotifySchema>;

export const CARD_RESOLVED_BY = ['operator', 'parent', 'agent', 'auto-clear', 'archive', 'stop'] as const;
export const cardResolvedBySchema = z.enum(CARD_RESOLVED_BY);
export type CardResolvedBy = z.infer<typeof cardResolvedBySchema>;

export const CARD_DELIVERY_PENDING = ['notify', 'continue'] as const;
export const cardDeliveryPendingSchema = z.enum(CARD_DELIVERY_PENDING);
export type CardDeliveryPending = z.infer<typeof cardDeliveryPendingSchema>;

/** Matches `ArchivePullRequestIdentity` without introducing a cycle back into `runs.ts`. */
export const cardPullRequestIdentitySchema = z.object({
  host: z.string().min(1).optional(),
  owner: z.string().min(1),
  repo: z.string().min(1),
  number: z.number().int().positive(),
});
export type CardPullRequestIdentity = z.infer<typeof cardPullRequestIdentitySchema>;

export const cardFieldOptionSchema = z.object({
  value: z.string().min(1),
  label: z.string().min(1).max(CARD_LIMITS.fieldLabel),
  description: z.string().max(CARD_LIMITS.fieldDescription).optional(),
}).strict();
export type CardFieldOption = z.infer<typeof cardFieldOptionSchema>;

const selectFieldShape = {
  id: z.string().min(1).max(CARD_LIMITS.fieldId),
  label: z.string().min(1).max(CARD_LIMITS.fieldLabel),
  header: z.string().min(1).max(CARD_LIMITS.fieldHeader).optional(),
  options: z.array(cardFieldOptionSchema).min(1),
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
  z.object({
    ...selectFieldShape,
    type: z.literal('single_select'),
    defaultValue: z.string().optional(),
  }).strict(),
  z.object({
    ...selectFieldShape,
    type: z.literal('multi_select'),
    defaultValues: z.array(z.string()).optional(),
  }).strict(),
  z.object({
    id: z.string().min(1).max(CARD_LIMITS.fieldId),
    type: z.literal('toggle'),
    label: z.string().min(1).max(CARD_LIMITS.fieldLabel),
    description: z.string().max(CARD_LIMITS.fieldDescription).optional(),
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
  context: z.string().min(1).max(CARD_LIMITS.context).optional(),
  payload: z.record(z.string(), z.unknown()),
  createdAt: z.string(),
  updatedAt: z.string(),
  createdByRunId: z.string().min(1),
  resolvedAt: z.string().optional(),
  resolvedBy: cardResolvedBySchema.optional(),
  outcomeSummary: z.string().max(CARD_LIMITS.outcomeSummary).optional(),
  outcomeData: z.record(z.string(), z.unknown()).optional(),
  waitId: z.uuid().optional(),
  submitToken: z.uuid().optional(),
  submitStartedAt: z.string().optional(),
  submittedValues: z.record(z.string(), z.unknown()).optional(),
  effectiveTarget: z.record(z.string(), z.unknown()).optional(),
  deliveryPending: cardDeliveryPendingSchema.optional(),
  pr: cardPullRequestIdentitySchema.optional(),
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
  pr: cardPullRequestIdentitySchema.optional(),
});
export type SupervisorCardSummary = z.infer<typeof supervisorCardSummarySchema>;

export const runCardParamSchema = z.object({
  id: z.string().min(1).max(128).regex(/^[A-Za-z0-9._-]+$/),
  cardId: z.uuid(),
});
export type RunCardParam = z.infer<typeof runCardParamSchema>;

export const cardSubmitRequestSchema = z.object({
  values: z.record(z.string(), z.unknown()).optional(),
}).strict();
export type CardSubmitRequest = z.input<typeof cardSubmitRequestSchema>;

export const cardDismissRequestSchema = z.object({}).strict();
export type CardDismissRequest = z.input<typeof cardDismissRequestSchema>;

export const cardResumeRefusalSchema = z.enum(['no_session', 'cancelled', 'refused']);
export type CardResumeRefusal = z.infer<typeof cardResumeRefusalSchema>;

export const cardSubmitResponseSchema = z.object({
  submitted: z.literal(true),
  card: supervisorCardSchema,
  resumed: z.boolean().optional(),
  resumeRefusal: cardResumeRefusalSchema.optional(),
  resumeError: z.string().optional(),
});
export type CardSubmitResponse = z.infer<typeof cardSubmitResponseSchema>;

export const cardDismissResponseSchema = z.object({
  dismissed: z.literal(true),
  card: supervisorCardSchema,
});
export type CardDismissResponse = z.infer<typeof cardDismissResponseSchema>;

export const squawkActionErrorCodeSchema = z.enum([
  'invalid_request',
  'unknown_kind',
  'invalid_payload',
  'invalid_card_policy',
  'blocking_cards_unsupported',
  'cards_full',
  'card_submitting',
  'not_found',
  'persistence',
  'unavailable',
  'unauthorized',
  'manager_disposed',
  'capability_revoked',
  'run_missing',
  'run_not_running',
  'run_stopping',
  'session_replaced',
  'session_closed',
  'run_cancelled',
  'finish_requested',
  'generation_mismatch',
  'root_finish_pending',
  'history_deleting',
  'unsupported_forge',
]);
export type SquawkActionErrorCode = z.infer<typeof squawkActionErrorCodeSchema>;

const squawkActionSetRequestSchema = z.object({
  action: z.literal('set'),
  kind: z.string().trim().min(1).max(CARD_LIMITS.kind),
  title: z.string().trim().min(1).max(CARD_LIMITS.title),
  key: z.string().trim().min(1).max(CARD_LIMITS.key).optional(),
  context: z.string().min(1).max(CARD_LIMITS.context).optional(),
  payload: z.record(z.string(), z.unknown()).optional(),
  blocking: z.boolean().optional(),
  notify: cardNotifySchema.optional(),
}).strict();

const squawkActionClearRequestSchema = z.object({
  action: z.literal('clear'),
  cardId: z.uuid().optional(),
  key: z.string().trim().min(1).max(CARD_LIMITS.key).optional(),
}).strict().refine((value) => value.cardId !== undefined || value.key !== undefined, {
  message: 'clear requires either cardId or key',
  path: ['cardId'],
});

export const squawkActionRequestSchema = z.discriminatedUnion('action', [
  squawkActionSetRequestSchema,
  squawkActionClearRequestSchema,
]);
export type SquawkActionRequest = z.infer<typeof squawkActionRequestSchema>;
export type SquawkActionRequestInput = z.input<typeof squawkActionRequestSchema>;

export const squawkActionAnswerSchema = z.discriminatedUnion('ok', [
  z.discriminatedUnion('action', [
    z.object({
      ok: z.literal(true),
      action: z.literal('set'),
      card: supervisorCardSummarySchema,
      updated: z.boolean(),
      open_cards: z.array(supervisorCardSummarySchema).max(CARD_OPEN_LIMIT),
    }).strict(),
    z.object({
      ok: z.literal(true),
      action: z.literal('clear'),
      card_id: z.uuid(),
      open_cards: z.array(supervisorCardSummarySchema).max(CARD_OPEN_LIMIT),
    }).strict(),
  ]),
  z.object({
    ok: z.literal(false),
    code: squawkActionErrorCodeSchema,
    message: z.string().max(CARD_LIMITS.message),
    open_cards: z.array(supervisorCardSummarySchema).max(CARD_OPEN_LIMIT).optional(),
  }).strict(),
]);
export type SquawkActionAnswer = z.infer<typeof squawkActionAnswerSchema>;

/** What card predicates read from either a `RunSummary` or a full `RunRecord`. */
export interface CardRunInput {
  readonly openCards?: readonly SupervisorCardSummary[] | undefined;
  readonly hasPendingCardDelivery?: true | undefined;
  readonly cards?: readonly SupervisorCard[] | undefined;
}

/** Whether a stored card is currently open (visible in Needs you and counting toward `CARD_OPEN_LIMIT`). */
export function isCardOpen(card: Pick<SupervisorCard, 'phase'> | null | undefined): boolean {
  return Boolean(card && (card.phase === 'open' || card.phase === 'submitting'));
}

function cardPrIdentity(card: SupervisorCard): CardPullRequestIdentity | undefined {
  if (card.pr) return card.pr;
  if (card.kind === 'manual' && typeof card.payload.url === 'string') {
    const parts = pullRequestUrlParts(card.payload.url);
    if (parts) return parts;
  }
  return undefined;
}

/** Project one open or submitting card into its slim `RunSummary` entry. */
export function toSupervisorCardSummary(card: SupervisorCard): SupervisorCardSummary | undefined {
  if (card.phase !== 'open' && card.phase !== 'submitting') return undefined;
  const pr = cardPrIdentity(card);
  return {
    id: card.id,
    kind: card.kind,
    authority: card.authority,
    blocking: card.blocking,
    notify: card.notify,
    phase: card.phase,
    title: card.title,
    ...(pr ? { pr } : {}),
  };
}

/** Project open/submitting cards from a run record; returns undefined when none exist. */
export function projectOpenCards(cards: readonly SupervisorCard[] | undefined): SupervisorCardSummary[] | undefined {
  if (!Array.isArray(cards) || cards.length === 0) return undefined;
  const open = cards.flatMap((card) => {
    const summary = card ? toSupervisorCardSummary(card) : undefined;
    return summary ? [summary] : [];
  });
  return open.length > 0 ? open : undefined;
}

/** True when a run (summary or full record) has at least one open or submitting card. */
export function hasOpenCard(run: CardRunInput | undefined): boolean {
  if (!run) return false;
  if (Array.isArray(run.openCards) && run.openCards.length > 0) return true;
  return Array.isArray(run.cards) && run.cards.some((card) => isCardOpen(card));
}

/** True when a run (summary or full record) still owes post-submit card delivery. */
export function hasPendingCardDelivery(run: CardRunInput | undefined): boolean {
  if (!run) return false;
  if (run.hasPendingCardDelivery === true) return true;
  return Array.isArray(run.cards) && run.cards.some((card) => Boolean(card && card.deliveryPending !== undefined));
}

/** True when any open card or pending card delivery must block automatic archive or retention sweeps. */
export function hasCardArchiveBlocker(run: CardRunInput | undefined): boolean {
  return hasOpenCard(run) || hasPendingCardDelivery(run);
}

/** Number of currently open or submitting cards on a run (summary or full record). */
export function openCardCount(run: CardRunInput | undefined): number {
  if (!run) return 0;
  if (Array.isArray(run.cards)) return run.cards.filter((card) => isCardOpen(card)).length;
  return Array.isArray(run.openCards) ? run.openCards.length : 0;
}

/** True when a run has at least one open or submitting blocking card. */
export function hasBlockingCard(run: CardRunInput | undefined): boolean {
  if (!run) return false;
  if (Array.isArray(run.cards)) return run.cards.some((card) => isCardOpen(card) && card.blocking);
  return Array.isArray(run.openCards) && run.openCards.some((card) => Boolean(card?.blocking));
}
