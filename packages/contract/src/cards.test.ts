// real-clock: fixed ISO fixture timestamps only; no clock-dependent assertions.
import { describe, expect, it } from 'vitest';
import { deriveAttention, needsYou } from './attention.ts';
import {
  CARD_CLOSED_RETENTION_LIMIT,
  CARD_OPEN_LIMIT,
  CARD_PREVIEW_MAX,
  CARD_TAB_LABEL_MAX,
  CARD_VIEW_ID_MAX,
  cardFieldSchema,
  cardUiDescriptorSchema,
  cardViewSchema,
  cardBriefDecisionCount,
  hasCardArchiveBlocker,
  hasOpenCard,
  hasPendingCardDelivery,
  pruneClosedCards,
  PULL_REQUEST_BRIEF_LIMITS,
  pullRequestBriefSchema,
  pullRequestCardViewPropsSchema,
  submitCardRequestSchema,
  supervisorCardSummarySchema,
  toSupervisorCardSummary,
  validateCardPolicy,
  type SupervisorCard,
} from './cards.ts';
import { isRetentionCandidate, isSweepable } from './run-predicates.ts';
import { runIndexEntrySchema, runSummarySchema, toRunSummary } from './runs.ts';
import { makeRunRecord, RUN_STATUS } from './test-factories.testkit.ts';

const UUID = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

const CARD_OPEN: SupervisorCard['phase'] = 'open';
const makeCard = (n: number, extra: Partial<SupervisorCard> = {}): SupervisorCard => ({
  id: UUID(n),
  kind: 'manual',
  authority: 'supervisor',
  blocking: false,
  notify: 'while-open',
  phase: CARD_OPEN,
  title: `Card ${n}`,
  payload: {},
  createdAt: '2026-12-06T10:00:00.000Z',
  updatedAt: '2026-12-06T10:00:00.000Z',
  createdByRunId: UUID(99),
  ...extra,
});

