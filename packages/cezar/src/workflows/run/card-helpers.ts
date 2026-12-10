import { z } from 'zod';
import type { ArchivePullRequestIdentity } from '@open-mercato/cezar-contract';
import {
  cardPullRequestFromRecord,
  isOpenCardPhase,
  pruneClosedCards,
  supervisorCardSchema,
  type CardDeliveryPending,
  type SupervisorCard,
} from '@open-mercato/cezar-contract/cards';
import { uuidFrom } from '../../core/uuid-from.ts';
import { isAskLinkedQuestionCard } from '../../core/question-card.ts';
import type { RunWrites } from '../../runs/ports.ts';
import { pullRequestKey } from '../../runs/pull-requests.ts';
import type { RunRecord } from '../../runs/store.ts';
import { finishing, historyDeleting } from '../../runs/task-rights.ts';
import { barrierReferencedCardIds } from './card-barrier.ts';
import { atContinue } from './launch-read-resolver.ts';
import { familyOf } from './run-guards.ts';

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
export function cardOutcomeNoticeId(runId: string, cardId: string): string {
  return uuidFrom(`supervisor-card-outcome:${runId}:${cardId}`);
}

/** Deterministic ID of the lifecycle notice delivered to a live run when a PR merge auto-clears a card. */
export function cardAutoClearNoticeId(runId: string, cardId: string): string {
  return uuidFrom(`supervisor-card-auto-clear:${runId}:${cardId}`);
}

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

export function stripSubmitScratch(card: SupervisorCard): SupervisorCard {
  const {
    submitToken: _token,
    submitStartedAt: _startedAt,
    submittedValues: _values,
    effectiveTarget: _target,
    ...clean
  } = card;
  return clean;
}

export function stripDeliveryPending(card: SupervisorCard): SupervisorCard {
  const { deliveryPending: _pending, ...clean } = card;
  return clean;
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

const AUTO_CLEAR_CARD_KINDS = new Set(['merge_pr', 'manual']);
const AUTO_CLEAR_LIVE_STATUSES = new Set<RunRecord['status']>(['running', 'waiting']);

/** Extract the PR identity from an open `merge_pr` or PR-linked `manual` card (`submitting` is never touched). */
export function extractAutoClearPr(card: SupervisorCard): ArchivePullRequestIdentity | undefined {
  if (card.phase !== 'open' || !AUTO_CLEAR_CARD_KINDS.has(card.kind)) return undefined;
  return card.pr
    ?? cardPullRequestFromRecord(card.effectiveTarget)
    ?? cardPullRequestFromRecord(card.payload);
}

/** Extract the PR identity from any `merge_pr` or PR-linked `manual` card regardless of phase. */
function extractAnyPhasePrCard(card: SupervisorCard): ArchivePullRequestIdentity | undefined {
  if (!AUTO_CLEAR_CARD_KINDS.has(card.kind)) return undefined;
  return card.pr
    ?? cardPullRequestFromRecord(card.effectiveTarget)
    ?? cardPullRequestFromRecord(card.payload);
}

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

export interface PendingFinishCardClear {
  readonly changed: boolean;
  readonly cards: SupervisorCard[] | undefined;
  readonly clearedCards: SupervisorCard[];
  readonly mootNoticeIds: ReadonlySet<string>;
}

/**
 * Pure core transform for `succeed-merged` (spec `.ai/specs/2026-12-09-standing-pr-watch.md` §7):
 * silently clears matching open `merge_pr` / PR-linked `manual` cards (`resolvedBy: 'auto-clear'`,
 * no `deliveryPending`), strips stale `deliveryPending` on already-closed matching PR cards,
 * leaves non-PR non-blocking cards open untouched, and returns deterministic notice IDs to mark
 * consumed so no moot PR-card notice wakes a finishing run or blocks `archiveWhenDone`.
 */
export function silentAutoClearPrCardsForPendingFinish(
  run: RunRecord,
  prKey: string,
  now: string,
): PendingFinishCardClear {
  const existing = run.cards;
  if (!existing?.length) {
    return { changed: false, cards: undefined, clearedCards: [], mootNoticeIds: new Set() };
  }
  const clearedCards: SupervisorCard[] = [];
  const mootNoticeIds = new Set<string>();
  let changed = false;
  const transformed = existing.map((card) => {
    const pr = extractAnyPhasePrCard(card);
    if (!pr || pullRequestKey(pr) !== prKey) return card;
    mootNoticeIds.add(cardAutoClearNoticeId(run.id, card.id));
    mootNoticeIds.add(cardOutcomeNoticeId(run.id, card.id));
    if (card.phase === 'open') {
      changed = true;
      const cleared = supervisorCardSchema.parse({
        ...stripDeliveryPending(stripSubmitScratch(card)),
        phase: 'cleared',
        resolvedAt: now,
        resolvedBy: 'auto-clear',
        updatedAt: now,
      });
      clearedCards.push(cleared);
      return cleared;
    }
    if ((card.phase === 'submitted' || card.phase === 'cleared') && card.deliveryPending !== undefined) {
      changed = true;
      return stripDeliveryPending(card);
    }
    return card;
  });
  if (!changed) {
    return { changed: false, cards: existing, clearedCards: [], mootNoticeIds };
  }
  const pruned = pruneClosedCards(transformed, barrierReferencedCardIds(run));
  return {
    changed: true,
    cards: pruned.length > 0 ? pruned : undefined,
    clearedCards,
    mootNoticeIds,
  };
}
