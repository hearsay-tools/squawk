import { describe, expect, it } from 'vitest';
import { ForgeRateLimitedError, type ForgePrMergeState } from '../core/forge-registry.ts';
import {
  mergeExpectedPullRequest,
  type PullRequestMergeOptions,
  type PullRequestMergeTarget,
  type ResolvedMergeDriver,
} from './pr-merge-helpers.ts';

type MergeDriver = ResolvedMergeDriver['driver'];
type MergeCheckPoint = Parameters<NonNullable<PullRequestMergeOptions['callerCheck']>>[0];

const HEAD = 'a'.repeat(40);
const OTHER_HEAD = 'b'.repeat(40);
const REPOSITORY = 'https://github.com/o/r';
const URL_12 = `${REPOSITORY}/pull/12`;
const TARGET: PullRequestMergeTarget = { pr: { owner: 'o', repo: 'r', number: 12 }, expectedHeadRef: 'cez/task', expectedHeadSha: HEAD };

const OPEN: ForgePrMergeState = {
  number: 12, title: 'task', url: URL_12, state: 'open', isDraft: false, headRef: 'cez/task', baseRef: 'main', headSha: HEAD,
  mergeable: 'mergeable', reviewDecision: 'approved', checks: [{ name: 'test', state: 'passing', required: true }],
  methods: ['squash', 'rebase'], defaultMethod: 'squash', eligibility: 'ready', blockers: [], canMerge: true, canOverride: false,
};
const MERGED = { merged: true as const, number: 12, url: URL_12, method: 'squash' as const };
const QUEUED = { queued: true as const, number: 12, url: URL_12 };
const ARMED = { enabled: true as const, number: 12, url: URL_12 };
const PENDING: Partial<ForgePrMergeState> = {
  requiresMergeQueue: true, autoMergeAllowed: true, canMerge: false, eligibility: 'pending',
  checks: [{ name: 'test', state: 'pending', required: true }],
};
const FAILING: Partial<ForgePrMergeState> = { checks: [{ name: 'test', state: 'failing', required: true }] };

interface Scenario {
  state?: Partial<ForgePrMergeState>;
  /** What the pull request becomes when it is marked ready. */
  ready?: Partial<ForgePrMergeState>;
  target?: Partial<PullRequestMergeTarget>;
  options?: Partial<PullRequestMergeOptions>;
  driver?: Partial<MergeDriver>;
  /** Forge methods this forge does not have. */
  without?: ReadonlyArray<'readyPR' | 'mergePR' | 'enqueuePR' | 'enableAutoMerge'>;
}

/** Runs the sequence and records, in order, each forge call and each caller check. */
async function run(scenario: Scenario) {
  const calls: Array<[string, unknown?]> = [];
  const record = <T>(name: string, answer: () => T) => async (_number: number, input?: unknown) => { calls.push([name, input]); return answer(); };
  const driver = {
    prMergeState: record('read', () => ({ available: true, mergeState: { ...OPEN, ...scenario.state } })),
    readyPR: record('ready', () => ({ available: true, mergeState: { ...OPEN, ...scenario.state, isDraft: false, ...scenario.ready } })),
    mergePR: record('merge', () => MERGED),
    enqueuePR: record('enqueue', () => QUEUED),
    enableAutoMerge: record('arm', () => ARMED),
    ...scenario.driver,
  } as unknown as MergeDriver;
  for (const name of scenario.without ?? []) delete driver[name];
  const { callerCheck, ...options } = scenario.options ?? {};
  const outcome = await mergeExpectedPullRequest(
    { driver, forgeId: 'fake', repository: REPOSITORY },
    { ...TARGET, ...scenario.target },
    {
      requirePassingChecks: true,
      promoteDraft: true,
      callerCheck: async (point, state) => { calls.push([point]); return callerCheck?.(point, state); },
      ...options,
    },
  );
  return { outcome, calls, names: calls.map(([name]) => name) };
}

const refuseAt = (wanted: MergeCheckPoint) => (point: MergeCheckPoint) => point === wanted ? 'caller says no' : undefined;
const refused = (code: string, reason?: string) => ({ kind: 'refused', code, ...(reason === undefined ? {} : { reason }) });
const DRAFT = { isDraft: true };
const TO_MERGE = ['read', 'live-state', 'before-merge'];
const TO_READY = ['read', 'live-state', 'ready'];

