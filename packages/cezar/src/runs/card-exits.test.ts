// real-clock: fixed ISO fixture timestamps only; no clock-dependent assertions.
import { describe, expect, it } from 'vitest';
import { CARD_CLOSED_RETENTION_LIMIT, cardPhaseSchema, type CardPhase, type SupervisorCard } from '@open-mercato/cezar-contract/cards';
import { makeCardWait } from '@open-mercato/cezar-contract/wait-factories.testkit';
import { CARD_EXITS, closeCards, type CardBarrierEffect, type CardExit, type CardExitId } from './card-exits.ts';

const UUID = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const CREATED = '2026-12-25T10:00:00.000Z';
const NOW = '2026-12-25T12:00:00.000Z';
const OPEN: CardPhase = 'open';
const CLOSED_ID = UUID(1);
const WAIT_ID = 'barrier-1';

function makeCard(n: number, over: Partial<SupervisorCard> = {}): SupervisorCard {
  return {
    id: UUID(n), kind: 'manual', authority: 'supervisor', blocking: true, notify: 'while-open', phase: OPEN,
    title: `Card ${n}`, payload: { step: n }, createdAt: CREATED, updatedAt: CREATED, createdByRunId: UUID(90), ...over,
  };
}

/** Every field an open or submitting card may hold that a closed one must not keep. */
const HELD: Partial<SupervisorCard> = {
  submitToken: UUID(80), submitStartedAt: CREATED, submittedValues: { a: 1 }, effectiveTarget: { b: 2 },
  deliveryPending: 'notify', outcomeSummary: 'old summary', outcomeData: { old: true }, waitId: WAIT_ID,
};

const PASSED = { outcomeSummary: 'done', outcomeData: { ok: true } } as const;

interface Row {
  readonly from: readonly CardPhase[];
  readonly to: CardPhase;
  readonly resolvedBy: SupervisorCard['resolvedBy'];
  readonly event: Record<string, unknown> | undefined;
  readonly barrier: CardBarrierEffect;
  readonly call: Omit<CardExit, 'cardId'>;
}
const byOperator = <Id extends CardExitId>(exit: Id) => ({ exit, resolvedBy: 'operator' as const });
const submitted = { type: 'card.submitted', resolvedBy: 'operator', outcomeSummary: 'done' };

const TABLE: Record<CardExitId, Row> = {
  'agent-clear': { from: ['open'], to: 'cleared', resolvedBy: 'agent', event: { type: 'card.cleared', resolvedBy: 'agent' }, barrier: 'detach', call: { exit: 'agent-clear' } },
  dismiss: { from: ['open'], to: 'dismissed', resolvedBy: 'operator', event: { type: 'card.dismissed', resolvedBy: 'operator' }, barrier: 'none', call: byOperator('dismiss') },
  submit: { from: ['submitting'], to: 'submitted', resolvedBy: 'operator', event: submitted, barrier: 'outcome', call: byOperator('submit') },
  'submit-delivered': { from: ['submitting'], to: 'submitted', resolvedBy: 'operator', event: submitted, barrier: 'detach', call: byOperator('submit-delivered') },
  'question-answer': { from: ['open', 'submitting'], to: 'submitted', resolvedBy: 'operator', event: submitted, barrier: 'outcome', call: byOperator('question-answer') },
  'question-answer-delivered': { from: ['open', 'submitting'], to: 'submitted', resolvedBy: 'operator', event: submitted, barrier: 'detach', call: byOperator('question-answer-delivered') },
  'question-close': { from: ['open', 'submitting'], to: 'cleared', resolvedBy: 'operator', event: { type: 'card.cleared', resolvedBy: 'operator', outcomeSummary: 'done' }, barrier: 'detach', call: byOperator('question-close') },
  stop: { from: ['open', 'submitting'], to: 'cleared', resolvedBy: 'stop', event: { type: 'card.cleared', resolvedBy: 'stop' }, barrier: 'none', call: { exit: 'stop' } },
  'auto-clear': { from: ['open'], to: 'cleared', resolvedBy: 'auto-clear', event: { type: 'card.cleared', resolvedBy: 'auto-clear' }, barrier: 'detach', call: { exit: 'auto-clear' } },
  'finish-merged': { from: ['open'], to: 'cleared', resolvedBy: 'auto-clear', event: { type: 'card.cleared', resolvedBy: 'auto-clear' }, barrier: 'none', call: { exit: 'finish-merged' } },
  archive: { from: ['open', 'submitting'], to: 'cleared', resolvedBy: 'archive', event: undefined, barrier: 'none', call: { exit: 'archive' } },
};

