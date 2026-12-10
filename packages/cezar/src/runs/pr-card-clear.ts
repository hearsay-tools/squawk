import type { ArchivePullRequestIdentity } from '@open-mercato/cezar-contract';
import {
  cardPullRequestFromRecord,
  pruneClosedCards,
  supervisorCardSchema,
  type SupervisorCard,
} from '@open-mercato/cezar-contract/cards';
import { uuidFrom } from '../core/uuid-from.ts';
import { pullRequestKey } from './pull-requests.ts';
import type { RunRecord } from './store.ts';
import { cardBarrierReferencedCardIds } from './wait-helpers.ts';

/**
 * Pure store-layer Supervisor Card helpers used by `runs/outcome-commit.ts` and re-exported by
 * `workflows/run/card-helpers.ts` so `runs/` stays free of `workflows/` imports.
 */

const AUTO_CLEAR_CARD_KINDS = new Set(['merge_pr', 'manual']);

export function cardOutcomeNoticeId(runId: string, cardId: string): string {
  return uuidFrom(`supervisor-card-outcome:${runId}:${cardId}`);
}

/** Deterministic ID of the lifecycle notice delivered to a live run when a PR merge auto-clears a card. */
export function cardAutoClearNoticeId(runId: string, cardId: string): string {
  return uuidFrom(`supervisor-card-auto-clear:${runId}:${cardId}`);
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
  const pruned = pruneClosedCards(transformed, cardBarrierReferencedCardIds(run.waits));
  return {
    changed: true,
    cards: pruned.length > 0 ? pruned : undefined,
    clearedCards,
    mootNoticeIds,
  };
}
