import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SquawkActionSetRequest, SupervisorCard } from '@open-mercato/cezar-contract/cards';
import { reviewThreadSeen, type ReviewThreadRead } from '@open-mercato/cezar-contract/review-threads';
import { RUN_STATUS } from '@open-mercato/cezar-contract/test-factories.testkit';
import { bootRuntime } from '../boot.ts';
import { registeredCardKinds, type CardForgeServices } from '../core/card-kind-registry.ts';
import type { ForgePrMergeState, ForgeProjectClient } from '../core/forge-registry.ts';
import { OPERATOR_ACTOR } from '../core/task-actor-policy.ts';
import { setRunStatus } from '../runs/run-store.testkit.ts';
import { RunStore, type RunRecord } from '../runs/store.ts';
import { CardController } from '../workflows/run/card-controller.ts';
import { formatWorkerCardNotice } from '../workflows/run/card-helpers.ts';
import { RunMemory } from '../workflows/run/run-memory.ts';
import { unsupervisedSettlement } from '../workflows/run/unsupervised-settlement.testkit.ts';

const SHA = 'a'.repeat(40);
const PR_URL = (n: number) => `https://github.com/hearsay-tools/squawk/pull/${n}`;
const OPEN: SupervisorCard['phase'] = 'open';
const SUBMITTING: SupervisorCard['phase'] = 'submitting';
const SUBMITTED: SupervisorCard['phase'] = 'submitted';

interface KindRow {
  /** The payload an agent sets first, and the one it replaces it with. */
  read: Record<string, unknown>;
  changed: Record<string, unknown>;
  /** What a person submits for the changed card. */
  values: Record<string, unknown>;
}

const question = (labels: string[]) => ({
  questions: [{ header: 'Target', question: 'Deploy where?', options: labels.map((label) => ({ label })) }],
});
const merge = (summary: string) => ({
  prUrl: PR_URL(42), expectedHeadSha: SHA, brief: { summary, verified: [{ how: 'Unit tests' }] },
});

const THREAD: ReviewThreadRead = {
  state: 'read', threadId: 'T1', isResolved: false, isOutdated: false, path: 'src/a.ts', line: 1, commentCount: 1,
  comments: [{ id: 'C1', url: `${PR_URL(42)}#discussion_r1`, author: 'ada', createdAt: '2026-12-22T10:00:00.000Z', text: 'x', cut: false }],
};
const threads = (proposedReply: string) => ({
  pr: { owner: 'hearsay-tools', repo: 'squawk', number: 42 }, expectedHeadSha: SHA, threads: [{ threadId: 'T1', recommendation: 'resolve', proposedReply }],
});

/** One row for each registered card kind: a new kind fails the first test until it has one. */
const KINDS: Record<string, KindRow> = {
  manual: { read: { url: 'https://example.com/a' }, changed: { url: 'https://example.com/b' }, values: {} },
  question: { read: question(['East', 'West']), changed: question(['East', 'North']), values: { q_0: 'East' } },
  start_task: { read: { task: 'Fix the export' }, changed: { task: 'Fix the import' }, values: {} },
  merge_pr: { read: merge('Fixes the export.'), changed: merge('Fixes the import.'), values: {} },
  review_threads: { read: threads('Fixed.'), changed: threads('Not a bug.'), values: { 'choice:T1': 'resolve', 'seen:T1': reviewThreadSeen(THREAD) } },
};
const ROWS = Object.entries(KINDS);

