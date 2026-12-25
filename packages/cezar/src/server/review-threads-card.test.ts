// real-clock: fixed ISO fixture timestamps and direct coordinator ticks only.
import '../features/pull-requests/merge-pr-card.testkit.ts';
import '../features/pull-requests/review-threads-card.testkit.ts';
import '../core-registries.testkit.ts';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cardUiDescriptorSchema, supervisorCardSchema, type SupervisorCard } from '@open-mercato/cezar-contract/cards';
import {
  REVIEW_THREAD_LIMITS,
  reviewThreadSeen,
  reviewThreadsOutcomeDataSchema,
  type PullRequestReviewThreads,
  type ReviewThreadRead,
} from '@open-mercato/cezar-contract/review-threads';
import { RUN_STATUS } from '@open-mercato/cezar-contract/test-factories.testkit';
import type { CardForgeServices } from '../core/card-kind-registry.ts';
import type { ForgeProjectClient } from '../core/forge-registry.ts';
import { CredentialRegistry } from '../core/session-credentials.ts';
import { OPERATOR_ACTOR, taskActorFromCaller } from '../core/task-actor-policy.ts';
import { reviewThreadsCardKind } from '../features/pull-requests/review-threads-card.ts';
import { setRunStatus } from '../runs/run-store.testkit.ts';
import { RunStore, type RunRecord } from '../runs/store.ts';
import { CardController } from '../workflows/run/card-controller.ts';
import { RunMemory } from '../workflows/run/run-memory.ts';
import { submitAsShown } from '../workflows/run/submit-card.testkit.ts';
import { CardAutoClearCoordinator } from './card-auto-clear.ts';
import { unsupervisedSettlement } from '../workflows/run/unsupervised-settlement.testkit.ts';

/** The `review_threads` card (`.ai/specs/2026-12-22-decision-cards.md` §3, Both ends, Crash consistency, Resume cases). */

const SHA = 'a'.repeat(40);
const PR = { owner: 'hearsay-tools', repo: 'squawk', number: 42 };
const PR_URL = 'https://github.com/hearsay-tools/squawk/pull/42';
const PHASE = { open: 'open', submitting: 'submitting', submitted: 'submitted', cleared: 'cleared' } as const satisfies Record<string, SupervisorCard['phase']>;
type ReadThread = Extract<ReviewThreadRead, { state: 'read' }>;

const comment = (id: string) => ({ id, url: `${PR_URL}#discussion_${id}`, author: 'ada', createdAt: '2026-12-22T10:00:00.000Z', text: `text of ${id}`, cut: false });
const thread = (threadId: string, patch: Partial<ReadThread> = {}): ReadThread => ({
  state: 'read', threadId, isResolved: false, isOutdated: false, path: 'src/a.ts', line: 3, commentCount: 1, comments: [comment(`${threadId}-1`)], ...patch,
});
const replied = (threadId: string) => thread(threadId, { commentCount: 2, comments: [comment(`${threadId}-1`), comment(`${threadId}-2`)] });
const gone = (threadId: string): ReviewThreadRead => ({ state: 'deleted', threadId });
const unread = (threadId: string): ReviewThreadRead => ({ state: 'unread', threadId, reason: 'HTTP 502' });
const proposal = (threadId: string, extra: object = {}) => ({ threadId, recommendation: 'resolve', proposedReply: `Reply to ${threadId}.`, ...extra });

