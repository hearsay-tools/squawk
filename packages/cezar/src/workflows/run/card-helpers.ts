import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import {
  CARD_CHANGED_CODE,
  CARD_OUTCOME_SUMMARY_MAX,
  pruneClosedCards,
  supervisorCardSchema,
  type CardDeliveryPending,
  type SquawkActionSetRequest,
  type SupervisorCard,
} from '@open-mercato/cezar-contract/cards';
import type { CardExecutionResult } from '../../core/card-kind-registry.ts';
import { isTaskActor, type TaskActor } from '../../core/task-actor-policy.ts';
import { uuidFrom } from '../../core/uuid-from.ts';
import type { RunWrites } from '../../runs/ports.ts';
import {
  cardAutoClearNoticeId,
  cardOutcomeNoticeId,
  silentAutoClearPrCardsForPendingFinish,
  stripDeliveryPending,
  stripSubmitScratch,
  type PendingFinishCardClear,
} from '../../runs/pr-card-clear.ts';
import type { RunRecord } from '../../runs/store.ts';
import { finishing, historyDeleting } from '../../runs/task-rights.ts';
import { barrierReferencedCardIds } from './card-barrier.ts';
import { atContinue } from './launch-read-resolver.ts';
import { familyOf } from './run-guards.ts';

export {
  cardAutoClearNoticeId,
  cardOutcomeNoticeId,
  silentAutoClearPrCardsForPendingFinish,
  stripDeliveryPending,
  stripSubmitScratch,
  type PendingFinishCardClear,
};

/** Pure helpers for `CardController` (`card-controller.ts`). */

export const LIVE_STATUSES: ReadonlySet<RunRecord['status']> = new Set(['queued', 'running', 'waiting']);
export const CONTINUABLE_STATUSES: ReadonlySet<RunRecord['status']> = new Set(['done', 'review', 'failed']);

export class CardActionError extends Error {
  constructor(
    readonly status: 400 | 404 | 409,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'CardActionError';
  }
}

/** Now, or one millisecond after `previous` when the clock has not passed it. */
export function laterTimestamp(previous: string | undefined): string {
  const after = previous === undefined ? Number.NaN : Date.parse(previous) + 1;
  return new Date(Number.isNaN(after) ? Date.now() : Math.max(Date.now(), after)).toISOString();
}

/** A card whose submit ended without a result: open again, with the same content version. */
export function reopenedCard(card: SupervisorCard): SupervisorCard {
  return { ...stripSubmitScratch(card), phase: 'open', touchedAt: laterTimestamp(card.touchedAt) };
}

/** Tells the agent which key its card has when the kind chose another one. */
export function keyNotice(request: Pick<SquawkActionSetRequest, 'key'>, { key }: SupervisorCard): { notice?: string } {
  return request.key === undefined || request.key === key ? {} : { notice: `Squawk uses the key "${key}" for this card, not "${request.key}".` };
}

/** The open card that a submitted card leaves behind (`CardExecutionResult.followUp`). */
export function followUpCard(
  submitted: SupervisorCard,
  { followUp }: CardExecutionResult,
): SupervisorCard | undefined {
  if (!followUp) return undefined;
  const { id, title, payload } = followUp;
  const { key, kind, authority, notify, context, attachments, pr, createdByRunId, updatedAt } = submitted;
  return {
    id, kind, authority, blocking: false, notify, phase: 'open', title, payload, createdAt: updatedAt, updatedAt, createdByRunId,
    ...(key !== undefined ? { key } : {}),
    ...(context !== undefined ? { context } : {}),
    ...(attachments ? { attachments } : {}),
    ...(pr ? { pr } : {}),
  };
}

/** What a person reads and decides on, as it is saved. */
function cardContent({ title, context, attachments, payload, blocking, notify, pr }: SupervisorCard): unknown {
  return JSON.parse(JSON.stringify({ title, context, attachments, payload, blocking, notify, pr }));
}

export function sameCardContent(a: SupervisorCard, b: SupervisorCard): boolean {
  return isDeepStrictEqual(cardContent(a), cardContent(b));
}

/** Refuse a submit of content that is not the card's. A parent task must read the card again, so
 *  the refusal says where, and never names the new `updatedAt`. */
export function assertCardAsRead(card: SupervisorCard, readUpdatedAt: string, runId: string, actor: TaskActor): void {
  if (card.updatedAt === readUpdatedAt) return;
  throw new CardActionError(409, CARD_CHANGED_CODE, isTaskActor(actor)
    ? `This card changed after you read it. Nothing was submitted. Read it again with GET /runs/${runId} before you decide.`
    : 'This card changed after you read it. Nothing was submitted. Check it before you submit.');
}

/** The first problem of a refused value, with the name of its field. */
export function firstIssueText(error: z.ZodError): string {
  const issue = error.issues[0];
  if (!issue) return 'validation failed';
  return issue.path.length > 0 ? `${issue.path.join('.')}: ${issue.message}` : issue.message;
}

const uuidSchema = z.uuid();

export function noticeParentRunId(run: RunRecord): string {
  const family = familyOf(run);
  return uuidSchema.safeParse(family).success ? family : uuidFrom(`family:${family}`);
}

/** Deterministic ID of the worker-to-parent lifecycle notice for a card (§Case Table 1a). */
export function supervisorCardNoticeId(workerRunId: string, cardId: string): string {
  return uuidFrom(`supervisor-card:${workerRunId}:${cardId}`);
}