describe('a submit names the card that was read', () => {
  let dir: string;
  let store: RunStore;
  let controller: CardController;
  let run: RunRecord;
  const createTask = vi.fn();
  const mergePR = vi.fn<NonNullable<ForgeProjectClient['mergePR']>>();
  const execute = () => [...createTask.mock.calls, ...mergePR.mock.calls];

  beforeAll(async () => { await bootRuntime(); }, 60_000);

  function openController(): void {
    store = RunStore.open(dir, { keepLive: true });
    const mergeState: ForgePrMergeState = {
      number: 42, url: PR_URL(42), title: 'Fix', state: 'open', isDraft: false, headRef: 'feature', headSha: SHA, baseRef: 'main',
      mergeable: 'mergeable', reviewDecision: 'approved', eligibility: 'ready', canMerge: true, canOverride: false, blockers: [],
      checks: [{ name: 'ci', state: 'passing', required: true }], methods: ['squash'], defaultMethod: 'squash',
    };
    const forge = {
      resolveProjectForge: async () => ({
        forge: { id: 'github', label: 'GitHub' },
        remote: { host: 'github.com', owner: 'hearsay-tools', repo: 'squawk' },
        client: { detect: async () => ({ available: true }), webUrl: () => null, prMergeState: async () => ({ available: true, mergeState }), mergePR, prReviewThreads: async () => ({ url: PR_URL(42), state: 'open', headSha: SHA, threads: [THREAD] }) },
      }),
      getBranchHead: async () => SHA,
      lookupMergedPullRequests: async () => [],
    } as unknown as CardForgeServices;
    const active = { liveSession: { session: { open: true }, cancelled: false, finishRequested: false, ciGeneration: 'gen' } };
    controller = new CardController({ store, disposed: () => false } as never, new RunMemory(), {
      active: { get: () => active, has: () => true } as never,
      forge, createTask, questionSettlement: unsupervisedSettlement(store, new Map()), deliverConversationInput: vi.fn(), continueRun: vi.fn(() => ({ ok: true })) as never,
    });
  }

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'hsq-card-changed-'));
    createTask.mockReset().mockResolvedValue({ taskId: 'new-task', title: 'New task', workflow: 'quick-task', created: true });
    mergePR.mockReset().mockResolvedValue({ merged: true, number: 42, url: PR_URL(42), method: 'squash', mergeCommitSha: 'b'.repeat(40) });
    openController();
    run = store.createRun({ title: 'root', workflow: 'quick-task', task: 't', steps: [] });
    setRunStatus(store, run.id, RUN_STATUS.running);
  });

  afterEach(() => {
    vi.useRealTimers();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  async function set(request: Partial<SquawkActionSetRequest> & { kind: string }): Promise<SupervisorCard> {
    const answer = await controller.handleAction(run.id, { action: 'set', key: 'card', title: 'Decide', blocking: false, ...request }, 'gen');
    if (!answer.ok) throw new Error(answer.message);
    return saved();
  }
  const saved = () => store.getRun(run.id)!.cards![0]!;
  const submit = (updatedAt: string, values: Record<string, unknown> = {}) =>
    controller.submitCard(run.id, saved().id, { updatedAt, values }, OPERATOR_ACTOR);

  it('has a row for every registered card kind', () => {
    expect(ROWS.map(([kind]) => kind).sort()).toEqual(registeredCardKinds().map(({ kind }) => kind).sort());
  });

  it.each(ROWS)('%s: refuses a submit after the agent changed the card, writes nothing, and takes the new version', async (kind, row) => {
    const read = await set({ kind, payload: row.read });
    const changed = await set({ kind, payload: row.changed });
    expect(changed.id).toBe(read.id);
    const before = structuredClone(store.getRun(run.id));

    await expect(submit(read.updatedAt, row.values)).rejects.toMatchObject({ status: 409, code: 'card_changed' });
    expect(store.getRun(run.id)).toEqual(before);
    expect(execute()).toEqual([]);

    expect(await submit(changed.updatedAt, row.values)).toMatchObject({ submitted: true, card: { phase: SUBMITTED } });
  });

  it.each(ROWS)('%s: submits an unchanged card after a submit that ended open and a restart', async (kind, row) => {
    const read = await set({ kind, payload: row.read });
    // A crash in the middle of a submit leaves the card submitting; the next start opens it again.
    store.updateRun(run.id, { cards: [{ ...read, phase: SUBMITTING, submitToken: randomUUID(), submitStartedAt: '2026-12-22T10:00:00.000Z', submittedValues: {} }] });
    store.close();
    openController();
    await controller.reconcileAll();

    expect(saved()).toMatchObject({ phase: OPEN, updatedAt: read.updatedAt });
    expect(await submit(read.updatedAt, row.values)).toMatchObject({ submitted: true });
  });

  it('keeps the version when the execution fails, so the person can submit again', async () => {
    const read = await set({ kind: 'merge_pr', payload: KINDS.merge_pr!.read });
    mergePR.mockResolvedValueOnce({ merged: false, status: 409, error: 'Base branch was modified.' });
    await expect(submit(read.updatedAt)).rejects.toMatchObject({ status: 409 });
    expect(saved()).toMatchObject({ phase: OPEN, updatedAt: read.updatedAt, touchedAt: expect.any(String) });
    expect(await submit(read.updatedAt)).toMatchObject({ submitted: true });
  });

  const base = { kind: 'manual', title: 'Decide', context: 'Read this.', payload: { url: 'https://example.com/a' }, blocking: false, notify: 'while-open' } satisfies Partial<SquawkActionSetRequest>;
  it.each<[string, Partial<SquawkActionSetRequest>]>([
    ['title', { title: 'Decide now' }],
    ['context', { context: 'Read that.' }],
    ['a removed context', { context: undefined }],
    ['payload', { payload: { url: 'https://example.com/b' } }],
    ['pull request', { payload: { url: PR_URL(7) } }],
    ['notify', { notify: 'always' }],
  ])('counts the %s as content', async (_name, change) => {
    const read = await set(base);
    const changed = await set({ ...base, ...change });
    expect(Date.parse(changed.updatedAt)).toBeGreaterThan(Date.parse(read.updatedAt));
    await expect(submit(read.updatedAt)).rejects.toMatchObject({ code: 'card_changed' });
  });

  it('moves the version forward when two sets land in one millisecond', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: Date.parse('2026-12-22T10:00:00.000Z') });
    const read = await set(base);
    const changed = await set({ ...base, title: 'Decide now' });
    expect(changed.updatedAt > read.updatedAt).toBe(true);
  });

  it('accepts an identical set and keeps the version, also when the saved text is redacted', async () => {
    const request = { ...base, context: `Use the token ghp_${'a1B2'.repeat(9)} once.` };
    const read = await set(request);
    expect(read.context).not.toBe(request.context);
    const again = await controller.handleAction(run.id, { action: 'set', key: 'card', ...request }, 'gen');
    expect(again).toMatchObject({ ok: true });
    expect(saved()).toEqual({ ...read, touchedAt: expect.any(String) });
    expect(await submit(read.updatedAt)).toMatchObject({ submitted: true });
  });

  it('tells a parent task which version to name', async () => {
    const card = await set(base);
    const notice = formatWorkerCardNotice(run.id, card);
    expect(notice).toContain(`/runs/${run.id}/cards/${card.id}/submit and the body {"updatedAt":"${card.updatedAt}"`);
    expect(notice).toContain('card_changed');
  });
});