describe('card exits (hearsay-tools/squawk#5859)', () => {
  it.each(Object.keys(TABLE) as CardExitId[])('%s: allowed phases, final phase, stored fields, event and barrier effect', (id) => {
    const row = TABLE[id];
    expect(CARD_EXITS[id].barrier).toBe(row.barrier);
    for (const phase of cardPhaseSchema.options) {
      const card = makeCard(1, { ...HELD, phase });
      const { cards, closed, events } = closeCards({ cards: [card] }, [{ cardId: CLOSED_ID, ...row.call, ...PASSED } as CardExit], NOW);
      if (!row.from.includes(phase)) {
        expect({ cards, closed, events }).toEqual({ cards: [card], closed: [], events: [] });
        continue;
      }
      const expected = {
        ...makeCard(1), phase: row.to, resolvedAt: NOW, updatedAt: NOW, resolvedBy: row.resolvedBy, ...PASSED,
        ...(row.barrier === 'detach' ? {} : { waitId: WAIT_ID }),
      };
      expect(cards).toStrictEqual([expected]);
      expect(closed).toStrictEqual([expected]);
      expect(events).toStrictEqual(row.event ? [{ cardId: CLOSED_ID, kind: 'manual', ...row.event }] : []);
    }
  });

  it('keeps no outcome or delivery the exit does not name, and the card\'s own pull request', () => {
    const pr = { owner: 'o', repo: 'r', number: 7 };
    const { closed } = closeCards({ cards: [makeCard(1, { ...HELD, pr })] }, [{ cardId: CLOSED_ID, exit: 'auto-clear' }], NOW);
    expect(closed).toStrictEqual([{ ...makeCard(1), pr, phase: 'cleared', resolvedAt: NOW, updatedAt: NOW, resolvedBy: 'auto-clear' }]);
  });

  it('saves a follow-up right after the closed card, and cuts a long summary', () => {
    const { cards } = closeCards({ cards: [makeCard(1, { phase: 'submitting' }), makeCard(2)] }, [{
      cardId: CLOSED_ID, exit: 'submit', resolvedBy: 'parent', outcomeSummary: 'x'.repeat(5_000), deliveryPending: 'continue',
      followUp: (closed) => makeCard(3, { title: `After ${closed.title}` }),
    }], NOW);
    expect(cards?.map(({ title }) => title)).toEqual(['Card 1', 'After Card 1', 'Card 2']);
    expect(cards?.[0]).toMatchObject({ outcomeSummary: 'x'.repeat(1_000), deliveryPending: 'continue', resolvedBy: 'parent' });
  });

  it.each(['archive', 'stop'] as const)('%s keeps an old closed card the barrier still refers to when it prunes', (exit) => {
    const old = Array.from({ length: CARD_CLOSED_RETENTION_LIMIT + 1 }, (_, i) => makeCard(10 + i, { phase: 'submitted', resolvedAt: `2026-12-24T10:00:${10 + i}.000Z` }));
    const run = { cards: [...old, makeCard(1)], waits: [makeCardWait({ cardIds: [old[0]!.id] })] };
    const kept = closeCards(run, [{ cardId: CLOSED_ID, exit }], NOW).cards!.map(({ id }) => id);
    expect(kept).toContain(old[0]!.id);
    expect(kept).not.toContain(old[1]!.id);
    expect(kept).toContain(CLOSED_ID);
  });
});