/** `reason` is set when the card was cleared because its PR can no longer merge, not because it merged. */
export function formatAutoClearCardNotice(card: SupervisorCard, prKey?: string, reason?: string): string {
  const subject = prKey ? `Pull request ${prKey}` : 'The linked pull request';
  const cleared = `supervisor card "${card.title}" (${card.kind}, id: ${card.id}) was auto-cleared.`;
  return reason
    ? `${subject} can no longer merge: ${reason} Its ${cleared}`
    : `${subject} merged externally; ${cleared}`;
}

/** An open card the sweep clears; `reason` says why its PR can no longer merge (absent: it merged). */
export interface AutoClearMatch {
  readonly card: SupervisorCard;
  readonly prKey: string;
  readonly reason?: string | undefined;
}

export function formatWorkerCardNotice(workerId: string, card: SupervisorCard): string {
  const lines = [
    `Your supervised task ${workerId} opened a supervisor card (${card.id}, kind: ${card.kind}): "${card.title}".`,
    ...(card.context?.trim() ? [`Context: ${card.context.trim().slice(0, 600)}`] : []),
    `Submit it with POST /runs/${workerId}/cards/${card.id}/submit and the body {"updatedAt":"${card.updatedAt}","values":{…}}, or dismiss it with POST /runs/${workerId}/cards/${card.id}/dismiss.`,
    `updatedAt names the content you read. When the card changed since, the submit is refused with ${CARD_CHANGED_CODE}: read the card again with GET /runs/${workerId}.`,
  ];
  return lines.join('\n');
}

export function formatCardOutcomeText(card: SupervisorCard): string {
  const who = card.resolvedBy === 'parent' ? 'supervisor' : 'operator';
  const summary = card.outcomeSummary?.trim() || `Submitted "${card.title}"`;
  const lines = [
    `Supervisor card "${card.title}" (${card.kind}, id: ${card.id}) was submitted by the ${who}: ${summary}`,
  ];
  if (card.outcomeData && Object.keys(card.outcomeData).length > 0) {
    lines.push(`Outcome data: ${JSON.stringify(card.outcomeData)}`);
  }
  return lines.join('\n');
}

export function hasAcceptedCardContinuation(run: RunRecord, card: Pick<SupervisorCard, 'id' | 'kind'>): boolean {
  const marker = `(${card.kind}, id: ${card.id}) was submitted by the `;
  return atContinue.hasPendingText(run, marker);
}

export function deliveryIntentFor(card: SupervisorCard, status: RunRecord['status']): CardDeliveryPending | undefined {
  if (card.notify === 'never') return undefined;
  if (LIVE_STATUSES.has(status)) return 'notify';
  if (card.notify === 'always' && CONTINUABLE_STATUSES.has(status)) return 'continue';
  return undefined;
}

export function isParentEligibleForCardNotice(parent: RunRecord | undefined): parent is RunRecord {
  if (!parent) return false;
  if (parent.delegation?.role === 'invalid') return false;
  if (!LIVE_STATUSES.has(parent.status)) return false;
  if (parent.stopping || finishing(parent) || historyDeleting(parent)) return false;
  if (parent.delegation?.role === 'worker' && parent.delegation.destroy) return false;
  return true;
}

export function activeContinueRace(error: string | undefined, status: RunRecord['status'] | undefined): boolean {
  if (status && LIVE_STATUSES.has(status)) return true;
  if (!error) return false;
  return /cannot continue|still active|already active/i.test(error);
}

export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

export function noSessionContinueRefusal(error: string | undefined): boolean {
  return Boolean(error && /no agent session to resume|removed runner|no longer ships|is no longer supported/i.test(error));
}

export function permanentUnavailableContinueRefusal(error: string | undefined, run: RunRecord | undefined): boolean {
  if (!run || run.archived) return true;
  if (run.delegation?.role === 'invalid' || (run.delegation?.role === 'worker' && run.delegation.destroy) || historyDeleting(run)) {
    return true;
  }
  return Boolean(error && /not found|record is invalid|being destroyed|history deletion is pending/i.test(error));
}

const AUTO_CLEAR_LIVE_STATUSES = new Set<RunRecord['status']>(['running', 'waiting']);

export function canReceiveAutoClearNotice(run: RunRecord, card: Pick<SupervisorCard, 'notify'>): boolean {
  if (card.notify !== 'while-open') return false;
  if (!AUTO_CLEAR_LIVE_STATUSES.has(run.status) || run.stopping) return false;
  return !(run.delegation?.role === 'worker' && run.delegation.destroy);
}

/** Persist matched auto-cleared PR cards for the background `card-auto-clear` sweep. */
export function commitAutoClearedCards(
  store: Pick<RunWrites, 'updateRun'>,
  run: RunRecord,
  matched: readonly AutoClearMatch[],
  now: string,
): void {
  const reasons = new Map(matched.map((entry) => [entry.card.id, entry.reason]));
  const updatedCards = pruneClosedCards(
    (run.cards ?? []).map((card) => {
      if (!reasons.has(card.id)) return card;
      const reason = reasons.get(card.id);
      const deliveryPending = canReceiveAutoClearNotice(run, card) ? ('notify' as const) : undefined;
      // The notice reads the reason from `outcomeSummary`, so a merged clear must not keep an old one.
      const { outcomeSummary: _previous, ...base } = stripSubmitScratch(card);
      return supervisorCardSchema.parse({
        ...base,
        phase: 'cleared',
        resolvedAt: now,
        resolvedBy: 'auto-clear',
        ...(reason ? { outcomeSummary: reason.slice(0, CARD_OUTCOME_SUMMARY_MAX) } : {}),
        ...(deliveryPending ? { deliveryPending } : {}),
        updatedAt: now,
      });
    }),
    barrierReferencedCardIds(run),
  );
  store.updateRun(run.id, { cards: updatedCards.length > 0 ? updatedCards : undefined });
}