describe('mergeExpectedPullRequest', () => {
  it.each<{ name: string; outcome: object; calls: string[] } & Scenario>([
    // Stops on the live state
    { name: 'rate limit on the read', driver: { prMergeState: async () => { throw new ForgeRateLimitedError('Slow down.'); } }, outcome: refused('rate_limited', 'Slow down.'), calls: [] },
    { name: 'unreadable state', driver: { prMergeState: async () => ({ available: false, reason: 'No answer.' }) }, outcome: refused('unavailable', 'No answer.'), calls: [] },
    { name: 'other repository', state: { url: 'https://github.com/foreign/r/pull/12' }, outcome: refused('target_mismatch'), calls: ['read'] },
    { name: 'other branch', state: { headRef: 'other' }, outcome: refused('target_mismatch'), calls: ['read'] },
    { name: 'other head', state: { headSha: OTHER_HEAD }, outcome: refused('target_mismatch'), calls: ['read'] },
    { name: 'other head of a merged PR', state: { state: 'merged', headSha: OTHER_HEAD }, outcome: refused('target_mismatch'), calls: ['read'] },
    { name: 'already merged', state: { state: 'merged' }, outcome: { kind: 'already-merged', state: { ...OPEN, state: 'merged' } }, calls: ['read'] },
    { name: 'closed', state: { state: 'closed' }, outcome: refused('closed'), calls: ['read'] },
    { name: 'already queued', state: { isInMergeQueue: true }, outcome: { kind: 'already-in-flight', state: { ...OPEN, isInMergeQueue: true } }, calls: ['read'] },
    { name: 'already armed draft', state: { autoMergeEnabled: true, ...DRAFT }, outcome: { kind: 'already-in-flight', state: { ...OPEN, autoMergeEnabled: true, ...DRAFT } }, calls: ['read'] },
    { name: 'caller check before a promotion', state: DRAFT, options: { callerCheck: refuseAt('live-state') }, outcome: refused('caller_check', 'caller says no'), calls: ['read', 'live-state'] },
    { name: 'caller check wins over the strategy', state: { requiresMergeQueue: true }, without: ['enqueuePR', 'enableAutoMerge'], options: { callerCheck: refuseAt('live-state') }, outcome: refused('caller_check', 'caller says no'), calls: ['read', 'live-state'] },
    { name: 'caller check wins over the blockers', state: FAILING, options: { callerCheck: refuseAt('live-state') }, outcome: refused('caller_check', 'caller says no'), calls: ['read', 'live-state'] },
    // Drafts
    { name: 'draft that may not be promoted', state: DRAFT, options: { promoteDraft: false }, outcome: refused('draft'), calls: ['read', 'live-state'] },
    { name: 'draft on a forge that cannot promote', state: DRAFT, without: ['readyPR'], outcome: refused('ready_failed', 'forge `fake` cannot merge pull requests'), calls: ['read', 'live-state'] },
    { name: 'failed promotion', state: DRAFT, driver: { readyPR: async () => ({ available: false, reason: 'Not ready.' }) }, outcome: refused('ready_failed', 'Not ready.'), calls: ['read', 'live-state'] },
    { name: 'head changed during the promotion', state: DRAFT, ready: { headSha: OTHER_HEAD }, outcome: refused('target_changed'), calls: TO_READY },
    { name: 'branch changed during the promotion', state: DRAFT, ready: { headRef: 'other' }, outcome: refused('target_changed'), calls: TO_READY },
    { name: 'caller check after the promotion', state: DRAFT, ready: { mergeQueueEvicted: true, ...FAILING }, options: { callerCheck: (_point, state) => state.mergeQueueEvicted ? 'removed' : undefined }, outcome: refused('caller_check', 'removed'), calls: [...TO_READY, 'live-state'] },
    { name: 'checks fail after the promotion', state: DRAFT, ready: FAILING, outcome: refused('blocked', 'Waiting for all CI checks on the current PR head to pass.'), calls: [...TO_READY, 'live-state'] },
    { name: 'promoted draft', state: DRAFT, outcome: { kind: 'merged', result: MERGED }, calls: [...TO_READY, 'live-state', 'before-merge', 'merge'] },
    // Strategy and blockers
    { name: 'no way into a merge queue', state: { requiresMergeQueue: true }, without: ['enqueuePR', 'enableAutoMerge'], outcome: refused('unsupported_forge', 'This forge cannot enqueue or enable auto-merge for merge-queue pull requests.'), calls: ['read', 'live-state'] },
    { name: 'no direct merge', without: ['mergePR'], outcome: refused('unsupported_forge', 'This forge cannot merge pull requests directly.'), calls: ['read', 'live-state'] },
    { name: 'failing check', state: FAILING, outcome: refused('blocked', 'Waiting for all CI checks on the current PR head to pass.'), calls: ['read', 'live-state'] },
    { name: 'method the repository forbids', options: { preferredMethod: 'merge' }, outcome: refused('blocked', 'Merge method "merge" is not permitted by this repository.'), calls: ['read', 'live-state'] },
    { name: 'caller check just before the merge', options: { callerCheck: refuseAt('before-merge') }, outcome: refused('caller_check', 'caller says no'), calls: TO_MERGE },
    { name: 'direct merge', outcome: { kind: 'merged', result: MERGED }, calls: [...TO_MERGE, 'merge'] },
    { name: 'failing optional check that does not count', state: { ...FAILING, canMerge: false, canMergeWithoutOptionalChecks: true }, options: { requirePassingChecks: false }, outcome: { kind: 'merged', result: MERGED }, calls: [...TO_MERGE, 'merge'] },
    { name: 'merge queue', state: { requiresMergeQueue: true }, outcome: { kind: 'queued', result: QUEUED }, calls: [...TO_MERGE, 'enqueue'] },
    { name: 'merge queue through auto-merge', state: { requiresMergeQueue: true }, without: ['enqueuePR'], outcome: { kind: 'armed', result: ARMED }, calls: [...TO_MERGE, 'arm'] },
    { name: 'pending checks that may arm auto-merge', state: PENDING, options: { requirePassingChecks: false }, outcome: { kind: 'armed', result: ARMED }, calls: [...TO_MERGE, 'arm'] },
    // Failures after the mutation: no other mutation follows
    { name: 'failed merge', driver: { mergePR: async () => ({ merged: false, status: 502, error: 'Lost.' }) }, outcome: { kind: 'failed', error: 'Lost.' }, calls: TO_MERGE },
    { name: 'failed enqueue', state: { requiresMergeQueue: true }, driver: { enqueuePR: async () => ({ queued: false, status: 409, error: 'Lost.' }) }, outcome: { kind: 'failed', error: 'Lost.' }, calls: TO_MERGE },
    { name: 'failed arm', state: { requiresMergeQueue: true }, without: ['enqueuePR'], driver: { enableAutoMerge: async () => ({ enabled: false, status: 409, error: 'Lost.' }) }, outcome: { kind: 'failed', error: 'Lost.' }, calls: TO_MERGE },
  ])('$name', async ({ outcome, calls, ...scenario }) => {
    const result = await run(scenario);

    expect(result.outcome).toEqual(outcome);
    expect(result.names).toEqual(calls);
  });

  // `allowed` is how many times `canProceed` still answers true.
  it.each([
    { at: 'before-read', allowed: 0, calls: [] },
    { at: 'during-read', allowed: 1, calls: ['read'] },
    { at: 'before-ready', allowed: 2, calls: ['read', 'live-state'] },
    { at: 'during-ready', allowed: 3, calls: TO_READY },
    { at: 'before-merge', allowed: 4, calls: [...TO_READY, 'live-state', 'before-merge'] },
  ])('stops when the intent ends $at', async ({ at, allowed, calls }) => {
    let answers = 0;
    // A refusal at the same point must not hide the cancel.
    const options = { canProceed: () => answers++ < allowed, callerCheck: refuseAt('before-merge') };

    const result = await run({ state: DRAFT, options });

    expect(result.outcome).toEqual({ kind: 'cancelled', at });
    expect(result.names).toEqual(calls);
  });

  it.each<{ name: string; input: object } & Scenario>([
    { name: 'the expected head and the default method', input: { method: 'squash', expectedHeadSha: HEAD, expectedHeadRef: 'cez/task', requirePassingChecks: true } },
    { name: 'the chosen method', options: { preferredMethod: 'rebase', requirePassingChecks: false }, input: { method: 'rebase', expectedHeadSha: HEAD, expectedHeadRef: 'cez/task', requirePassingChecks: false } },
    { name: 'the promoted head when no head is expected', target: { expectedHeadSha: undefined }, state: DRAFT, ready: { headSha: OTHER_HEAD }, input: { method: 'squash', expectedHeadSha: OTHER_HEAD, expectedHeadRef: 'cez/task', requirePassingChecks: true } },
    { name: 'no method to auto-merge when the default is not permitted', state: { requiresMergeQueue: true, defaultMethod: 'merge' }, without: ['enqueuePR'], input: { expectedHeadSha: HEAD, expectedHeadRef: 'cez/task', requirePassingChecks: true } },
  ])('sends $name', async ({ input, ...scenario }) => {
    const { calls } = await run(scenario);

    expect(calls[0]).toEqual(['read', { refresh: true }]);
    expect(calls.at(-1)?.[1]).toEqual(input);
  });

  it.each<{ name: string } & Scenario>([
    { name: 'the read', driver: { prMergeState: async () => { throw new Error('Broken pipe.'); } } },
    { name: 'the promotion', state: DRAFT, driver: { readyPR: async () => { throw new ForgeRateLimitedError('Broken pipe.'); } } },
    { name: 'the merge', driver: { mergePR: async () => { throw new ForgeRateLimitedError('Broken pipe.'); } } },
  ])('passes on an error thrown by $name', async ({ name: _name, ...scenario }) => {
    await expect(run(scenario)).rejects.toThrow('Broken pipe.');
  });
});
