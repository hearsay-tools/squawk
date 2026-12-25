/**
 * The card exit table (hearsay-tools/squawk#5859). A card exit (`CARD_EXITS`) is one way a
 * supervisor card closes: the phases it may leave, the phase it ends in, the event it writes and
 * what it does to the run's card barrier. `closeCards` is the one place that builds a closed card.
 *
 * This part is pure and imports nothing from `workflows/`. A store path inside another commit
 * (archive, the merged PR at a pending finish) uses `closeCards` alone. A live run closes its cards
 * through `workflows/run/card-exit-apply.ts`, which writes the cards, then the event, then applies
 * the barrier effect.
 */
import {
  CARD_OUTCOME_SUMMARY_MAX,
  pruneClosedCards,
  type CardOpenPhase,
  type CardPhase,
  type CardResolvedBy,
  type SupervisorCard,
} from '@open-mercato/cezar-contract/cards';
import type { RunRecord } from './store.ts';
import { cardBarrierReferencedCardIds } from './wait-helpers.ts';

type ClosedPhase = Exclude<CardPhase, CardOpenPhase>;

/**
 * What an exit does to the open card barrier wait. `detach`: the card leaves the barrier with no
 * outcome, and loses its `waitId`, so a restart never attaches it again. `outcome`: the barrier
 * records the card's outcome, and the card keeps its `waitId`. `none`: the exit has no barrier effect
 * of its own, so the card keeps its `waitId` too.
 */
export type CardBarrierEffect = 'none' | 'detach' | 'outcome';

export interface CardExitSpec {
  readonly from: readonly CardOpenPhase[];
  readonly to: ClosedPhase;
  readonly barrier: CardBarrierEffect;
  /** Absent: the exit is silent. `summary`: the event carries the card's outcome summary. */
  readonly event?: { readonly type: 'card.submitted' | 'card.cleared' | 'card.dismissed'; readonly summary?: true };
  /** Absent: the caller names who closed the card. */
  readonly resolvedBy?: CardResolvedBy;
}

const SUBMITTED = { type: 'card.submitted', summary: true } as const;
const CLEARED = { type: 'card.cleared' } as const;

export const CARD_EXITS = {
  /** The agent withdrew the card (`squawk_action clear`). */
  'agent-clear': { from: ['open'], to: 'cleared', event: CLEARED, barrier: 'detach', resolvedBy: 'agent' },
  dismiss: { from: ['open'], to: 'dismissed', event: { type: 'card.dismissed' }, barrier: 'none' },
  submit: { from: ['submitting'], to: 'submitted', event: SUBMITTED, barrier: 'outcome' },
  /** The submit itself reached the agent, so the barrier has nothing left to deliver. */
  'submit-delivered': { from: ['submitting'], to: 'submitted', event: SUBMITTED, barrier: 'detach' },
  'question-answer': { from: ['open', 'submitting'], to: 'submitted', event: SUBMITTED, barrier: 'outcome' },
  /** The answer reached the agent as its own message. */
  'question-answer-delivered': { from: ['open', 'submitting'], to: 'submitted', event: SUBMITTED, barrier: 'detach' },
  /** The question closed unanswered. */
  'question-close': { from: ['open', 'submitting'], to: 'cleared', event: { type: 'card.cleared', summary: true }, barrier: 'detach' },
  /** Operator Stop. No barrier effect: Stop then cancels every wait of the run. */
  stop: { from: ['open', 'submitting'], to: 'cleared', event: CLEARED, barrier: 'none', resolvedBy: 'stop' },
  /** The background sweep: the card's pull request merged, or can no longer merge. */
  'auto-clear': { from: ['open'], to: 'cleared', event: CLEARED, barrier: 'detach', resolvedBy: 'auto-clear' },
  /** The pull request a pending finish waits for merged. No barrier effect: the finish commit cancels
   *  every wait. The wait engine writes the event after that commit. */
  'finish-merged': { from: ['open'], to: 'cleared', event: CLEARED, barrier: 'none', resolvedBy: 'auto-clear' },
  /** No barrier effect: archive closes only cards that do not block. */
  archive: { from: ['open', 'submitting'], to: 'cleared', barrier: 'none', resolvedBy: 'archive' },
} as const satisfies Record<string, CardExitSpec>;

