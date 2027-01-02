// real-clock: fixed ISO fixture timestamps and direct coordinator ticks only.
import '../features/pull-requests/merge-pr-card.testkit.ts';
import '../features/pull-requests/review-threads-card.testkit.ts';
import '../core-registries.testkit.ts';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { attentionCardsOf, hasCardArchiveBlocker, cardUiDescriptorSchema, supervisorCardSchema, type SupervisorCard } from '@open-mercato/cezar-contract/cards';
import {
  REVIEW_THREAD_LIMITS,
  reviewThreadSeen,
  reviewThreadsOutcomeDataSchema,
  type PullRequestReviewThreads,
  type ReviewThreadRead,
} from '@open-mercato/cezar-contract/review-threads';
import { toRunSummary } from '@open-mercato/cezar-contract/runs';
import { RUN_STATUS } from '@open-mercato/cezar-contract/test-factories.testkit';
import type { CardForgeServices } from '../core/card-kind-registry.ts';
import type { ForgeProjectClient } from '../core/forge-registry.ts';
import { CredentialRegistry } from '../core/session-credentials.ts';
import { OPERATOR_ACTOR, taskActorFromCaller } from '../core/task-actor-policy.ts';
import { reviewThreadsCardKind } from '../features/pull-requests/review-threads-card.ts';
import { setRunStatus } from '../runs/run-store.testkit.ts';
import { RunStore, type RunRecord } from '../runs/store.ts';
import { CardController, cardOutcomeNoticeId } from '../workflows/run/card-controller.ts';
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
  state: 'read', threadId, viewerCanResolve: true, isResolved: false, isOutdated: false, path: 'src/a.ts', line: 3, commentCount: 1, comments: [comment(`${threadId}-1`)], ...patch,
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
  const mutate = vi.fn<NonNullable<ForgeProjectClient['mutateReviewThread']>>();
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
    pull = { viewerLogin: 'operator' };
    merged = false;
    prReviewThreads.mockReset().mockImplementation(async (_number, ids) => ({
      url: PR_URL, state: 'open', headSha: SHA, threads: ids.map((id) => threads[id] ?? { state: 'foreign', threadId: id }), ...pull,
    }));
    mutate.mockReset().mockImplementation(async (_number, input) => {
      const { threadId } = input;
      const current = threads[threadId];
      if (current?.state !== 'read') throw new Error('Missing thread');
      if (input.action === 'reply') {
        const last = { ...comment(`${threadId}-posted`), author: 'operator', text: input.body };
        threads[threadId] = { ...current, commentCount: current.commentCount + 1, comments: [...current.comments, last] };
        return { commentId: last.id };
      }
      threads[threadId] = { ...current, isResolved: true };
      return {};
    });
    client = { prReviewThreads, mutateReviewThread: mutate };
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
      ...Object.entries(choices).filter(([, choice]) => choice === 'resolve').map(([id]) => [`actor:${id}`, 'operator']),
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
      ['an agent retry', () => {}, payload(['A'], { threads: [proposal('A', { retryResolution: true })] }), 'invalid_request', 'Only Squawk'],
      ['an agent retry reason', () => {}, payload(['A'], { threads: [proposal('A', { retryReason: 'sent' })] }), 'invalid_request', 'Only Squawk'],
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
      expect(descriptor.fields[0]).toMatchObject({ type: 'single_select', required: true });
      expect(descriptor.fields[0]).not.toHaveProperty('defaultValue');
      expect(descriptor.fields).toHaveLength(50);
      expect(descriptor.fields).toContainEqual(expect.objectContaining({ id: `reply:${ids[0]}`, advanced: true, defaultValue: long }));
      expect(descriptor.fields).toContainEqual(expect.objectContaining({ id: `actor:${ids[0]}`, advanced: true, defaultValue: '' }));
      expect(ui(`${long.slice(1)}y`).fields[0]).not.toEqual(descriptor.fields[0]);
      expect(ui(long, { expectedHeadSha: 'b'.repeat(40) }).fields[0]).not.toEqual(descriptor.fields[0]);
      expect(ui(long, { follows: randomUUID() }).fields[0]).not.toHaveProperty('defaultValue');
    });
  });

  describe('submit', () => {
    it('resolves without an implied reply and keeps only the returned note', async () => {
      const { id } = await attach();
      expect(await submit(id, values({ A: 'resolve', B: 'return', C: 'leave' }, { A: ' Good. ', B: 'Use a map.' })))
        .toMatchObject({ submitted: true, resumed: false, card: { phase: PHASE.submitted } });
      expect(card(id).outcomeData?.threads).toEqual([
        { threadId: 'A', url: `${PR_URL}#discussion_A-1`, outcome: 'resolve' },
        { threadId: 'B', url: `${PR_URL}#discussion_B-1`, outcome: 'return', operatorNote: 'Use a map.' },
        { threadId: 'C', url: `${PR_URL}#discussion_C-1`, outcome: 'leave', seen: reviewThreadSeen(threads.C!) },
      ]);
      expect(inputs()).toHaveLength(1);
      expect(mutate).toHaveBeenCalledExactlyOnceWith(42, expect.objectContaining({ action: 'resolve', threadId: 'A' }));
      expect(inputs()[0]).toContain('Rework only the 1 returned review thread');
      expect(inputs()[0]).not.toContain('Good.');
      expect(inputs()[0]).toContain('"operatorNote":"Use a map."');
      expect(inputs()[0]).not.toContain('text of');
      expect(cards()).toHaveLength(1);
    });

    it.each([
      ['no choice for a thread', () => values({ A: 'resolve', B: '', C: 'leave' }), 'Choose what to do with thread 2.'],
      ['no confirmed actor', () => ({ ...values({ A: 'resolve', B: 'return', C: 'leave' }), 'actor:A': '' }), 'Confirm the cockpit login'],
      ['an unknown choice', () => values({ A: 'resolve', B: 'merge', C: 'leave' }), 'Choose what to do with thread 2.'],
      ['no word about what was seen', () => ({ 'choice:A': 'resolve' }), 'does not say what you saw of thread 1'],
    ])('refuses %s and keeps the card', async (_, submitted, message) => {
      const { id, updatedAt } = await attach();
      await expect(submit(id, submitted())).rejects.toMatchObject({ status: 400, code: 'invalid_request', message: expect.stringContaining(message) });
      expect(card(id)).toMatchObject({ phase: PHASE.open, updatedAt });
    });

    it('posts the exact reply with the cockpit identity, verifies it, then resolves', async () => {
      const { id } = await attach(payload(['A']));
      const body = '  @file\n**Fixed**.  ';
      await submit(id, { ...values({ A: 'resolve' }, { A: 'Private.' }), 'reply:A': body });
      expect(mutate.mock.calls).toEqual([
        [42, { action: 'reply', body, threadId: 'A', canProceed: expect.any(Function) }],
        [42, { action: 'resolve', threadId: 'A', canProceed: expect.any(Function) }],
      ]);
      const [before, posted, after] = prReviewThreads.mock.invocationCallOrder.slice(-3);
      expect(before).toBeLessThan(mutate.mock.invocationCallOrder[0]!);
      expect(posted).toBeGreaterThan(mutate.mock.invocationCallOrder[0]!);
      expect(posted).toBeLessThan(mutate.mock.invocationCallOrder[1]!);
      expect(after).toBeGreaterThan(mutate.mock.invocationCallOrder[1]!);
      expect(outcomes(id).threads).toEqual([{ threadId: 'A', outcome: 'resolve', url: `${PR_URL}#discussion_A-1` }]);
    });

    it.each(['unchanged', 'edit after reply', 'edit during resolution'])('verifies the entire previous comment window on a long thread: %s', async (scenario) => {
      const history: ReadThread['comments'] = Array.from({ length: 9 }, (_, i) => comment(`A-${i}`));
      const edited = { ...history[4]!, editedAt: '2026-12-22T11:00:00Z' };
      history[4] = edited; // Oldest of the five recent comments, displaced by the reply.
      prReviewThreads.mockImplementation(async (_number, _ids, window) => {
        const comments = [history[0]!, ...history.slice(window === 'after-reply' ? -6 : -5)];
        threads.A = thread('A', { comments, commentCount: history.length, isResolved: mutate.mock.calls.length === 2 });
        return { url: PR_URL, state: 'open', headSha: SHA, viewerLogin: 'operator', threads: [threads.A] };
      });
      mutate.mockImplementation(async (_number, input) => {
        if (input.action === 'reply') history.push({ ...comment('posted'), author: 'operator', text: input.body });
        if (scenario === (input.action === 'reply' ? 'edit after reply' : 'edit during resolution')) {
          history[4] = { ...edited, editedAt: '2026-12-22T12:00:00Z' };
        }
        return { commentId: 'posted' };
      });
      const { id } = await attach(payload(['A']));
      await submit(id, { ...values({ A: 'resolve' }), 'reply:A': 'Fixed.' });
      expect(outcomes(id).threads[0]?.outcome).toBe(scenario === 'unchanged' ? 'resolve' : 'failed');
      expect(mutate).toHaveBeenCalledTimes(scenario === 'edit after reply' ? 1 : 2);
    });

    it.each<[string, () => void]>([
      ['another login', () => { pull.viewerLogin = 'other'; }],
      ['no permission', () => { threads.A = thread('A', { viewerCanResolve: false }); }],
      ['cannot reply', () => { threads.A = thread('A', { viewerCanReply: false }); }],
      ['another head', () => { pull.headSha = 'b'.repeat(40); }],
      ['no writes', () => { client = { prReviewThreads }; }],
    ])('refuses writes with %s and keeps mixed returns', async (_, arrange) => {
      const { id } = await attach(payload(['A', 'B']));
      arrange();
      await submit(id, { ...values({ A: 'resolve', B: 'return' }, { B: 'Rework.' }), 'reply:A': 'Fixed.' });
      expect(mutate).not.toHaveBeenCalled();
      expect(outcomes(id).threads).toMatchObject([{ outcome: 'failed' }, { outcome: 'return', operatorNote: 'Rework.' }]);
      expect(cards()[1]?.payload).toMatchObject({ threads: [{ threadId: 'A', retryReason: expect.any(String) }] });
    });

    it('refuses a response for another pull request', async () => {
      const { id } = await attach(payload(['A']));
      pull.url = `${PR_URL}1`;
      await expect(submit(id, values({ A: 'resolve' }))).rejects.toMatchObject({ code: 'threads_unavailable' });
      expect(mutate).not.toHaveBeenCalled();
    });

    it('rechecks the next thread after a previous write, including state and viewer', async () => {
      const { id } = await attach();
      mutate.mockImplementationOnce(async () => {
        threads.A = thread('A', { isResolved: true });
        threads.B = replied('B');
        pull.viewerLogin = 'other';
        return {};
      });
      await submit(id, values({ A: 'resolve', B: 'resolve', C: 'resolve' }));
      expect(mutate).toHaveBeenCalledTimes(1);
      expect(outcomes(id).threads).toMatchObject([{ outcome: 'resolve' }, { outcome: 'changed', reason: 'new_comment' }, { outcome: 'failed' }]);
    });

    it.each(['lost reply', 'lost read', 'changed head', 'another comment', 'resolve failed'])('never posts twice after %s', async (failure) => {
      const { id } = await attach();
      mutate.mockImplementationOnce(async () => {
        threads.A = thread('A', { commentCount: 2, comments: [comment('A-1'), { ...comment('A-2'), author: 'operator', text: 'Fixed.' }] });
        if (failure === 'lost reply') throw new Error('timeout');
        if (failure === 'lost read') prReviewThreads.mockRejectedValueOnce(new Error('timeout'));
        if (failure === 'changed head') pull.headSha = 'b'.repeat(40);
        if (failure === 'another comment') threads.A = thread('A', { commentCount: 3, comments: [comment('A-1'), comment('A-2'), comment('other')] });
        return { commentId: 'A-2' };
      });
      if (failure === 'resolve failed') mutate.mockRejectedValueOnce(new Error('HTTP 503'));
      await submit(id, { ...values({ A: 'resolve', B: 'return', C: 'leave' }), 'reply:A': 'Fixed.' });
      expect(outcomes(id).threads).toMatchObject([{ outcome: 'failed', message: expect.stringMatching(/reply/i) }, { outcome: 'return' }, { outcome: 'leave' }]);
      expect(mutate).toHaveBeenCalledTimes(failure === 'resolve failed' ? 2 : 1);
      const retry = cards()[1]!;
      expect(retry.payload).toMatchObject({ threads: [{ threadId: 'A', retryResolution: true }] });
      expect(retry.payload).not.toHaveProperty('threads.0.proposedReply');
      if (failure === 'changed head') {
        await sweep(1);
        expect(card(retry.id).payload).toMatchObject({ expectedHeadSha: pull.headSha, threads: [{ retryResolution: true }] });
        await expect(controller.submitCard(run.id, retry.id, { updatedAt: retry.updatedAt, values: values({ A: 'resolve' }) }, OPERATOR_ACTOR))
          .rejects.toMatchObject({ code: 'card_changed' });
      }
      await expect(submit(retry.id, { ...values({ A: 'resolve' }), 'reply:A': 'Fixed.' })).rejects.toMatchObject({ code: 'invalid_request' });
      await submit(retry.id, values({ A: 'resolve' }));
      expect(outcomes(retry.id).threads[0]).toMatchObject({ outcome: 'resolve' });
      expect(mutate.mock.calls.filter(([, action]) => action.action === 'reply')).toHaveLength(1);
    });

    it('refuses a duplicate reply from the same account and offers resolution only', async () => {
      threads.A = thread('A', { commentCount: 2, comments: [comment('A-1'), { ...comment('A-2'), author: 'operator', text: 'Fixed.' }] });
      const { id } = await attach(payload(['A']));
      await submit(id, { ...values({ A: 'resolve' }), 'reply:A': 'Fixed.' });
      expect(mutate).not.toHaveBeenCalled();
      expect(cards()[1]?.payload).toMatchObject({ threads: [{ threadId: 'A', retryResolution: true }] });
    });

    it('requires a new decision when the operator saw the thread resolved and it reopened', async () => {
      const { id } = await attach(payload(['A']));
      const shown = { A: thread('A', { isResolved: true }) };
      await submit(id, values({ A: 'leave' }, {}, shown));
      expect(outcomes(id).threads).toMatchObject([{ outcome: 'changed', reason: 'reopened' }]);
      expect(cards()[1]?.payload).toMatchObject({ follows: id, threads: [proposal('A')] });
    });

    it('does not trust a reply with the expected id but another author', async () => {
      const { id } = await attach(payload(['A']));
      mutate.mockImplementationOnce(async () => {
        threads.A = replied('A');
        return { commentId: 'A-2' };
      });
      await submit(id, { ...values({ A: 'resolve' }), 'reply:A': 'Fixed.' });
      expect(mutate).toHaveBeenCalledTimes(1);
      expect(cards()[1]?.payload).toMatchObject({ threads: [{ threadId: 'A', retryResolution: true }] });
    });

    it('does not trust a successful mutation response without a live read', async () => {
      const { id } = await attach(payload(['A']));
      mutate.mockResolvedValueOnce({});
      await submit(id, values({ A: 'resolve' }));
      expect(outcomes(id).threads[0]).toMatchObject({ outcome: 'failed', message: expect.stringContaining('still open') });
    });

    it('does not dispatch another write after losing the claim', async () => {
      const card = await attach(payload(['A']));
      const result = await reviewThreadsCardKind.execute({
        runId: run.id, actor: OPERATOR_ACTOR, card, input: reviewThreadsCardKind.inputSchema.parse(card.payload), submitToken: randomUUID(),
        submit: { ...values({ A: 'resolve' }), 'reply:A': 'Posted.' }, services: { forge } as never, canProceed: () => !mutate.mock.calls.length,
      });
      expect(result).toMatchObject({ skipDelivery: true, followUp: { payload: { threads: [{ retryResolution: true }] } } });
      expect(mutate).toHaveBeenCalledTimes(1);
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
      expect(mutate).toHaveBeenCalledTimes(1);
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
      expect(card(id).outcomeSummary).toContain('returned review thread');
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
      expect(inputs()[0]).toContain('returned review thread');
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
      expect(!!outcomes(id).followUpCardId).toBe(again);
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
      expect(mutate).not.toHaveBeenCalled();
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
      expect(mutate).toHaveBeenCalledTimes(1);
    });

    it('a set of the agent on the open second card cannot take a submit of the operator', async () => {
      const { first, second } = await submitWithOneChange();
      const choices = outcomes(first.id);
      expect(await set(payload(['C']))).toMatchObject({ ok: true, updated: true, card: { id: second!.id } });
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
    return { id, answer: await submit(id, values({ A: 'return' })) };
  }

  describe('both ends', () => {
    it.each([RUN_STATUS.running, RUN_STATUS.done, RUN_STATUS.cancelled])('%s: Resolve and Leave need neither a notice nor a continuation', async value => {
      const { id } = await attach(payload(['A', 'B']));
      status(value);
      const answer = await submit(id, values({ A: 'resolve', B: 'leave' }));
      expect(answer.resumed).toBe(false);
      expect(answer.resumeRefusal).toBeUndefined();
      expect(card(id).deliveryPending).toBeUndefined();
      expect(inputs()).toEqual([]);
      expect(continueRun).not.toHaveBeenCalled();
    });

    it('sends only returned threads to the agent, even after restart with an old pending notice', async () => {
      const { id } = await attach();
      status(RUN_STATUS.done);
      await submit(id, values({ A: 'resolve', B: 'return', C: 'leave' }, { B: 'Change it.' }));
      store.updateRun(run.id, { cards: [{ ...card(id), outcomeSummary: 'post agentReply', deliveryPending: 'continue' }] });
      restart();
      await controller.reconcileAll();
      expect(continueRun).toHaveBeenCalledTimes(2);
      for (const [, { text }] of continueRun.mock.calls) {
        expect(text).toContain('Change it.');
        expect(text).not.toMatch(/"threadId":"[AC]"|post agentReply/);
      }
      expect(outcomes(id).threads).toHaveLength(3);
    });

    it('removes queued legacy writes on load even after deliveryPending cleared, keeping only private returns', async () => {
      const first = await attach(payload(['A']));
      await submit(first.id, values({ A: 'resolve' }));
      const mixed = await attach(payload(['B', 'C']));
      await submit(mixed.id, values({ B: 'resolve', C: 'return' }, { C: 'Rework C.' }));
      const old = store.getRun(run.id)!.agentInputs![0]!;
      expect(cards().every(entry => !entry.deliveryPending)).toBe(true);
      store.commitAgentInputs(run.id, [first, mixed].map(entry => ({
        ...old, id: cardOutcomeNoticeId(run.id, entry.id), text: 'post agentReply and resolve',
      })));
      restart();
      expect(inputs()).toEqual([expect.stringContaining('Rework C.')]);
      expect(inputs()[0]).not.toMatch(/agentReply|"threadId":"[AB]"/);
    });

    it('recovers only private returns when queued notices outlive the closed cards', async () => {
      const { id } = await attach(payload(['A']));
      await submit(id, values({ A: 'return' }));
      const old = store.getRun(run.id)!.agentInputs![0]!;
      const legacy = (data: string) => {
        const cardId = randomUUID();
        const text = `Supervisor card "Review" (review_threads, id: ${cardId}) was submitted by the operator: post agentReply and resolve\nOutcome data: ${data}`;
        return { ...old, id: cardOutcomeNoticeId(run.id, cardId), text };
      };
      const resolve = { threadId: 'B', outcome: 'resolve', agentReply: 'Public reply' };
      const mixed = legacy(JSON.stringify({ threads: [resolve, { threadId: 'C', outcome: 'return', operatorNote: 'Private note' }] }));
      const unrelated = { ...mixed, id: randomUUID() };
      const delivered = legacy('invalid');
      const unread = legacy(JSON.stringify({ threads: [resolve] }));
      store.updateRun(run.id, { cards: [] });
      store.commitAgentInputs(run.id, [legacy(JSON.stringify({ threads: [resolve] })), legacy('invalid'), mixed, unrelated, delivered, unread]);
      store.commitOutcome(run.id, { kind: 'delivered', inputIds: [delivered.id], at: old.createdAt });
      store.commitOutcome(run.id, { kind: 'delivered', inputIds: [unread.id], at: old.createdAt, awaitingRead: true });
      restart();
      expect(cards()).toEqual([]);
      expect(inputs()).toEqual([expect.stringContaining('Private note'), unrelated.text, delivered.text]);
      expect(inputs()[0]).not.toMatch(/agentReply|Public reply|"threadId":"B"/);
    });

    it('respects Leave across restart until the thread changes', async () => {
      const { id } = await attach(payload(['A']));
      await submit(id, values({ A: 'leave' }));
      restart();
      expect(await set(payload(['A']))).toMatchObject({ ok: false, message: expect.stringContaining('left A open') });
      threads.A = replied('A');
      expect(await set(payload(['A']))).toMatchObject({ ok: true });
    });

    it('does not let a fresh proposal erase a resolution-only retry', async () => {
      const { id } = await attach(payload(['A']));
      mutate.mockRejectedValueOnce(new Error('timeout'));
      await submit(id, { ...values({ A: 'resolve' }), 'reply:A': 'Fixed.' });
      expect(await set(payload(['A']))).toMatchObject({ ok: false, message: expect.stringContaining('pending resolution retry') });
    });

    it.each([RUN_STATUS.queued, RUN_STATUS.running, RUN_STATUS.waiting])('%s: the outcome is an input of the live task', async (value) => {
      const { answer } = await submitIn(value);
      expect(answer).toMatchObject({ submitted: true, resumed: false });
      expect(inputs()).toHaveLength(1);
      expect(continueRun).not.toHaveBeenCalled();
    });

    it.each([RUN_STATUS.review, RUN_STATUS.done, RUN_STATUS.failed])('%s: the task continues with the outcome', async (value) => {
      const { answer } = await submitIn(value);
      expect(answer).toMatchObject({ submitted: true, resumed: true });
      expect(continueRun).toHaveBeenCalledExactlyOnceWith(run.id, { text: expect.stringContaining('"outcome":"return"') }, false);
    });

    it('done with a changed thread: the task continues and the second card is open', async () => {
      const { id } = await attach();
      status(RUN_STATUS.done);
      const shown = { ...threads };
      threads.B = replied('B');
      expect(await submit(id, values({ A: 'resolve', B: 'resolve', C: 'return' }, {}, shown))).toMatchObject({ resumed: true });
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

    it('never sends a pending write after a restart; the operator can retry and returns are delivered', async () => {
      const { id } = await attach();
      const submitted = values({ A: 'resolve', B: 'resolve', C: 'return' }, { C: 'Use a map.' });
      threads.B = replied('B');
      await crashInSubmit(submitted, id);
      expect(outcomes(id).threads.map(({ outcome }) => outcome)).toEqual(['failed', 'failed', 'return']);
      expect(mutate).not.toHaveBeenCalled();
      expect(cards().map(({ phase }) => phase)).toEqual([PHASE.submitted, PHASE.open]);
      expect(inputs()).toHaveLength(1);
    });

    it('finishes the submit of the second card in the same way', async () => {
      const { second } = await submitWithOneChange();
      await crashInSubmit(values({ B: 'leave' }), second!.id);
      expect(outcomes(second!.id).threads).toEqual([expect.objectContaining({ threadId: 'B', outcome: 'leave' })]);
      expect(cards()).toHaveLength(2);
      expect(mutate).toHaveBeenCalledTimes(1);
    });

    it('locks the reply on recovery even when offline and preserves private work', async () => {
      const { id } = await attach();
      const submitted = { ...values({ A: 'resolve', B: 'return', C: 'leave' }, { B: 'Rework.' }), 'reply:A': 'Fixed.' };
      prReviewThreads.mockRejectedValue(new Error('offline'));
      await crashInSubmit(submitted, id);
      expect(cards()[1]?.payload).toMatchObject({ follows: id, threads: [{ threadId: 'A', retryResolution: true }] });
      expect(outcomes(id).threads[1]).toMatchObject({ outcome: 'return', operatorNote: 'Rework.' });
      expect(mutate).not.toHaveBeenCalled();
    });

    it('keeps the reply locked even when a sibling with no choice returns to its seen state', async () => {
      const { id } = await attach(payload(['A', 'B']));
      await crashInSubmit({ ...values({ A: 'resolve', B: '' }), 'reply:A': 'Fixed.' }, id);
      expect(cards()[1]?.payload).toMatchObject({ follows: id, threads: [{ threadId: 'A', retryResolution: true }, { threadId: 'B' }] });
      expect(mutate).not.toHaveBeenCalled();
    });

    it('keeps a legacy interruption read-only without assuming that a proposal was submitted', async () => {
      const { id } = await attach(payload(['A']));
      await crashInSubmit({ 'seen:A': reviewThreadSeen(threads.A!), 'choice:A': 'resolve' }, id);
      expect(mutate).not.toHaveBeenCalled();
      expect(cards()[1]?.payload).toMatchObject({ follows: id, threads: [proposal('A')] });
    });

    it('does not reissue a confirmed write or reopen a settled thread on restart', async () => {
      const { id } = await attach(payload(['A']));
      const submitted = { ...values({ A: 'resolve' }), 'reply:A': 'Fixed.' };
      threads.A = { ...replied('A'), isResolved: true };
      await crashInSubmit(submitted, id);
      expect(outcomes(id).threads[0]).toMatchObject({ outcome: 'changed', reason: 'resolved' });
      expect(cards()).toHaveLength(1);
      expect(mutate).not.toHaveBeenCalled();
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

  describe('a review app can close its own finding', () => {
    const answeredAt = '2026-12-22T10:00:00.000Z';
    const deadline = '2026-12-22T10:05:00.000Z';
    const answered = { threadId: 'A', recommendation: 'resolve', answeredAt };
    const waiting = payload([], { threads: [answered] });
    const app = { ...comment('A-1'), author: 'app', authorIsBot: true };
    const reply = comment('A-2');
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['Date'], now: Date.parse(answeredAt) + 60_000 });
      threads.A = thread('A', { comments: [app, reply], commentCount: 2 });
    });
    afterEach(() => { vi.useRealTimers(); });

    it('counts elapsed time, keeps the original deadline on update and restart and never creates a barrier', async () => {
      const first = await attach(waiting);
      expect(first).toMatchObject({ attentionAfter: deadline, blocking: false });
      expect(first.waitId).toBeUndefined();
      const later = new Date(Date.now()).toISOString();
      threads.A = thread('A', { comments: [app, { ...reply, createdAt: later }], commentCount: 2 });
      const repeated = await attach(payload([], { threads: [{ ...answered, answeredAt: later }] }));
      expect(repeated.attentionAfter).toBe(deadline);
      restart();
      const summary = toRunSummary(store.getRun(run.id)!);
      expect(hasCardArchiveBlocker(summary)).toBe(true);
      expect(attentionCardsOf(summary)).toEqual([]);
      vi.setSystemTime(new Date(deadline));
      expect(attentionCardsOf(summary)).toHaveLength(1);
      await sweep(1);
      expect(card(first.id).attentionAfter).toBeUndefined();
      expect(inputs()).toEqual([]);
      expect(mutate).not.toHaveBeenCalled();
    });

    it('clears a confirmed app resolution without ever alerting or waking the agent', async () => {
      const { id } = await attach(waiting);
      threads.A = thread('A', { isResolved: true });
      await sweep(1);
      expect(card(id).phase).toBe(PHASE.cleared);
      expect(inputs()).toEqual([]);
    });

    it.each(['new objection', 'edited', 'unavailable', 'lookup failed', 'new head'])('alerts early on %s and does not hide the card again', async change => {
      const { id } = await attach(waiting);
      if (change === 'new objection') threads.A = thread('A', { comments: [app, reply, { ...app, id: 'later' }], commentCount: 3 });
      if (change === 'edited') threads.A = thread('A', { comments: [{ ...app, editedAt: new Date().toISOString() }, reply], commentCount: 2 });
      if (change === 'unavailable') prReviewThreads.mockRejectedValueOnce(new Error('offline'));
      if (change === 'lookup failed') vi.spyOn(forge, 'lookupMergedPullRequests').mockRejectedValueOnce(new Error('offline'));
      if (change === 'new head') pull.headSha = 'b'.repeat(40);
      await sweep(1);
      expect(card(id).attentionAfter).toBeUndefined();
      threads.A = thread('A', { comments: [app, reply], commentCount: 2 });
      pull.headSha = SHA;
      expect((await attach(waiting)).attentionAfter).toBeUndefined();
    });

    it.each(['human', 'mixed', 'draft', 'return', 'expired'])('never delays a %s decision', async kind => {
      if (kind === 'human') threads.A = replied('A');
      if (kind === 'expired') vi.setSystemTime(new Date(deadline));
      const proposals = kind === 'mixed' ? [answered, proposal('B')] : [{ ...answered,
        ...(kind === 'draft' ? { proposedReply: 'Not sent' } : {}), ...(kind === 'return' ? { recommendation: 'return' } : {}) }];
      expect((await attach(payload([], { threads: proposals }))).attentionAfter).toBeUndefined();
    });
  });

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
