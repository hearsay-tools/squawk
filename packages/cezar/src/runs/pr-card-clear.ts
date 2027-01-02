import type { SupervisorCard } from '@open-mercato/cezar-contract/cards';
import { uuidFrom } from '../core/uuid-from.ts';
import { cardSweeps } from '../core/card-kind-registry.ts';
import type { RunRecord } from './store.ts';
import { closeCards, stripDeliveryPending, type CardExit } from './card-exits.ts';

/**
 * Pure store-layer Supervisor Card helpers used by `runs/outcome-commit.ts` and re-exported by
 * `workflows/run/card-helpers.ts` so `runs/` stays free of `workflows/` imports.
 */

type OutcomeNotice = Pick<SupervisorCard, 'id' | 'kind' | 'title' | 'resolvedBy' | 'pr' | 'outcomeSummary' | 'outcomeData'>;
const OUTCOME_DATA = '\nOutcome data: ';

/** A queued notice may outlive the closed card. Trust only a header bound to this run and notice ID.
 * Never carry the old summary forward: it may be an instruction to write to GitHub. */
export function readPrunedOutcome(runId: string, noticeId: string, text: string): OutcomeNotice | undefined {
  if (!text.startsWith('Supervisor card "')) return;
  for (const match of text.matchAll(/" \(([\w-]+), id: ([a-f0-9-]{36})\) was submitted by the (operator|supervisor): /gi)) {
    const [, kind, id, who] = match;
    if (!kind || !id || cardOutcomeNoticeId(runId, id) !== noticeId) continue;
    const notice: OutcomeNotice = { kind, id, title: kind, resolvedBy: who === 'supervisor' ? 'parent' : 'operator' };
    const delimiter = text.lastIndexOf(OUTCOME_DATA);
    if (delimiter > match.index) {
      try { notice.outcomeData = JSON.parse(text.slice(delimiter + OUTCOME_DATA.length)); }
      catch { /* The kind projects an unreadable outcome without reusing the old instructions. */ }
    }
    return notice;
  }
}

export function formatCardOutcomeText(card: OutcomeNotice): string {
  const who = card.resolvedBy === 'parent' ? 'supervisor' : 'operator';
  const summary = card.outcomeSummary?.trim() || `Submitted "${card.title}"`;
  const header = `Supervisor card "${card.title}" (${card.kind}, id: ${card.id}) was submitted by the ${who}: ${summary}`;
  return card.outcomeData && Object.keys(card.outcomeData).length ? header + OUTCOME_DATA + JSON.stringify(card.outcomeData) : header;
}

export function cardOutcomeNoticeId(runId: string, cardId: string): string {
  return uuidFrom(`supervisor-card-outcome:${runId}:${cardId}`);
}

/** Deterministic ID of the lifecycle notice delivered to a live run when a PR merge auto-clears a card. */
export function cardAutoClearNoticeId(runId: string, cardId: string): string {
  return uuidFrom(`supervisor-card-auto-clear:${runId}:${cardId}`);
}

export interface PendingFinishCardClear {
  readonly changed: boolean;
  readonly cards: SupervisorCard[] | undefined;
  readonly clearedCards: SupervisorCard[];
  readonly mootNoticeIds: ReadonlySet<string>;
}

/**
 * Pure core transform for `succeed-merged` (spec `.ai/specs/2026-12-09-standing-pr-watch.md` §7):
 * silently clears matching open cards from registered sweeps (`resolvedBy: 'auto-clear'`,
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
  const mootNoticeIds = new Set<string>();
  const exits: CardExit[] = [];
  const sweeps = cardSweeps();
  let delivered = false;
  const settled = existing.map((card) => {
    if (!sweeps.some(sweep => sweep.key(card) === prKey)) return card;
    mootNoticeIds.add(cardAutoClearNoticeId(run.id, card.id));
    mootNoticeIds.add(cardOutcomeNoticeId(run.id, card.id));
    exits.push({ cardId: card.id, exit: 'finish-merged' });
    if ((card.phase !== 'submitted' && card.phase !== 'cleared') || card.deliveryPending === undefined) return card;
    delivered = true;
    return stripDeliveryPending(card);
  });
  const { cards, closed } = closeCards({ cards: settled, waits: run.waits }, exits, now);
  if (!delivered && closed.length === 0) {
    return { changed: false, cards: existing, clearedCards: [], mootNoticeIds };
  }
  return { changed: true, cards, clearedCards: closed, mootNoticeIds };
}
