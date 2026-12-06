// real-clock: pure schema and predicate tests with fixed ISO fixture strings
import { describe, expect, it } from 'vitest';
import { activityRunSchema } from './activity.ts';
import { deriveAttention, deriveWebhookState, needsYou } from './attention.ts';
import {
  CARD_OPEN_LIMIT,
  CARD_RECENT_CLOSED_LIMIT,
  cardFieldSchema,
  hasBlockingCard,
  hasCardArchiveBlocker,
  hasOpenCard,
  hasPendingCardDelivery,
  openCardCount,
  projectOpenCards,
  squawkActionAnswerSchema,
  squawkActionRequestSchema,
  supervisorCardSchema,
  toSupervisorCardSummary,
  type SupervisorCard,
} from './cards.ts';
import { isRetentionCandidate, isSweepable, RETENTION_RUN_RULE, SWEEPABLE_RUN_RULE } from './run-predicates.ts';
import { runRecordSchema, runSummarySchema, toRunSummary, type RunRecord } from './runs.ts';
import { makeRunRecord, RUN_STATUS } from './test-factories.testkit.ts';

const CARD_ID_1 = '11111111-1111-4111-8111-111111111111';
const CARD_ID_2 = '22222222-2222-4222-8222-222222222222';
const NOW = '2026-12-06T12:00:00.000Z';
const OPEN_PHASE: SupervisorCard['phase'] = 'open';
const SUBMITTED_PHASE: SupervisorCard['phase'] = 'submitted';

function baseRun(overrides: Partial<RunRecord> = {}): RunRecord {
  return makeRunRecord({
    id: 'run-1',
    title: 'Sample run',
    workflow: 'quick-task',
    task: 'Do work',
    status: RUN_STATUS.done,
    createdAt: NOW,
    finishedAt: NOW,
    tokensUsed: 0,
    archived: false,
    steps: [],
    ...overrides,
  });
}

function makeCard(overrides: Partial<SupervisorCard> = {}): SupervisorCard {
  return {
    id: CARD_ID_1,
    kind: 'manual',
    authority: 'supervisor',
    blocking: false,
    notify: 'while-open',
    phase: OPEN_PHASE,
    title: 'Review deploy checklist',
    payload: {},
    createdAt: NOW,
    updatedAt: NOW,
    createdByRunId: 'run-1',
    ...overrides,
  };
}