describe('the review_threads card', () => {
  let dir: string;
  let store: RunStore;
  let run: RunRecord;
  let controller: CardController;
  let live: Map<string, never>;
  /** What the forge answers now. */
  let threads: Record<string, ReviewThreadRead>;
  let pull: Partial<PullRequestReviewThreads>;
  let merged: boolean;
  const prReviewThreads = vi.fn<NonNullable<ForgeProjectClient['prReviewThreads']>>();
  const continueRun = vi.fn();
  let client: Partial<ForgeProjectClient> | null;

  const forge: CardForgeServices = {
    resolveProjectForge: async () => client && ({ forge: { id: 'github', label: 'GitHub' }, remote: { host: 'github.com', owner: 'hearsay-tools', repo: 'squawk' }, client } as never),
    getBranchHead: async () => SHA,
    lookupMergedPullRequests: async (identities) => (merged ? identities.map((identity) => ({ ...identity, mergedAt: '2026-12-22T12:00:00.000Z' })) : []),
  };

  function openController(): void {
    store = RunStore.open(dir, { keepLive: true });
    controller = new CardController({ store, disposed: () => false } as never, new RunMemory(), {
      active: live as never, forge, questionSettlement: unsupervisedSettlement(store, new Map()), deliverConversationInput: vi.fn(), continueRun: continueRun as never,
    });
  }
  function restart(): void {
    store.close();
    openController();
  }
  function status(value: RunRecord['status']): void {
    if (value !== RUN_STATUS.running) live.delete(run.id);
    setRunStatus(store, run.id, value);
  }

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'hsq-review-threads-'));
    live = new Map<string, never>();
    threads = { A: thread('A'), B: thread('B'), C: thread('C') };
    pull = {};
    merged = false;
    prReviewThreads.mockReset().mockImplementation(async (_number, ids) => ({
      url: PR_URL, state: 'open', headSha: SHA, threads: ids.map((id) => threads[id] ?? { state: 'foreign', threadId: id }), ...pull,
    }));
    client = { prReviewThreads };
    continueRun.mockReset().mockReturnValue({ ok: true });
    openController();
    run = store.createRun({ title: 'root', workflow: 'quick-task', task: 't', steps: [] });
    live.set(run.id, { liveSession: { session: { open: true }, cancelled: false, finishRequested: false, ciGeneration: 'gen' } } as never);
    status(RUN_STATUS.running);
  });
  afterEach(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const payload = (ids: string[] = ['A', 'B', 'C'], patch: object = {}) => ({ pr: PR, expectedHeadSha: SHA, threads: ids.map((id) => proposal(id)), ...patch });
  const set = (value: Record<string, unknown> = payload(), request: object = {}) =>
    controller.handleAction(run.id, { action: 'set', kind: 'review_threads', title: 'Two findings', payload: value, ...request }, 'gen');
  async function attach(value?: Record<string, unknown>, request?: object): Promise<SupervisorCard> {
    const answer = await set(value, request);
    if (!answer.ok) throw new Error(answer.message);
    return answer.card;
  }
  const cards = () => store.getRun(run.id)?.cards ?? [];
  const card = (id: string) => cards().find((entry) => entry.id === id)!;
  const inputs = () => (store.getRun(run.id)?.agentInputs ?? []).map(({ text }) => text);
  /** The operator saw `seen` (the threads as they are now) and made these choices. */
  function values(choices: Record<string, string>, notes: Record<string, string> = {}, seen: Record<string, ReviewThreadRead> = threads) {
    return Object.fromEntries([
      ...Object.keys(choices).map((id) => [`seen:${id}`, reviewThreadSeen(seen[id]!)]),
      ...Object.entries(choices).filter(([, choice]) => choice).map(([id, choice]) => [`choice:${id}`, choice]),
      ...Object.entries(notes).map(([id, note]) => [`note:${id}`, note]),
    ]);
  }
  const submit = (id: string, submitted: Record<string, unknown>) => submitAsShown(controller, store, run.id, id, submitted, OPERATOR_ACTOR);
  const outcomes = (id: string) => reviewThreadsOutcomeDataSchema.parse(card(id).outcomeData);

  /** Threads A, B and C; B gets a reply after the operator read it. */
  async function submitWithOneChange() {
    const first = await attach();
    const shown = { ...threads };
    threads.B = replied('B');
    const answer = await submit(first.id, values({ A: 'resolve', B: 'resolve', C: 'return' }, { B: 'Yes, but later.', C: 'Use a map.' }, shown));
    return { first, answer, second: cards().find(({ phase }) => phase === PHASE.open) };
  }

  describe('set', () => {
    it('keeps only what the agent sent, with one key for each pull request', async () => {
      const answer = await set(payload(), { key: 'mine' });
      expect(answer).toMatchObject({ ok: true, updated: false, notice: expect.stringMatching(/^Squawk uses the key "review-threads:[0-9a-f]{16}" for this card, not "mine"\.$/) });
      const [saved] = cards();
      expect(saved).toMatchObject({ authority: 'operator', blocking: false, notify: 'always', phase: PHASE.open, pr: PR, payload: payload() });
      expect(JSON.stringify(saved)).not.toContain('text of');
      expect(await set(payload(['A']))).toMatchObject({ ok: true, updated: true, card: { id: saved!.id } });
      expect(cards()).toHaveLength(1);
    });

    it.each<[string, () => void, Record<string, unknown>, string, string]>([
      ['a thread of another pull request', () => {}, payload(['A', 'X']), 'invalid_request', 'X is not a review thread of this pull request.'],
      ['an id that does not exist', () => { threads.B = gone('B'); }, payload(), 'invalid_request', 'B is not a review thread of this pull request.'],
      ['a resolved thread', () => { threads.C = thread('C', { isResolved: true }); }, payload(), 'invalid_request', 'C is already resolved.'],
      ['a thread that could not be read', () => { threads.B = unread('B'); }, payload(), 'unavailable', 'B: HTTP 502'],
      ['a closed pull request', () => { pull.state = 'closed'; }, payload(), 'invalid_request', 'hearsay-tools/squawk#42 is closed.'],
      ['a merged pull request', () => { pull.state = 'merged'; }, payload(), 'invalid_request', 'hearsay-tools/squawk#42 is merged.'],
      ['another repository', () => {}, payload(['A'], { pr: { ...PR, repo: 'other' } }), 'invalid_request', 'is not a pull request of this project'],
      ['`follows` from an agent', () => {}, payload(['A'], { follows: randomUUID() }), 'invalid_request', '`follows` is set by Squawk only.'],
      ['a project without a forge', () => { client = null; }, payload(), 'unsupported_forge', 'no supported forge'],
      ['a forge that cannot read threads', () => { client = {}; }, payload(), 'unsupported_forge', 'cannot read review threads'],
      ['a failed read', () => { prReviewThreads.mockRejectedValue(new Error('HTTP 503')); }, payload(), 'unavailable', 'HTTP 503'],
    ])('refuses %s', async (_, arrange, value, code, message) => {
      arrange();
      expect(await set(value)).toMatchObject({ ok: false, code, message: expect.stringContaining(message) });
      expect(cards()).toEqual([]);
    });

    it('refuses a blocking card and another notify', async () => {
      expect(await set(payload(), { blocking: true })).toMatchObject({ ok: false, code: 'invalid_card_policy' });
      expect(await set(payload(), { notify: 'while-open' })).toMatchObject({ ok: false, code: 'invalid_card_policy' });
    });

    it('draws a valid descriptor at its limits, and another proposal gives another choice field', () => {
      const long = 'x'.repeat(REVIEW_THREAD_LIMITS.proposedReply);
      const ids = Array.from({ length: REVIEW_THREAD_LIMITS.threads }, (_, index) => `${index}`.padEnd(REVIEW_THREAD_LIMITS.threadId, 'T'));
      const ui = (reply: string, extra: object = {}) => reviewThreadsCardKind.describeUi(
        reviewThreadsCardKind.inputSchema.parse({ ...payload(), threads: ids.map((id) => proposal(id, { proposedReply: reply, fixCommit: SHA })), ...extra }), {} as never);
      const descriptor = ui(long);
      expect(cardUiDescriptorSchema.parse(descriptor)).toEqual(descriptor);
      expect(descriptor).toMatchObject({ view: { id: 'review-threads' }, submitLabel: 'Send 10 choices', tabLabel: 'Review threads' });
      expect(descriptor.fields[0]).toMatchObject({ type: 'single_select', defaultValue: 'resolve', required: true });
      expect(ui(`${long.slice(1)}y`).fields[0]).not.toEqual(descriptor.fields[0]);
      expect(ui(long, { follows: randomUUID() }).fields[0]).not.toHaveProperty('defaultValue');
    });
  });

  describe('submit', () => {
    it('gives the agent every choice and note in one input, and says whose text is whose', async () => {
      const { id } = await attach();
      expect(await submit(id, values({ A: 'resolve', B: 'return', C: 'leave' }, { A: ' Good. ', B: 'Use a map.' })))
        .toMatchObject({ submitted: true, resumed: false, card: { phase: PHASE.submitted } });
      expect(outcomes(id).threads).toEqual([
        { threadId: 'A', url: `${PR_URL}#discussion_A-1`, outcome: 'resolve', operatorNote: 'Good.', agentReply: 'Reply to A.' },
        { threadId: 'B', url: `${PR_URL}#discussion_B-1`, outcome: 'return', operatorNote: 'Use a map.' },
        { threadId: 'C', url: `${PR_URL}#discussion_C-1`, outcome: 'leave' },
      ]);
      expect(inputs()).toHaveLength(1);
      expect(inputs()[0]).toContain('3 review threads of hearsay-tools/squawk#42: 1 resolve, 1 return, 1 leave.');
      expect(inputs()[0]).toContain('agentReply (your own proposed reply)');
      expect(inputs()[0]).toContain('"operatorNote":"Use a map."');
      expect(inputs()[0]).not.toContain('text of');
      expect(cards()).toHaveLength(1);
    });

    it.each([
      ['no choice for a thread', () => values({ A: 'resolve', B: '', C: 'leave' }), 'Choose what to do with thread 2.'],
      ['an unknown choice', () => values({ A: 'resolve', B: 'merge', C: 'leave' }), 'Choose what to do with thread 2.'],
      ['no word about what was seen', () => ({ 'choice:A': 'resolve' }), 'does not say what you saw of thread 1'],
    ])('refuses %s and keeps the card', async (_, submitted, message) => {
      const { id, updatedAt } = await attach();
      await expect(submit(id, submitted())).rejects.toMatchObject({ status: 400, code: 'invalid_request', message: expect.stringContaining(message) });
      expect(card(id)).toMatchObject({ phase: PHASE.open, updatedAt });
    });

    it('sends nothing when one thread cannot be read, and names it', async () => {
      const { id, updatedAt } = await attach();
      const submitted = values({ A: 'resolve', B: 'return', C: 'leave' });
      threads.B = unread('B');
      await expect(submit(id, submitted)).rejects.toMatchObject({ status: 409, code: 'threads_unavailable', message: 'GitHub did not answer about thread 2: HTTP 502. Nothing was sent. Try again.' });
      prReviewThreads.mockRejectedValueOnce(new Error('GitHub rate limit'));
      await expect(submit(id, submitted)).rejects.toMatchObject({ code: 'threads_unavailable', message: expect.stringContaining('GitHub rate limit') });
      expect(card(id)).toMatchObject({ phase: PHASE.open, updatedAt });
      expect(inputs()).toEqual([]);
      threads.B = thread('B');
      expect(await submit(id, submitted)).toMatchObject({ submitted: true });
    });

    it('an archive closes the open card, so nothing is sent', async () => {
      const { id } = await attach();
      status(RUN_STATUS.done);
      store.updateRun(run.id, { archived: true });
      await expect(submit(id, values({ A: 'resolve', B: 'return', C: 'leave' }))).rejects.toMatchObject({ status: 409, code: 'incompatible_state' });
      expect(card(id)).toMatchObject({ phase: PHASE.cleared, resolvedBy: 'archive' });
      expect(cards()).toHaveLength(1);
    });

    it('is for the operator only', async () => {
      const { id } = await attach();
      const credentials = new CredentialRegistry();
      const task = taskActorFromCaller(credentials.authenticate(credentials.issue('p1', randomUUID(), 'g'))!);
      credentials.close();
      await expect(submitAsShown(controller, store, run.id, id, values({ A: 'resolve', B: 'return', C: 'leave' }), task)).rejects.toMatchObject({ code: 'denied_scope' });
      expect(card(id).phase).toBe(PHASE.open);
    });

    it('takes a thread that the operator saw as deleted without a choice, and asks nothing again', async () => {
      const { id } = await attach();
      threads.B = gone('B');
      await submit(id, values({ A: 'resolve', B: '', C: 'leave' }));
      expect(outcomes(id)).toEqual({ threads: [expect.objectContaining({ outcome: 'resolve' }), { threadId: 'B', outcome: 'deleted' }, expect.objectContaining({ outcome: 'leave' })] });
      expect(cards()).toHaveLength(1);
      expect(inputs()[0]).toContain('1 resolve, 1 leave, 1 deleted.');
    });

    it('takes a choice on a thread that the operator saw as resolved, but not a second resolve', async () => {
      const { id } = await attach();
      threads.B = thread('B', { isResolved: true });
      await expect(submit(id, values({ A: 'resolve', B: 'resolve', C: 'leave' }))).rejects.toMatchObject({ status: 400, message: expect.stringContaining('Thread 2 is already resolved.') });
      await submit(id, values({ A: 'resolve', B: 'return', C: 'leave' }));
      expect(outcomes(id).threads[1]).toMatchObject({ outcome: 'return' });
      expect(cards()).toHaveLength(1);
    });

    it('fits the longest summary', async () => {
      const ids = Array.from({ length: 10 }, (_, index) => `T${index}`);
      threads = Object.fromEntries(ids.map((id) => [id, thread(id)]));
      const { id } = await attach(payload(ids));
      const shown = { ...threads };
      for (const changed of ids.slice(4)) threads[changed] = replied(changed);
      threads.T9 = gone('T9');
      await submit(id, values(Object.fromEntries(ids.map((entry, index) => [entry, ['resolve', 'return', 'leave'][index % 3]!])), {}, { ...shown, T9: gone('T9') }));
      expect(card(id).outcomeSummary).toMatch(/now\.$/);
      expect(card(id).outcomeSummary!.length).toBeLessThan(1_000);
    });
  });

  describe('a thread that changed since the operator read it', () => {
    it('gets no choice; the others count, and a second card asks about it again', async () => {
      const { first, answer, second } = await submitWithOneChange();
      expect(answer).toMatchObject({ submitted: true, card: { id: first.id, phase: PHASE.submitted } });
      expect(outcomes(first.id)).toEqual({
        threads: [
          expect.objectContaining({ threadId: 'A', outcome: 'resolve' }),
          { threadId: 'B', url: `${PR_URL}#discussion_B-1`, outcome: 'changed', reason: 'new_comment' },
          expect.objectContaining({ threadId: 'C', outcome: 'return', operatorNote: 'Use a map.' }),
        ],
        followUpCardId: second!.id,
      });
      expect(second).toMatchObject({
        kind: 'review_threads', authority: 'operator', blocking: false, notify: 'always', title: 'Look again: Two findings', key: first.key, pr: PR,
        payload: { ...payload(['B']), follows: first.id },
      });
      expect(supervisorCardSchema.parse(second)).toEqual(second);
      expect(inputs()).toHaveLength(1);
      expect(inputs()[0]).toContain(`Do nothing on it. The card ${second!.id} asks the operator again: do not set a card for this pull request now.`);
      expect(inputs()[0]).not.toContain('Yes, but later.');
    });

    it.each<[string, (() => void), string, boolean]>([
      ['resolved', () => { threads.B = thread('B', { isResolved: true }); }, 'resolved', false],
      ['deleted', () => { threads.B = gone('B'); }, 'deleted', false],
      ['edited', () => { threads.B = thread('B', { comments: [{ ...comment('B-1'), editedAt: '2026-12-22T11:00:00Z' }] }); }, 'edited', true],
    ])('%s: reports the reason, and asks again only when there is something to decide', async (_, change, reason, again) => {
      const { id } = await attach();
      const shown = { ...threads };
      change();
      await submit(id, values({ A: 'resolve', B: 'return', C: 'leave' }, {}, shown));
      expect(outcomes(id).threads[1]).toMatchObject({ outcome: 'changed', reason });
      expect(cards()).toHaveLength(again ? 2 : 1);
      expect(inputs()[0]!.includes('asks the operator again')).toBe(again);
    });

    it('asks again only about the threads that still need a decision', async () => {
      const { id } = await attach();
      const shown = { ...threads };
      threads = { A: replied('A'), B: thread('B', { isResolved: true }), C: gone('C') };
      await submit(id, values({ A: 'resolve', B: 'resolve', C: 'return' }, {}, shown));
      expect(outcomes(id).threads).toEqual([['A', 'new_comment'], ['B', 'resolved'], ['C', 'deleted']]
        .map(([threadId, reason]) => expect.objectContaining({ threadId, outcome: 'changed', reason })));
      expect(cards().find(({ phase }) => phase === PHASE.open)).toMatchObject({ payload: payload(['A'], { follows: id }) });
    });

    it('asks again about a thread that the operator saw as deleted and that can be read now', async () => {
      const { id } = await attach();
      const shown = { ...threads, B: gone('B') };
      await submit(id, values({ A: 'resolve', B: '', C: 'leave' }, {}, shown));
      expect(outcomes(id).threads[1]).toMatchObject({ outcome: 'changed', reason: 'reopened' });
      expect(cards().find(({ phase }) => phase === PHASE.open)).toMatchObject({ payload: payload(['B'], { follows: id }) });
    });

    it('opens no second card on a merged pull request', async () => {
      const first = await attach(payload(['A']));
      const shown = { ...threads };
      threads.A = replied('A');
      pull.state = 'merged';
      await submit(first.id, values({ A: 'resolve' }, {}, shown));
      expect(cards()).toHaveLength(1);
      expect(inputs()[0]).toContain('The pull request is merged now.');
    });

    it('the second card can change again', async () => {
      const { second } = await submitWithOneChange();
      const shown = { ...threads };
      threads.B = thread('B', { commentCount: 3, comments: [comment('B-1'), comment('B-3')] });
      await submit(second!.id, values({ B: 'resolve' }, {}, shown));
      const third = cards().find(({ phase }) => phase === PHASE.open)!;
      expect(third).toMatchObject({ title: 'Look again: Two findings', payload: { follows: second!.id } });
      await submit(third.id, values({ B: 'leave' }));
      expect(outcomes(third.id)).toEqual({ threads: [expect.objectContaining({ threadId: 'B', outcome: 'leave' })] });
      expect(cards()).toHaveLength(3);
      expect(inputs()).toHaveLength(3);
    });

    it('a set of the agent on the open second card cannot take a submit of the operator', async () => {
      const { first, second } = await submitWithOneChange();
      const choices = outcomes(first.id);
      expect(await set(payload(['A']))).toMatchObject({ ok: true, updated: true, card: { id: second!.id } });
      await expect(controller.submitCard(run.id, second!.id, { updatedAt: second!.updatedAt, values: values({ B: 'resolve' }) }, OPERATOR_ACTOR))
        .rejects.toMatchObject({ status: 409, code: 'card_changed' });
      expect(card(second!.id).phase).toBe(PHASE.open);
      expect(outcomes(first.id)).toEqual(choices);
    });

    it('is cleared when the pull request merges, and the first card keeps its outcome', async () => {
      const { first, second } = await submitWithOneChange();
      merged = true;
      await sweep(1);
      expect(card(second!.id)).toMatchObject({ phase: PHASE.cleared, resolvedBy: 'auto-clear' });
      expect(outcomes(first.id).threads).toHaveLength(3);
    });
  });

  /** One card with a choice for A, on a task in the given state. */
  async function submitIn(value: RunRecord['status']) {
    const { id } = await attach(payload(['A']));
    status(value);
    return { id, answer: await submit(id, values({ A: 'resolve' })) };
  }

  describe('both ends', () => {
    it.each([RUN_STATUS.queued, RUN_STATUS.running, RUN_STATUS.waiting])('%s: the outcome is an input of the live task', async (value) => {
      const { answer } = await submitIn(value);
      expect(answer).toMatchObject({ submitted: true, resumed: false });
      expect(inputs()).toHaveLength(1);
      expect(continueRun).not.toHaveBeenCalled();
    });

    it.each([RUN_STATUS.review, RUN_STATUS.done, RUN_STATUS.failed])('%s: the task continues with the outcome', async (value) => {
      const { answer } = await submitIn(value);
      expect(answer).toMatchObject({ submitted: true, resumed: true });
      expect(continueRun).toHaveBeenCalledExactlyOnceWith(run.id, { text: expect.stringContaining('"agentReply":"Reply to A."') }, false);
    });

    it('done with a changed thread: the task continues and the second card is open', async () => {
      const { id } = await attach();
      status(RUN_STATUS.done);
      const shown = { ...threads };
      threads.B = replied('B');
      expect(await submit(id, values({ A: 'resolve', B: 'resolve', C: 'leave' }, {}, shown))).toMatchObject({ resumed: true });
      expect(cards().filter(({ phase }) => phase === PHASE.open)).toHaveLength(1);
    });

    it.each([
      ['no_session', 'no agent session to resume'],
      ['unavailable', 'continue the parent before its worker'],
    ])('a refused continue (%s) reaches the operator and the outcome stays', async (resumeRefusal, error) => {
      continueRun.mockReturnValue({ ok: false, error });
      const { id, answer } = await submitIn(RUN_STATUS.failed);
      expect(answer).toMatchObject({ submitted: true, resumed: false, resumeRefusal });
      expect(outcomes(id).threads).toHaveLength(1);
    });

    it('cancelled: is not continued, and says so', async () => {
      const { id, answer } = await submitIn(RUN_STATUS.cancelled);
      expect(answer).toMatchObject({ submitted: true, resumed: false, resumeRefusal: 'cancelled' });
      expect(continueRun).not.toHaveBeenCalled();
      expect(card(id).phase).toBe(PHASE.submitted);
    });
  });

  describe('a restart', () => {
    /** A crash after the card turned `submitting` and before its outcome was written. */
    async function crashInSubmit(submitted: Record<string, unknown>, id: string) {
      store.updateRun(run.id, { cards: cards().map((entry) => (entry.id === id
        ? { ...entry, phase: PHASE.submitting, submitToken: randomUUID(), submitStartedAt: '2026-12-22T10:00:00.000Z', submittedValues: submitted } : entry)) });
      restart();
      await controller.reconcileAll();
      await controller.reconcileAll();
    }

    it('finishes the submit once, with a second card for a thread that changed in between', async () => {
      const { id } = await attach();
      const submitted = values({ A: 'resolve', B: 'resolve', C: 'return' }, { C: 'Use a map.' });
      threads.B = replied('B');
      await crashInSubmit(submitted, id);
      expect(outcomes(id).threads.map(({ outcome }) => outcome)).toEqual(['resolve', 'changed', 'return']);
      expect(cards().map(({ phase }) => phase)).toEqual([PHASE.submitted, PHASE.open]);
      expect(inputs()).toHaveLength(1);
    });

    it('finishes the submit of the second card in the same way', async () => {
      const { second } = await submitWithOneChange();
      await crashInSubmit(values({ B: 'leave' }), second!.id);
      expect(outcomes(second!.id).threads).toEqual([expect.objectContaining({ threadId: 'B', outcome: 'leave' })]);
      expect(cards()).toHaveLength(2);
      expect(inputs()).toHaveLength(2);
    });

    it('opens the card again when the threads cannot be read', async () => {
      const { id, updatedAt } = await attach();
      const submitted = values({ A: 'resolve', B: 'return', C: 'leave' });
      prReviewThreads.mockRejectedValue(new Error('offline'));
      await crashInSubmit(submitted, id);
      expect(card(id)).toMatchObject({ phase: PHASE.open, updatedAt });
      expect(inputs()).toEqual([]);
    });

    it('delivers an outcome that was written and not delivered', async () => {
      const { id } = await submitIn(RUN_STATUS.done);
      store.updateRun(run.id, { cards: [{ ...card(id), deliveryPending: 'continue' }] });
      continueRun.mockClear();
      restart();
      await controller.reconcileAll();
      expect(continueRun).toHaveBeenCalledTimes(1);
      expect(card(id)).not.toHaveProperty('deliveryPending');
    });
  });

  async function sweep(ticks: number): Promise<void> {
    const coordinator = new CardAutoClearCoordinator({
      projects: async () => [{ id: 'p1', root: dir }] as never,
      withStore: async (_project, work) => work(store, () => true),
      lookup: (_root, identities, signal) => forge.lookupMergedPullRequests(identities, signal),
      forge: () => forge,
    }, 1);
    try {
      for (let tick = 0; tick < ticks; tick++) await coordinator.tick();
    } finally {
      coordinator.stop();
    }
  }

  describe('the sweep', () => {
    it.each<[string, () => void, number, SupervisorCard['phase'], string | undefined]>([
      ['a closed pull request, on the second read', () => { pull.state = 'closed'; }, 2, PHASE.cleared, 'The pull request is closed.'],
      ['a closed pull request, on the first read', () => { pull.state = 'closed'; }, 1, PHASE.open, undefined],
      ['every thread resolved or deleted', () => { threads = { A: thread('A', { isResolved: true }), B: gone('B'), C: thread('C', { isResolved: true }) }; }, 2, PHASE.cleared, 'Every listed thread is resolved.'],
      ['one thread still open', () => { threads.A = thread('A', { isResolved: true }); }, 2, PHASE.open, undefined],
      ['one thread unread', () => { threads = { A: thread('A', { isResolved: true }), B: unread('B'), C: thread('C', { isResolved: true }) }; }, 2, PHASE.open, undefined],
      ['a failed read', () => { prReviewThreads.mockRejectedValue(new Error('HTTP 503')); }, 2, PHASE.open, undefined],
    ])('%s', async (_, change, ticks, phase, outcomeSummary) => {
      const { id } = await attach();
      change();
      await sweep(ticks);
      expect(card(id).phase).toBe(phase);
      expect(card(id).outcomeSummary).toBe(outcomeSummary);
    });

    it('clears it when the pull request merged', async () => {
      const { id } = await attach();
      merged = true;
      await sweep(1);
      expect(card(id)).toMatchObject({ phase: PHASE.cleared, resolvedBy: 'auto-clear' });
    });
  });
});
