import { z } from 'zod';
import {
  isOpenCardPhase,
  pruneClosedCards,
  supervisorCardSchema,
  type CardDeliveryPending,
  type SupervisorCard,
} from '@open-mercato/cezar-contract/cards';
import { isAskLinkedQuestionCard } from '../../core/question-card.ts';
import { uuidFrom } from '../../core/uuid-from.ts';
import type { RunWrites } from '../../runs/ports.ts';
import {
  cardAutoClearNoticeId,
  cardOutcomeNoticeId,
  extractAutoClearPr,
  silentAutoClearPrCardsForPendingFinish,
  stripDeliveryPending,
  stripSubmitScratch,
  type PendingFinishCardClear,
} from '../../runs/pr-card-clear.ts';
import { pullRequestKey } from '../../runs/pull-requests.ts';
import type { RunRecord } from '../../runs/store.ts';
import { finishing, historyDeleting } from '../../runs/task-rights.ts';
import { barrierReferencedCardIds } from './card-barrier.ts';
import { atContinue } from './launch-read-resolver.ts';
import { familyOf } from './run-guards.ts';

export {
  cardAutoClearNoticeId,
  cardOutcomeNoticeId,
  extractAutoClearPr,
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

const uuidSchema = z.uuid();

export function noticeParentRunId(run: RunRecord): string {
  const family = familyOf(run);
  return uuidSchema.safeParse(family).success ? family : uuidFrom(`family:${family}`);
}

/** Deterministic ID of the worker-to-parent lifecycle notice for a card (§Case Table 1a). */
export function supervisorCardNoticeId(workerRunId: string, cardId: string): string {
  return uuidFrom(`supervisor-card:${workerRunId}:${cardId}`);
}

/** Deterministic ID of the outcome notice delivered to a run after a card submits. */
export function formatAutoClearCardNotice(card: SupervisorCard, prKey?: string): string {
  const subject = prKey ? `Pull request ${prKey}` : 'The linked pull request';
  return `${subject} merged externally; supervisor card "${card.title}" (${card.kind}, id: ${card.id}) was auto-cleared.`;
}

export function formatWorkerCardNotice(workerId: string, card: SupervisorCard): string {
  const lines = [
    `Your supervised task ${workerId} opened a supervisor card (${card.id}, kind: ${card.kind}): "${card.title}".`,
    ...(card.context?.trim() ? [`Context: ${card.context.trim().slice(0, 600)}`] : []),
    `Submit or dismiss it via POST /runs/${workerId}/cards/${card.id}/submit or /dismiss.`,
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

export function hasNonAskBlockingOpenCard(run: Pick<RunRecord, 'cards'> | undefined): boolean {
  return (run?.cards ?? []).some((card) => isOpenCardPhase(card.phase) && card.blocking && !isAskLinkedQuestionCard(card));
}

const AUTO_CLEAR_LIVE_STATUSES = new Set<RunRecord['status']>(['running', 'waiting']);

export function canReceiveAutoClearNotice(run: RunRecord, card: Pick<SupervisorCard, 'notify'>): boolean {
  if (card.notify !== 'while-open') return false;
  if (!AUTO_CLEAR_LIVE_STATUSES.has(run.status) || run.stopping) return false;
  return !(run.delegation?.role === 'worker' && run.delegation.destroy);
}

/** Find all open `merge_pr` or PR-linked `manual` cards whose PR key is in `mergedKeys`. */
export function findMatchedAutoClearCards(
  cards: readonly SupervisorCard[],
  mergedKeys: ReadonlyMap<string, unknown> | ReadonlySet<string>,
): Array<{ card: SupervisorCard; prKey: string }> {
  const matched: Array<{ card: SupervisorCard; prKey: string }> = [];
  for (const card of cards) {
    const pr = extractAutoClearPr(card);
    if (!pr) continue;
    const key = pullRequestKey(pr);
    if (mergedKeys.has(key)) matched.push({ card, prKey: key });
  }
  return matched;
}

/** Persist matched auto-cleared PR cards for the background `card-auto-clear` sweep. */
export function commitAutoClearedCards(
  store: Pick<RunWrites, 'updateRun'>,
  run: RunRecord,
  matched: readonly { card: SupervisorCard; prKey: string }[],
  now: string,
): void {
  const matchedIds = new Set(matched.map((entry) => entry.card.id));
  const updatedCards = pruneClosedCards(
    (run.cards ?? []).map((card) => {
      if (!matchedIds.has(card.id)) return card;
      const deliveryPending = canReceiveAutoClearNotice(run, card) ? ('notify' as const) : undefined;
      return supervisorCardSchema.parse({
        ...stripSubmitScratch(card),
        phase: 'cleared',
        resolvedAt: now,
        resolvedBy: 'auto-clear',
        ...(deliveryPending ? { deliveryPending } : {}),
        updatedAt: now,
      });
    }),
    barrierReferencedCardIds(run),
  );
  store.updateRun(run.id, { cards: updatedCards.length > 0 ? updatedCards : undefined });
}
