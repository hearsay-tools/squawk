// real-clock: pure schema/predicate unit tests using fixed ISO string timestamps without clock comparisons
import { describe, expect, it } from 'vitest';
import {
  CARD_CLOSED_RETENTION_LIMIT,
  CARD_PHASE,
  hasCardArchiveBlocker,
  hasOpenCard,
  isValidCardPolicy,
  summarizeOpenCards,
  trimClosedCards,
  type SupervisorCard,
} from './cards.ts';
import { deriveAttention, needsYou } from './attention.ts';
import { isRetentionCandidate, isSweepable } from './run-predicates.ts';
import { toRunSummary, type RunRecord } from './runs.ts';
import { makeRunRecord, RUN_STATUS } from './test-factories.testkit.ts';

const NOW = '2026-09-22T12:00:00.000Z';

function makeCard(overrides: Partial<SupervisorCard> = {}): SupervisorCard {
  return {
    id: '11111111-1111-4111-8111-111111111111',
    kind: 'manual',
    authority: 'supervisor',
    blocking: false,
    notify: 'while-open',
    phase: CARD_PHASE.open,
    title: 'Review release notes',
    payload: {},
    createdAt: NOW,
    updatedAt: NOW,
    createdByRunId: 'run-1',
    ...overrides,
  };
}

function makeRun(overrides: Partial<RunRecord> = {}): RunRecord {
  return makeRunRecord({ id: 'run-1', title: 'Ship release', status: RUN_STATUS.done, ...overrides });
}

describe('Supervisor Cards contract helpers', () => {
  it('validates all 6 (blocking, notify) policy combinations', () => {
    expect(isValidCardPolicy(false, 'never')).toBe(true);
    expect(isValidCardPolicy(false, 'while-open')).toBe(true);
    expect(isValidCardPolicy(false, 'always')).toBe(true);
    expect(isValidCardPolicy(true, 'while-open')).toBe(true);
    expect(isValidCardPolicy(true, 'never')).toBe(false);
    expect(isValidCardPolicy(true, 'always')).toBe(false);
  });

  it('omits openCards and hasPendingCardDelivery on runs without cards and projects them when present', () => {
    const bare = toRunSummary(makeRun());
    expect('openCards' in bare).toBe(false);
    expect('hasPendingCardDelivery' in bare).toBe(false);

    const withCards = toRunSummary(makeRun({
      cards: [
        makeCard({ payload: { pr: { owner: 'hearsay-tools', repo: 'squawk', number: 42 } } }),
        makeCard({ id: '22222222-2222-4222-8222-222222222222', phase: CARD_PHASE.submitted, deliveryPending: 'continue' }),
      ],
    }));
    expect(withCards.openCards).toHaveLength(1);
    expect(withCards.openCards?.[0]?.pr).toEqual({ owner: 'hearsay-tools', repo: 'squawk', number: 42 });
    expect(withCards.hasPendingCardDelivery).toBe(true);
    expect(summarizeOpenCards([makeCard({ phase: CARD_PHASE.dismissed })])).toBeUndefined();
  });

  it('keeps deriveAttention on real execution rung while marking unarchived runs with open cards as needsYou', () => {
    const run = makeRun({ status: RUN_STATUS.done, cards: [makeCard()] });
    expect(deriveAttention(run).rung).toBe('done');
    expect(hasOpenCard(run)).toBe(true);
    expect(needsYou(run)).toBe(true);
    expect(needsYou({ ...run, archived: true })).toBe(false);
  });

  it('blocks sweep and retention predicates on openCards or deliveryPending', () => {
    const clean = makeRun({ status: RUN_STATUS.done });
    expect(isSweepable(clean)).toBe(true);
    expect(isRetentionCandidate(clean)).toBe(true);

    const open = makeRun({ status: RUN_STATUS.done, cards: [makeCard()] });
    expect(hasCardArchiveBlocker(open)).toBe(true);
    expect(isSweepable(open)).toBe(false);
    expect(isRetentionCandidate(open)).toBe(false);

    const pending = makeRun({ status: RUN_STATUS.done, cards: [makeCard({ phase: CARD_PHASE.submitted, deliveryPending: 'continue' })] });
    expect(isSweepable(pending)).toBe(false);
    expect(isRetentionCandidate(pending)).toBe(false);
  });

  it('retains up to 16 recently closed cards and exempts deliveryPending and protected ids', () => {
    const pendingCard = makeCard({ id: '00000000-0000-4000-8000-000000000001', phase: CARD_PHASE.submitted, deliveryPending: 'continue' });
    const protectedCard = makeCard({ id: '00000000-0000-4000-8000-000000000002', phase: CARD_PHASE.submitted });
    const closed = Array.from({ length: 20 }, (_, i) =>
      makeCard({
        id: `00000000-0000-4000-8000-${String(i + 10).padStart(12, '0')}`,
        phase: CARD_PHASE.dismissed,
        resolvedAt: `2026-09-22T12:${String(i).padStart(2, '0')}:00.000Z`,
      }));
    const newlyClosedAtFront = makeCard({
      id: '00000000-0000-4000-8000-000000000098',
      phase: CARD_PHASE.submitted,
      resolvedAt: '2026-09-22T13:00:00.000Z',
    });
    const open = makeCard({ id: '00000000-0000-4000-8000-000000000099', phase: CARD_PHASE.open });
    const trimmed = trimClosedCards([newlyClosedAtFront, open, pendingCard, protectedCard, ...closed], new Set([protectedCard.id]));
    expect(trimmed.map(c => c.id)).toContain(open.id);
    expect(trimmed.map(c => c.id)).toContain(newlyClosedAtFront.id);
    expect(trimmed.map(c => c.id)).toContain(pendingCard.id);
    expect(trimmed.map(c => c.id)).toContain(protectedCard.id);
    expect(trimmed.map(c => c.id)).not.toContain(closed[0]!.id);
    expect(trimmed).toHaveLength(1 + 2 + CARD_CLOSED_RETENTION_LIMIT);
  });
});