describe('Supervisor Cards contract', () => {
  it('defines limits and validates declarative CardField union variants', () => {
    expect(CARD_OPEN_LIMIT).toBe(5);
    expect(CARD_RECENT_CLOSED_LIMIT).toBe(16);

    expect(cardFieldSchema.parse({ id: 'note', type: 'text', label: 'Note', multiline: true })).toMatchObject({ type: 'text' });
    expect(cardFieldSchema.parse({
      id: 'env', type: 'single_select', label: 'Environment', header: 'Env',
      options: [{ value: 'prod', label: 'Production' }],
    })).toMatchObject({ type: 'single_select' });
    expect(cardFieldSchema.parse({
      id: 'tags', type: 'multi_select', label: 'Tags', header: 'Tags',
      options: [{ value: 'a', label: 'A' }, { value: 'b', label: 'B' }],
      defaultValues: ['a'],
    })).toMatchObject({ type: 'multi_select' });
    expect(cardFieldSchema.parse({ id: 'force', type: 'toggle', label: 'Force', defaultValue: false })).toMatchObject({ type: 'toggle' });
    expect(cardFieldSchema.parse({ id: 'pr', type: 'display', label: 'PR', value: '#42', href: 'https://github.com/o/r/pull/42' })).toMatchObject({ type: 'display' });

    expect(cardFieldSchema.safeParse({
      id: 'env', type: 'single_select', label: 'Environment', header: 'TooLongHeader!',
      options: [{ value: 'prod', label: 'Production' }],
    }).success).toBe(false);
  });

  it('validates squawk_action set and clear requests and answers', () => {
    expect(squawkActionRequestSchema.parse({ action: 'set', kind: 'manual', title: 'Check staging' })).toMatchObject({
      action: 'set', kind: 'manual', title: 'Check staging',
    });
    expect(squawkActionRequestSchema.parse({ action: 'clear', cardId: CARD_ID_1 })).toEqual({ action: 'clear', cardId: CARD_ID_1 });
    expect(squawkActionRequestSchema.parse({ action: 'clear', key: 'deploy' })).toEqual({ action: 'clear', key: 'deploy' });
    expect(squawkActionRequestSchema.safeParse({ action: 'clear' }).success).toBe(false);

    const summary = toSupervisorCardSummary(makeCard())!;
    expect(squawkActionAnswerSchema.parse({ ok: true, action: 'set', card: summary, updated: false, open_cards: [summary] })).toMatchObject({ ok: true, action: 'set' });
    expect(squawkActionAnswerSchema.parse({ ok: true, action: 'clear', card_id: CARD_ID_1, open_cards: [] })).toMatchObject({ ok: true, action: 'clear' });
    expect(squawkActionAnswerSchema.parse({ ok: false, code: 'cards_full', message: 'limit reached', open_cards: [summary] })).toMatchObject({ ok: false, code: 'cards_full' });
  });

  it('keeps runs without cards free of extra keys on record and summary', () => {
    const run = runRecordSchema.parse(baseRun());
    expect('cards' in run).toBe(false);
    const summary = toRunSummary(run);
    expect('openCards' in summary).toBe(false);
    expect('hasPendingCardDelivery' in summary).toBe(false);
    expect(runSummarySchema.parse(summary)).toEqual(summary);
  });

  it('projects openCards (with PR identity on PR-linked manual cards) and hasPendingCardDelivery onto RunSummary', () => {
    const openManual = supervisorCardSchema.parse(makeCard({
      payload: { url: 'https://github.com/hearsay-tools/squawk/pull/5037' },
    }));
    const pendingSubmitted = supervisorCardSchema.parse(makeCard({
      id: CARD_ID_2,
      phase: SUBMITTED_PHASE,
      resolvedAt: NOW,
      resolvedBy: 'operator',
      deliveryPending: 'continue',
    }));
    const run = baseRun({ cards: [openManual, pendingSubmitted] });
    const summary = toRunSummary(run);

    expect(summary.openCards).toEqual([{
      id: CARD_ID_1,
      kind: 'manual',
      authority: 'supervisor',
      blocking: false,
      notify: 'while-open',
      phase: OPEN_PHASE,
      title: 'Review deploy checklist',
      pr: { host: 'github.com', owner: 'hearsay-tools', repo: 'squawk', number: 5037 },
    }]);
    expect(summary.hasPendingCardDelivery).toBe(true);
    expect(projectOpenCards([pendingSubmitted])).toBeUndefined();
    expect(hasOpenCard(run)).toBe(true);
    expect(hasOpenCard(summary)).toBe(true);
    expect(hasPendingCardDelivery(run)).toBe(true);
    expect(hasPendingCardDelivery(summary)).toBe(true);
    expect(hasCardArchiveBlocker(run)).toBe(true);
    expect(hasCardArchiveBlocker(summary)).toBe(true);
    expect(openCardCount(run)).toBe(1);
    expect(openCardCount(summary)).toBe(1);
    expect(hasBlockingCard(run)).toBe(false);
  });

  it('surfaces open cards in needsYou while keeping deriveAttention and deriveWebhookState on the real execution rung', () => {
    const runningWithCard = baseRun({ status: RUN_STATUS.running, cards: [makeCard()] });
    const doneWithCard = baseRun({ status: RUN_STATUS.done, cards: [makeCard()] });
    const archivedWithCard = baseRun({ status: RUN_STATUS.done, archived: true, cards: [makeCard()] });

    expect(deriveAttention(runningWithCard).rung).toBe('running');
    expect(deriveWebhookState(runningWithCard)).toBe('running');
    expect(needsYou(runningWithCard)).toBe(true);
    expect(needsYou(toRunSummary(runningWithCard))).toBe(true);

    expect(deriveAttention(doneWithCard).rung).toBe('done');
    expect(deriveWebhookState(doneWithCard)).toBe('done');
    expect(needsYou(doneWithCard)).toBe(true);
    expect(needsYou(toRunSummary(doneWithCard))).toBe(true);

    expect(needsYou(archivedWithCard)).toBe(false);
    expect(needsYou(toRunSummary(archivedWithCard))).toBe(false);
  });

  it('blocks sweepable and retention predicates when a run has open cards or pending card delivery', () => {
    const clean = baseRun({ status: RUN_STATUS.done });
    const withOpen = baseRun({ status: RUN_STATUS.done, cards: [makeCard()] });
    const withPending = baseRun({
      status: RUN_STATUS.done,
      cards: [makeCard({ phase: SUBMITTED_PHASE, deliveryPending: 'notify' })],
    });

    expect(isSweepable(clean)).toBe(true);
    expect(isSweepable(withOpen)).toBe(false);
    expect(isSweepable(toRunSummary(withOpen))).toBe(false);
    expect(isSweepable(withPending)).toBe(false);
    expect(isSweepable(toRunSummary(withPending))).toBe(false);

    expect(isRetentionCandidate(clean)).toBe(true);
    expect(isRetentionCandidate(withOpen)).toBe(false);
    expect(isRetentionCandidate(toRunSummary(withOpen))).toBe(false);
    expect(isRetentionCandidate(withPending)).toBe(false);
    expect(isRetentionCandidate(toRunSummary(withPending))).toBe(false);

    expect(SWEEPABLE_RUN_RULE.sql).toContain("IFNULL(json_array_length(json_extract(summary, '$.openCards')), 0) = 0");
    expect(SWEEPABLE_RUN_RULE.sql).toContain("json_extract(summary, '$.hasPendingCardDelivery') IS NOT 1");
    expect(RETENTION_RUN_RULE.sql).toContain("IFNULL(json_array_length(json_extract(summary, '$.openCards')), 0) = 0");
    expect(RETENTION_RUN_RULE.sql).toContain("json_extract(summary, '$.hasPendingCardDelivery') IS NOT 1");
  });

  it('accepts optional openCards on activityRunSchema', () => {
    const summary = toSupervisorCardSummary(makeCard())!;
    const parsed = activityRunSchema.parse({
      runId: 'run-1',
      title: 'Done with card',
      status: RUN_STATUS.done,
      rung: 'done',
      rate: Array.from({ length: 30 }, () => 0),
      openCards: [summary],
      workers: [],
    });
    expect(parsed.openCards).toEqual([summary]);
  });
});