export type CardExitId = keyof typeof CARD_EXITS;

/** The exits whose row names who closed the card. */
type SelfResolvedExitId = { [Id in CardExitId]: (typeof CARD_EXITS)[Id] extends { resolvedBy: CardResolvedBy } ? Id : never }[CardExitId];

/** One card to close, and what its row cannot know. */
export type CardExit = Pick<SupervisorCard, 'outcomeSummary' | 'outcomeData' | 'deliveryPending'> & {
  readonly cardId: string;
  /** The pull request the submit settled on. Absent: the card keeps its own. */
  readonly pr?: SupervisorCard['pr'];
  /** The open card the closed one leaves behind, saved right after it in the same write. */
  readonly followUp?: (closed: SupervisorCard) => SupervisorCard | undefined;
} & (
  | { readonly exit: SelfResolvedExitId; readonly resolvedBy?: never }
  | { readonly exit: Exclude<CardExitId, SelfResolvedExitId>; readonly resolvedBy: CardResolvedBy }
);

export interface CardExitEvent {
  readonly type: NonNullable<CardExitSpec['event']>['type'];
  readonly cardId: string;
  readonly kind: string;
  readonly resolvedBy: CardResolvedBy;
  readonly outcomeSummary?: string;
  readonly [key: string]: unknown;
}

export interface CardClosing {
  /** The run's new card list, pruned; undefined when no card is left. */
  readonly cards: SupervisorCard[] | undefined;
  readonly closed: SupervisorCard[];
  readonly events: CardExitEvent[];
}

/** The card without the fields a submit holds while it runs. */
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

/** Whether a card in `phase` may close by `exit`. */
export function canExitCard(exit: CardExitId, phase: CardPhase): boolean {
  return (CARD_EXITS[exit].from as readonly CardPhase[]).includes(phase);
}

function closedCard(card: SupervisorCard, exit: CardExit, now: string): SupervisorCard & { resolvedBy: CardResolvedBy } {
  const row: CardExitSpec = CARD_EXITS[exit.exit];
  const { waitId, outcomeSummary: _summary, outcomeData: _data, ...base } = stripDeliveryPending(stripSubmitScratch(card));
  return {
    ...base,
    ...(waitId !== undefined && row.barrier !== 'detach' ? { waitId } : {}),
    ...(exit.pr ? { pr: exit.pr } : {}),
    phase: row.to,
    resolvedAt: now,
    resolvedBy: (row.resolvedBy ?? exit.resolvedBy)!,
    ...(exit.outcomeSummary !== undefined ? { outcomeSummary: exit.outcomeSummary.slice(0, CARD_OUTCOME_SUMMARY_MAX) } : {}),
    ...(exit.outcomeData !== undefined ? { outcomeData: exit.outcomeData } : {}),
    ...(exit.deliveryPending !== undefined ? { deliveryPending: exit.deliveryPending } : {}),
    updatedAt: now,
  };
}

/**
 * Close the cards `exits` name on `run` at `now`. A card that is not in a phase its exit may leave
 * stays as it is. The list is pruned with the ids the card barrier still refers to.
 */
export function closeCards(run: Pick<RunRecord, 'cards' | 'waits'>, exits: readonly CardExit[], now: string): CardClosing {
  const byCard = new Map(exits.map((exit) => [exit.cardId, exit]));
  const closed: SupervisorCard[] = [];
  const events: CardExitEvent[] = [];
  const next = (run.cards ?? []).flatMap((card) => {
    const exit = byCard.get(card.id);
    if (!exit || !canExitCard(exit.exit, card.phase)) return [card];
    const after = closedCard(card, exit, now);
    closed.push(after);
    const { event }: CardExitSpec = CARD_EXITS[exit.exit];
    if (event) {
      const summary = event.summary ? after.outcomeSummary : undefined;
      events.push({ type: event.type, cardId: after.id, kind: after.kind, resolvedBy: after.resolvedBy, ...(summary !== undefined ? { outcomeSummary: summary } : {}) });
    }
    const followUp = exit.followUp?.(after);
    return followUp ? [after, followUp] : [after];
  });
  const cards = pruneClosedCards(next, cardBarrierReferencedCardIds(run.waits));
  return { cards: cards.length > 0 ? cards : undefined, closed, events };
}