describe('Supervisor Cards contract', () => {
  it.each([
    { blocking: true, notify: 'never' as const, ok: false },
    { blocking: true, notify: 'always' as const, ok: false },
    { blocking: true, notify: 'while-open' as const, ok: true },
    { blocking: false, notify: 'never' as const, ok: true },
    { blocking: false, notify: 'while-open' as const, ok: true },
    { blocking: false, notify: 'always' as const, ok: true },
  ])('validates policy matrix blocking=$blocking notify=$notify', ({ blocking, notify, ok }) => {
    const res = validateCardPolicy({ blocking, notify });
    expect(res.ok).toBe(ok);
    if (!res.ok) expect(res.code).toBe('invalid_card_policy');
  });

  it('enforces per-kind policy bounds and declarative field union', () => {
    expect(validateCardPolicy({ blocking: false, notify: 'never' }, { allowedNotify: ['while-open', 'always'] }).ok).toBe(false);
    expect(validateCardPolicy({ blocking: true, notify: 'while-open' }, { allowBlocking: false }).ok).toBe(false);
    for (const field of [
      { id: 't', type: 'text', label: 'Note', multiline: true },
      { id: 'e', type: 'engine', label: 'Agent', runner: 'claude', model: 'opus', effort: 'high' },
      { id: 'e2', type: 'engine', label: 'Agent' },
      { id: 's', type: 'single_select', label: 'Pick', header: 'Short', options: [{ value: 'a', label: 'A' }] },
      { id: 'm', type: 'multi_select', label: 'Many', options: [{ value: 'a', label: 'A' }], allowFreeText: true },
      { id: 'g', type: 'toggle', label: 'Flag', defaultValue: true },
      { id: 'd', type: 'display', label: 'PR', value: '#5037', href: 'https://github.com/hearsay-tools/squawk/pull/5037' },
    ]) {
      expect(cardFieldSchema.safeParse(field).success).toBe(true);
    }
    expect(cardFieldSchema.safeParse({ id: 'bad', type: 'single_select', label: 'Pick', header: 'TooLongHeader13', options: [{ value: 'a', label: 'A' }] }).success).toBe(false);
    expect(cardFieldSchema.safeParse({ id: 'e', type: 'engine', label: 'Agent', extra: 1 }).success).toBe(false);
    expect(cardFieldSchema.safeParse({ id: 'e', type: 'engine', label: 'Agent', effort: 'x'.repeat(33) }).success).toBe(false);
    expect(cardFieldSchema.safeParse({ id: 'e', type: 'engine', label: 'Agent', runner: '' }).success).toBe(false);
    expect(CARD_OPEN_LIMIT).toBe(5);
    expect(CARD_CLOSED_RETENTION_LIMIT).toBe(16);
  });

  it('accepts advanced on every field type and refuses other unknown keys', () => {
    for (const field of [
      { id: 't', type: 'text', label: 'Note' },
      { id: 's', type: 'single_select', label: 'Pick', options: [{ value: 'a', label: 'A' }] },
      { id: 'm', type: 'multi_select', label: 'Many', options: [{ value: 'a', label: 'A' }] },
      { id: 'g', type: 'toggle', label: 'Flag' },
      { id: 'e', type: 'engine', label: 'Agent' },
      { id: 'd', type: 'display', label: 'PR', value: '#5037' },
    ]) {
      expect(cardFieldSchema.safeParse({ ...field, advanced: true }).success).toBe(true);
      expect(cardFieldSchema.safeParse({ ...field, advanced: false }).success).toBe(true);
      expect(cardFieldSchema.safeParse({ ...field, advanced: 'yes' }).success).toBe(false);
      expect(cardFieldSchema.safeParse({ ...field, folded: true }).success).toBe(false);
    }
  });

  it('validates advancedLabel on cardUiDescriptorSchema', () => {
    expect(cardUiDescriptorSchema.safeParse({ fields: [], advancedLabel: 'Merge target' }).success).toBe(true);
    expect(cardUiDescriptorSchema.safeParse({ fields: [], advancedLabel: 'x'.repeat(60) }).success).toBe(true);
    expect(cardUiDescriptorSchema.safeParse({ fields: [], advancedLabel: '' }).success).toBe(false);
    expect(cardUiDescriptorSchema.safeParse({ fields: [], advancedLabel: 'x'.repeat(61) }).success).toBe(false);
    expect(cardUiDescriptorSchema.safeParse({ fields: [], advancedlabel: 'Merge target' }).success).toBe(false);
  });

  it('validates cardViewSchema and view / tabLabel keys on cardUiDescriptorSchema', () => {
    expect(cardViewSchema.safeParse({ id: 'question' }).success).toBe(true);
    expect(cardViewSchema.safeParse({ id: 'task-launch', props: { mode: 'compact' } }).success).toBe(true);
    expect(cardViewSchema.safeParse({ id: 'a'.repeat(CARD_VIEW_ID_MAX) }).success).toBe(true);
    expect(cardViewSchema.safeParse({ id: '' }).success).toBe(false);
    expect(cardViewSchema.safeParse({ id: '-bad' }).success).toBe(false);
    expect(cardViewSchema.safeParse({ id: 'BadCase' }).success).toBe(false);
    expect(cardViewSchema.safeParse({ id: 'a'.repeat(CARD_VIEW_ID_MAX + 1) }).success).toBe(false);
    expect(cardViewSchema.safeParse({ id: 'question', extra: true }).success).toBe(false);

    expect(cardUiDescriptorSchema.safeParse({
      fields: [],
      view: { id: 'question' },
      tabLabel: 'Question',
      submitLabel: 'Answer',
      dismissLabel: 'Dismiss',
    }).success).toBe(true);
    expect(cardUiDescriptorSchema.safeParse({ fields: [], tabLabel: '' }).success).toBe(false);
    expect(cardUiDescriptorSchema.safeParse({ fields: [], tabLabel: 'x'.repeat(CARD_TAB_LABEL_MAX + 1) }).success).toBe(false);
    expect(cardUiDescriptorSchema.safeParse({ fields: [], unknownKey: 1 }).success).toBe(false);
  });

  it('projects zero extra keys without cards and preserves pre-cards summaries', () => {
    const plain = makeRunRecord({ status: RUN_STATUS.done });
    const summary = toRunSummary(plain);
    expect('cards' in plain).toBe(false);
    expect('openCards' in summary).toBe(false);
    expect('hasPendingCardDelivery' in summary).toBe(false);
    expect(runSummarySchema.safeParse(summary).success).toBe(true);

    const open = makeCard(1, { payload: { url: 'https://github.com/hearsay-tools/squawk/pull/5037' } });
    const pending = makeCard(2, { phase: 'submitted', deliveryPending: 'continue' });
    const withCards = makeRunRecord({ status: RUN_STATUS.done, cards: [open, pending] });
    const projected = toRunSummary(withCards);
    expect(projected.openCards).toEqual([toSupervisorCardSummary(open)]);
    expect(projected.openCards?.[0]?.pr).toEqual({ owner: 'hearsay-tools', repo: 'squawk', number: 5037 });
    expect(projected.hasPendingCardDelivery).toBe(true);
    expect(runIndexEntrySchema.parse({ projectId: 'p1', ...projected }).openCards).toHaveLength(1);
  });

  it('names the content version of a card in list summaries, and needs it on a submit', () => {
    const card = makeCard(1, { updatedAt: '2026-12-06T11:00:00.000Z' });
    const entry = runIndexEntrySchema.parse({ projectId: 'p1', ...toRunSummary(makeRunRecord({ cards: [card] })) });
    expect(entry.openCards?.[0]?.updatedAt).toBe(card.updatedAt);
    expect(submitCardRequestSchema.parse({ updatedAt: card.updatedAt })).toEqual({ updatedAt: card.updatedAt });
    for (const body of [{}, { values: {} }, { updatedAt: '' }, { updatedAt: 1 }]) {
      expect(submitCardRequestSchema.safeParse(body).error?.issues[0]?.message).toContain('reload the page');
    }
  });

  it('keeps the original card creation time in run summaries and index entries', () => {
    const card = makeCard(1, { updatedAt: '2026-12-06T11:00:00.000Z' });
    const summary = toRunSummary(makeRunRecord({ cards: [card] }));
    const entry = runIndexEntrySchema.parse({ projectId: 'p1', ...summary });
    expect(entry.openCards?.[0]?.createdAt).toBe(card.createdAt);
  });

  describe('pull request brief', () => {
    const brief = { summary: 'Adds a filter.', verified: [{ how: 'Unit tests' }] };
    const ok = (patch: Record<string, unknown>) => pullRequestBriefSchema.safeParse({ ...brief, ...patch }).success;
    const lines = (count: number) => Array.from({ length: count }, (_, index) => `line ${index}`);

    it('needs a summary and one check, and keeps every limit', () => {
      const { summary, line, how, decide, verified, findings, followUps } = PULL_REQUEST_BRIEF_LIMITS;
      expect(ok({})).toBe(true);
      expect(ok({ summary: '  ' })).toBe(false);
      expect(ok({ summary: 'x'.repeat(summary) })).toBe(true);
      expect(ok({ summary: 'x'.repeat(summary + 1) })).toBe(false);
      expect(ok({ verified: [] })).toBe(false);
      expect(ok({ verified: Array.from({ length: verified + 1 }, () => ({ how: 'x' })) })).toBe(false);
      expect(ok({ verified: [{ how: 'x'.repeat(how + 1) }] })).toBe(false);
      for (const [field, max] of [['decide', decide], ['findings', findings], ['followUps', followUps]] as const) {
        expect(ok({ [field]: lines(max) })).toBe(true);
        expect(ok({ [field]: lines(max + 1) })).toBe(false);
        expect(ok({ [field]: ['x'.repeat(line + 1)] })).toBe(false);
      }
      expect(ok({ breaking: 'x'.repeat(line + 1) })).toBe(false);
      expect(ok({ risk: { level: 'low', why: 'Small.' } })).toBe(true);
      expect(ok({ risk: { level: 'none', why: 'Small.' } })).toBe(false);
      expect(ok({ other: 1 })).toBe(false);
    });

    it('takes only web links', () => {
      const href = (value: string) => ok({ verified: [{ how: 'x', href: value }] });
      expect(href('https://ci.example.com/1')).toBe(true);
      for (const value of ['javascript:alert(1)', 'data:text/html,x', '/runs/1', 'not a url']) expect(href(value)).toBe(false);
    });

    it('draws one line per text', () => {
      expect(pullRequestBriefSchema.parse({ ...brief, summary: ' two\n\n lines ' }).summary).toBe('two lines');
    });

    it('is optional in the view props, which take a full head only', () => {
      const pr = { owner: 'o', repo: 'r', number: 1 };
      expect(pullRequestCardViewPropsSchema.safeParse({ pr }).success).toBe(true);
      expect(pullRequestCardViewPropsSchema.safeParse({ pr, brief, expectedHeadSha: 'a'.repeat(40) }).success).toBe(true);
      expect(pullRequestCardViewPropsSchema.safeParse({ pr, expectedHeadSha: 'abc' }).success).toBe(false);
    });

    it.each([
      [{ brief }, 0, 'Nothing to decide'],
      [{ brief: { ...brief, decide: [] } }, 0, 'Nothing to decide'],
      [{ brief: { ...brief, decide: lines(1) } }, 1, '1 decision for you'],
      [{ brief: { ...brief, decide: lines(3) } }, 3, '3 decisions for you'],
      [{}, undefined, 'Ready to merge.'],
      [{ brief: { summary: 'no checks' } }, undefined, 'Ready to merge.'],
    ])('counts the decisions of %j', (payload, count, preview) => {
      const card = makeCard(1, { kind: 'merge_pr', payload, context: 'Ready to merge.' });
      expect(cardBriefDecisionCount(card)).toBe(count);
      expect(toSupervisorCardSummary(card).preview).toBe(preview);
    });
  });

  it('reads saved index entries whose card summaries predate createdAt, updatedAt and preview', () => {
    const summary = toRunSummary(makeRunRecord());
    const { id, kind, authority, blocking, notify, title } = makeCard(1);
    const openCards = [{ id, kind, authority, blocking, notify, phase: CARD_OPEN, title }];
    expect(runIndexEntrySchema.parse({ projectId: 'p1', ...summary, openCards }).openCards).toEqual(openCards);
  });

  it('derives clean single-line previews for question, context, and start_task cards', () => {
    const singleQuestion = makeCard(1, {
      kind: 'question',
      title: 'Approval',
      context: 'Longer context that should not shadow the question',
      payload: { questions: [{ header: 'Approval', question: 'Deploy to\n  production now?' }] },
    });
    expect(toSupervisorCardSummary(singleQuestion).preview).toBe('Deploy to production now?');

    const multiQuestion = makeCard(2, {
      kind: 'question',
      title: 'Slate',
      payload: {
        questions: [
          { header: 'Region', question: 'Where should the rollout start?' },
          { header: 'Window', question: 'Which maintenance window?' },
          { header: 'Alerts', question: 'Notify on-call?' },
        ],
      },
    });
    expect(toSupervisorCardSummary(multiQuestion).preview).toBe('Where should the rollout start? (+2 more)');

    const longQuestion = makeCard(3, {
      kind: 'question',
      title: 'Long',
      payload: {
        questions: [
          { header: 'Long', question: `${'word '.repeat(60)}end` },
          { header: 'Second', question: 'Another?' },
        ],
      },
    });
    const longSummary = toSupervisorCardSummary(longQuestion);
    expect(longSummary.preview?.endsWith('… (+1 more)')).toBe(true);
    expect(longSummary.preview!.length).toBeLessThanOrEqual(CARD_PREVIEW_MAX);
    expect(supervisorCardSummarySchema.safeParse(longSummary).success).toBe(true);

    const markdownContext = makeCard(4, {
      kind: 'merge_pr',
      title: 'Merge PR #42',
      context: '## Summary\n\n> **All checks passed** on [PR #42](https://github.com/hearsay-tools/squawk/pull/42).\n\n- Preserves `snake_case_id` values\n```ts\nconst ok = true\n```',
    });
    expect(toSupervisorCardSummary(markdownContext).preview).toBe(
      'Summary All checks passed on PR #42. Preserves snake_case_id values const ok = true',
    );

    const startTask = makeCard(5, {
      kind: 'start_task',
      title: 'Follow-up cleanup',
      payload: { task: '### Cleanup\nRemove **legacy** flags from `merge_pr` flow.' },
    });
    expect(toSupervisorCardSummary(startTask).preview).toBe('Cleanup Remove legacy flags from merge_pr flow.');

    const duplicateTitle = makeCard(6, {
      kind: 'manual',
      title: 'Verify rollout',
      context: '  verify rollout  ',
    });
    expect('preview' in toSupervisorCardSummary(duplicateTitle)).toBe(false);

    const emptyContext = makeCard(7, {
      kind: 'manual',
      title: 'Manual check',
      context: '   \n---\n   ',
    });
    expect('preview' in toSupervisorCardSummary(emptyContext)).toBe(false);
  });

  it('needsYou includes open cards while deriveAttention keeps real execution rung', () => {
    const running = makeRunRecord({ status: RUN_STATUS.running, cards: [makeCard(1)] });
    const done = makeRunRecord({ status: RUN_STATUS.done, cards: [makeCard(2)] });
    expect(deriveAttention(running).rung).toBe('running');
    expect(deriveAttention(done).rung).toBe('done');
    expect(needsYou(running)).toBe(true);
    expect(needsYou(done)).toBe(true);
    expect(needsYou(toRunSummary(done))).toBe(true);
    expect(needsYou({ ...done, archived: true })).toBe(false);
    expect(hasOpenCard(toRunSummary(done))).toBe(true);
    expect(hasPendingCardDelivery({ cards: [makeCard(3, { phase: 'submitted', deliveryPending: 'notify' })] })).toBe(true);
  });

  it('prunes closed cards past 16 by resolution time while exempting open, pending-delivery, and referenced cards', () => {
    const cards: SupervisorCard[] = [
      makeCard(1, { phase: 'submitted', deliveryPending: 'notify' }),
      makeCard(2, { phase: 'submitted' }),
      // Older card created earlier but resolved latest must be retained over earlier-resolved cards
      makeCard(3, { phase: 'submitted', resolvedAt: '2026-12-06T12:00:00.000Z' }),
      ...Array.from({ length: 18 }, (_, i) => makeCard(i + 10, { phase: 'dismissed', resolvedAt: `2026-12-06T10:${String(i).padStart(2, '0')}:00.000Z` })),
      makeCard(99, { phase: CARD_OPEN }),
    ];
    const kept = pruneClosedCards(cards, new Set([UUID(2)]));
    expect(kept.map((c) => c.id)).toContain(UUID(1));
    expect(kept.map((c) => c.id)).toContain(UUID(2));
    expect(kept.map((c) => c.id)).toContain(UUID(3));
    expect(kept.map((c) => c.id)).toContain(UUID(99));
    expect(kept.filter((c) => c.phase === 'dismissed')).toHaveLength(CARD_CLOSED_RETENTION_LIMIT - 1);
    expect(kept.find((c) => c.id === UUID(10))).toBeUndefined();
  });

  it('blocks sweep and retention predicates whenever open cards or pending delivery exist', () => {
    const openDone = makeRunRecord({ status: RUN_STATUS.done, cards: [makeCard(1)] });
    const pendingDone = makeRunRecord({ status: RUN_STATUS.done, cards: [makeCard(2, { phase: 'submitted', deliveryPending: 'continue' })] });
    const closedDone = makeRunRecord({ status: RUN_STATUS.done, cards: [makeCard(3, { phase: 'dismissed' })] });
    for (const run of [openDone, toRunSummary(openDone), pendingDone, toRunSummary(pendingDone)]) {
      expect(hasCardArchiveBlocker(run)).toBe(true);
      expect(isSweepable(run)).toBe(false);
      expect(isRetentionCandidate(run)).toBe(false);
    }
    expect(isSweepable(closedDone)).toBe(true);
    expect(isRetentionCandidate(closedDone)).toBe(true);
  });
});
