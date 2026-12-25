// real-clock: fixed ISO check-run start times compared as strings; no clock read.
import { describe, expect, it } from 'vitest';
import type { GithubMergeRequirements } from './github-merge-requirements.ts';
import { normalizeMergeState } from './github-merge-state.ts';

/** An open, approved, clean pull request as `gh pr view --json …` returns it. */
const readyPr = {
  number: 128,
  title: 'Ready PR',
  url: 'https://github.com/acme/demo/pull/128',
  state: 'OPEN',
  isDraft: false,
  headRefName: 'feat/ready',
  baseRefName: 'main',
  headRefOid: '0123456789abcdef0123456789abcdef01234567',
  mergeable: 'MERGEABLE',
  mergeStateStatus: 'CLEAN',
  reviewDecision: 'APPROVED',
  statusCheckRollup: [{ __typename: 'CheckRun', name: 'test', status: 'COMPLETED', conclusion: 'SUCCESS' }],
};
/** `gh api repos/<owner>/<repo>` for a viewer with push access. */
const allMethodsPolicy = {
  allow_merge_commit: true,
  allow_squash_merge: true,
  allow_rebase_merge: true,
  merge_commit_title: 'MERGE_MESSAGE',
  squash_merge_commit_title: 'COMMIT_OR_PR_TITLE',
};
const readableRules: GithubMergeRequirements = {
  readable: true,
  requiredChecks: ['test'],
  requiredApprovingReviews: 1,
  requiresThreadResolution: true,
  unresolvedThreads: 0,
  allowedMergeMethods: ['merge', 'squash', 'rebase'],
};
const unreadableRules: GithubMergeRequirements = { readable: false, requiredChecks: [] };

function verdict(pr: object, rules: GithubMergeRequirements = readableRules, policy: object = allMethodsPolicy) {
  const { state, mergeable, eligibility, blockers, canMerge, canOverride } = normalizeMergeState(pr, policy, rules);
  return { state, mergeable, eligibility, blockers, canMerge, canOverride };
}

describe('normalizeMergeState', () => {
  const open = { state: 'open', mergeable: 'mergeable' } as const;
  const ready = { ...open, eligibility: 'ready', blockers: [], canMerge: true, canOverride: false } as const;
  const blocked = (code: string, message: string, canOverride = true) =>
    ({ ...open, eligibility: 'blocked', blockers: [{ code, message }], canMerge: false, canOverride });
  const rulesUnknown = {
    ...open,
    eligibility: 'unknown',
    blockers: [{ code: 'rules-unknown', message: 'GitHub could not confirm review and branch-protection requirements.' }],
    canMerge: false,
    canOverride: true,
  };
  const pending = {
    ...open,
    eligibility: 'pending',
    blockers: [{ code: 'pending', message: 'Checks or GitHub mergeability are still pending.' }],
    canMerge: false,
    canOverride: true,
  };
  const unconfirmed = (mergeable: 'mergeable' | 'unknown' = 'mergeable', canOverride = true) => ({
    state: 'open',
    mergeable,
    eligibility: 'unknown',
    blockers: [{ code: 'unknown', message: 'GitHub could not confirm every merge requirement.' }],
    canMerge: false,
    canOverride,
  });
  const failingCheck = { __typename: 'CheckRun', name: 'test', status: 'COMPLETED', conclusion: 'FAILURE' };
  const runningCheck = { __typename: 'CheckRun', name: 'test', status: 'IN_PROGRESS', conclusion: '' };

  it.each([
    ['a clean pull request is ready', readyPr, readableRules, ready],
    ['GitHub reports pre-receive hooks', { ...readyPr, mergeStateStatus: 'HAS_HOOKS' }, readableRules, ready],
    ['a merged pull request is terminal', { ...readyPr, state: 'MERGED', mergedAt: '2026-11-01T10:00:00Z' }, readableRules, {
      ...open, state: 'merged', eligibility: 'terminal',
      blockers: [{ code: 'terminal', message: 'This pull request is merged.' }], canMerge: false, canOverride: false,
    }],
    ['a closed pull request is terminal', { ...readyPr, state: 'CLOSED' }, readableRules, {
      ...open, state: 'closed', eligibility: 'terminal',
      blockers: [{ code: 'terminal', message: 'This pull request is closed.' }], canMerge: false, canOverride: false,
    }],
    ['a draft is blocked', { ...readyPr, isDraft: true, mergeStateStatus: 'DRAFT' }, readableRules,
      blocked('draft', 'Mark the pull request ready for review before merging.', false)],
    ['a conflicting pull request is blocked', { ...readyPr, mergeable: 'CONFLICTING', mergeStateStatus: 'DIRTY' }, readableRules, {
      ...blocked('conflicts', 'Conflicts must be resolved before merging.', false), mergeable: 'conflicting',
    }],
    ['a failing check blocks', { ...readyPr, mergeStateStatus: 'BLOCKED', statusCheckRollup: [failingCheck] }, readableRules,
      blocked('checks-failing', 'Failing checks: test.')],
    ['a required check that failed to start blocks as a failing check',
      { ...readyPr, mergeStateStatus: 'BLOCKED', statusCheckRollup: [{ ...failingCheck, conclusion: 'STARTUP_FAILURE' }] }, readableRules,
      blocked('checks-failing', 'Failing checks: test.')],
    ['requested changes block', { ...readyPr, mergeStateStatus: 'BLOCKED', reviewDecision: 'CHANGES_REQUESTED' }, readableRules,
      blocked('reviews', 'Changes were requested.')],
    ['a missing required review blocks', { ...readyPr, mergeStateStatus: 'BLOCKED', reviewDecision: 'REVIEW_REQUIRED' }, readableRules,
      blocked('reviews', 'A required review is missing.')],
    ['unresolved required threads block', { ...readyPr, mergeStateStatus: 'BLOCKED' }, { ...readableRules, unresolvedThreads: 2 },
      blocked('review-threads', 'Required review threads must be resolved before merging.')],
    ['unreadable branch rules are unconfirmed', readyPr, unreadableRules, rulesUnknown],
    ['an unreadable thread count is unconfirmed', readyPr, { ...readableRules, unresolvedThreads: null }, rulesUnknown],
    ['a required check with an unknown outcome is unconfirmed',
      { ...readyPr, statusCheckRollup: [{ ...failingCheck, conclusion: 'STALE' }] }, readableRules, rulesUnknown],
    ['a running check is pending', { ...readyPr, mergeStateStatus: 'BLOCKED', statusCheckRollup: [runningCheck] }, readableRules, pending],
    ['a required check GitHub has not reported is pending', readyPr, { ...readableRules, requiredChecks: ['test', 'lint'] }, pending],
    ['an unstable merge state is pending',{ ...readyPr, mergeStateStatus: 'UNSTABLE' }, readableRules, pending],
    ['a blocked merge state is unconfirmed', { ...readyPr, mergeStateStatus: 'BLOCKED' }, readableRules, unconfirmed()],
    ['a clean status is not trusted while mergeability is computed', { ...readyPr, mergeable: 'UNKNOWN' }, readableRules,
      unconfirmed('unknown')],
    ['GitHub has not computed the merge state yet', { ...readyPr, mergeable: 'UNKNOWN', mergeStateStatus: 'UNKNOWN' }, readableRules,
      unconfirmed('unknown')],
    ['a malformed state without a merge state status is unconfirmed', { ...readyPr, mergeStateStatus: null }, readableRules,
      unconfirmed()],
    ['branch rules that allow no enabled method are unconfirmed', readyPr, { ...readableRules, allowedMergeMethods: [] },
      unconfirmed('mergeable', false)],
  ])('%s', (_name, pr, rules, expected) => {
    expect(verdict(pr, rules)).toEqual(expected);
  });

  it.each([
    ['SUCCESS', 'passing'], ['NEUTRAL', 'passing'], ['SKIPPED', 'passing'],
    ['FAILURE', 'failing'], ['TIMED_OUT', 'failing'], ['ACTION_REQUIRED', 'failing'], ['CANCELLED', 'failing'],
    ['STARTUP_FAILURE', 'failing'], ['STALE', 'unknown'],
  ])('shows a completed check run with conclusion %s as %s', (conclusion, state) => {
    const pr = { ...readyPr, statusCheckRollup: [{ __typename: 'CheckRun', name: 'test', status: 'COMPLETED', conclusion }] };
    expect(normalizeMergeState(pr, allMethodsPolicy, readableRules).checks).toEqual([{ name: 'test', state, required: true }]);
  });

  it.each(['IN_PROGRESS', 'QUEUED', 'WAITING', 'REQUESTED', 'PENDING'])(
    'shows a check run with status %s as pending',
    (status) => {
      const pr = { ...readyPr, statusCheckRollup: [{ __typename: 'CheckRun', name: 'test', status, conclusion: '' }] };
      expect(normalizeMergeState(pr, allMethodsPolicy, readableRules).checks)
        .toEqual([{ name: 'test', state: 'pending', required: true }]);
    },
  );

  it.each([
    ['SUCCESS', 'passing'], ['FAILURE', 'failing'], ['ERROR', 'failing'], ['PENDING', 'pending'], ['EXPECTED', 'pending'],
  ])('shows a commit status with state %s as %s', (status, state) => {
    const pr = { ...readyPr, statusCheckRollup: [{ __typename: 'StatusContext', context: 'test', state: status }] };
    expect(normalizeMergeState(pr, allMethodsPolicy, readableRules).checks).toEqual([{ name: 'test', state, required: true }]);
  });

  it('lists reported checks with web links only, then required checks GitHub has not reported', () => {
    const pr = {
      ...readyPr,
      statusCheckRollup: [
        { __typename: 'CheckRun', name: 'test', status: 'COMPLETED', conclusion: 'SUCCESS', detailsUrl: 'https://ci.example/1' },
        { __typename: 'StatusContext', context: 'ci/jenkins', state: 'SUCCESS', targetUrl: 'http://jenkins.local/2' },
        { __typename: 'StatusContext', context: 'deploy', state: 'SUCCESS', targetUrl: 'javascript:alert(1)' },
      ],
    };
    expect(normalizeMergeState(pr, allMethodsPolicy, { ...readableRules, requiredChecks: ['test', 'lint'] }).checks).toEqual([
      { name: 'test', state: 'passing', required: true, url: 'https://ci.example/1' },
      { name: 'ci/jenkins', state: 'passing', required: false, url: 'http://jenkins.local/2' },
      { name: 'deploy', state: 'passing', required: false },
      { name: 'lint', state: 'pending', required: true },
    ]);
  });

  it('drops a cancelled run that a later run of the same check and workflow replaced, and keeps a lone cancel failing', () => {
    const run = (conclusion: string, startedAt: string, workflowName = 'Review signal') =>
      ({ __typename: 'CheckRun', name: 'signal', workflowName, status: 'COMPLETED', conclusion, startedAt });
    const checksOf = (rollup: object[]) =>
      normalizeMergeState({ ...readyPr, statusCheckRollup: [...readyPr.statusCheckRollup, ...rollup] }, allMethodsPolicy, readableRules).checks
        .filter((check) => check.name === 'signal').map((check) => check.state);
    expect(checksOf([run('CANCELLED', '2026-12-12T09:00:00Z'), run('SUCCESS', '2026-12-12T09:01:00Z')])).toEqual(['passing']);
    expect(checksOf([run('CANCELLED', '2026-12-12T09:00:00Z')])).toEqual(['failing']);
    // A later cancel is not replaced by an earlier pass, and another workflow's run replaces nothing.
    expect(checksOf([run('SUCCESS', '2026-12-12T09:00:00Z'), run('CANCELLED', '2026-12-12T09:01:00Z')])).toEqual(['passing', 'failing']);
    expect(checksOf([run('CANCELLED', '2026-12-12T09:00:00Z'), run('SUCCESS', '2026-12-12T09:01:00Z', 'Other')])).toEqual(['failing', 'passing']);
    // Without a workflow name on both runs nothing says they are the same check.
    const unnamed = (conclusion: string, startedAt: string) => ({ ...run(conclusion, startedAt), workflowName: undefined });
    expect(checksOf([unnamed('CANCELLED', '2026-12-12T09:00:00Z'), unnamed('SUCCESS', '2026-12-12T09:01:00Z')])).toEqual(['failing', 'passing']);
  });

  it('drops a cancelled rollup run that a run the rollup omits replaced, so the pull request can merge', () => {
    const cancelled = { __typename: 'CheckRun', name: 'signal', workflowName: 'Review signal', status: 'COMPLETED', conclusion: 'CANCELLED', startedAt: '2026-12-12T09:00:00Z' };
    const pr = { ...readyPr, statusCheckRollup: [...readyPr.statusCheckRollup, cancelled] };
    const replacement = { name: 'signal', workflow: 'Review signal', startedAt: '2026-12-12T09:01:00Z', cancelled: false, status: 'COMPLETED', conclusion: 'SUCCESS', link: 'https://ci.example/2' };
    const alone = normalizeMergeState(pr, allMethodsPolicy, readableRules);
    expect(alone.canMerge).toBe(false);
    expect(alone.blockers).toEqual([{ code: 'checks-failing', message: 'Failing checks: signal.' }]);
    const joined = normalizeMergeState(pr, allMethodsPolicy, readableRules, [replacement]);
    expect(joined.checks).toEqual([
      { name: 'test', state: 'passing', required: true },
      { name: 'signal', state: 'passing', required: false, url: 'https://ci.example/2' },
    ]);
    expect(joined).toMatchObject({ eligibility: 'ready', canMerge: true, blockers: [] });
    // A replacement that was cancelled too, or began earlier, replaces nothing.
    expect(normalizeMergeState(pr, allMethodsPolicy, readableRules, [{ ...replacement, cancelled: true }]).canMerge).toBe(false);
    expect(normalizeMergeState(pr, allMethodsPolicy, readableRules, [{ ...replacement, startedAt: '2026-12-12T08:59:00Z' }]).canMerge).toBe(false);
  });

  it('keeps a required check whose only rollup run was cancelled: the replacing run decides its state', () => {
    const cancelled = { __typename: 'CheckRun', name: 'test', workflowName: 'CI', status: 'COMPLETED', conclusion: 'CANCELLED', startedAt: '2026-12-12T09:00:00Z' };
    const pr = { ...readyPr, statusCheckRollup: [cancelled] };
    const run = (status: string, conclusion: string) =>
      ({ name: 'test', workflow: 'CI', startedAt: '2026-12-12T09:01:00Z', cancelled: false, status, conclusion, link: '' });
    expect(normalizeMergeState(pr, allMethodsPolicy, readableRules, [run('COMPLETED', 'SUCCESS')]))
      .toMatchObject({ checks: [{ name: 'test', state: 'passing', required: true }], canMerge: true });
    expect(normalizeMergeState(pr, allMethodsPolicy, readableRules, [run('IN_PROGRESS', '')]))
      .toMatchObject({ checks: [{ name: 'test', state: 'pending', required: true }], canMerge: false });
    expect(normalizeMergeState(pr, allMethodsPolicy, readableRules, [run('COMPLETED', 'FAILURE')]).blockers)
      .toEqual([{ code: 'checks-failing', message: 'Failing checks: test.' }]);
  });

  it('names at most five failing checks, then how many more', () => {
    const failing = (name: string) => ({ __typename: 'CheckRun', name, status: 'COMPLETED', conclusion: 'FAILURE' });
    const names = ['a', 'b', 'c', 'd', 'e', 'f', 'g'];
    const pr = { ...readyPr, mergeStateStatus: 'BLOCKED', statusCheckRollup: names.map(failing) };
    expect(normalizeMergeState(pr, allMethodsPolicy, readableRules).blockers)
      .toEqual([{ code: 'checks-failing', message: 'Failing checks: a, b, c, d, e and 2 more.' }]);
    expect(normalizeMergeState({ ...pr, statusCheckRollup: names.slice(0, 5).map(failing) }, allMethodsPolicy, readableRules).blockers)
      .toEqual([{ code: 'checks-failing', message: 'Failing checks: a, b, c, d, e.' }]);
  });

  it('names only the checks of the pass in scope, and says what blocks once optional checks are ignored', () => {
    const optional = { __typename: 'CheckRun', name: 'signal', status: 'COMPLETED', conclusion: 'FAILURE' };
    const pr = { ...readyPr, mergeStateStatus: 'UNSTABLE', statusCheckRollup: [...readyPr.statusCheckRollup, optional] };
    const state = normalizeMergeState(pr, allMethodsPolicy, readableRules);
    expect(state.blockers).toEqual([{ code: 'checks-failing', message: 'Failing checks: signal.' }]);
    expect(state).toMatchObject({ canMerge: false, canMergeWithoutOptionalChecks: true });
    expect(state.blockersWithoutOptionalChecks).toBeUndefined();
    // With unreadable requirements nothing is known optional: the pass without optional checks still refuses, naming the real cause.
    const unreadable = normalizeMergeState({ ...pr, statusCheckRollup: readyPr.statusCheckRollup }, allMethodsPolicy, unreadableRules);
    expect(unreadable.blockers).toEqual([{ code: 'rules-unknown', message: 'GitHub could not confirm review and branch-protection requirements.' }]);
    const refusedToApp = normalizeMergeState({ ...pr, statusCheckRollup: readyPr.statusCheckRollup }, allMethodsPolicy, { ...unreadableRules, missingPermission: 'administration (read)' });
    expect(refusedToApp.blockers).toEqual([{ code: 'rules-unknown', message: 'GitHub could not confirm the branch protection: the GitHub App of the Cockpit login needs the permission administration (read).' }]);
    expect(unreadable.canMergeWithoutOptionalChecks).toBeUndefined();
    expect(unreadable.blockersWithoutOptionalChecks).toEqual(unreadable.blockers);
    const failingUnreadable = normalizeMergeState(pr, allMethodsPolicy, unreadableRules);
    expect(failingUnreadable.canMergeWithoutOptionalChecks).toBeUndefined();
    expect(failingUnreadable.blockersWithoutOptionalChecks).toEqual([{ code: 'checks-failing', message: 'Failing checks: signal. GitHub could not confirm which checks are required.' }]);
  });

  it('gives a malformed rollup entry without a name or context a placeholder name', () => {
    const pr = { ...readyPr, statusCheckRollup: [{ status: 'COMPLETED', conclusion: 'SUCCESS' }] };
    expect(normalizeMergeState(pr, allMethodsPolicy, { ...readableRules, requiredChecks: [] }).checks)
      .toEqual([{ name: 'Check', state: 'passing', required: false }]);
  });

  it('does not know which checks are required when branch rules are unreadable', () => {
    expect(normalizeMergeState(readyPr, allMethodsPolicy, unreadableRules).checks)
      .toEqual([{ name: 'test', state: 'passing', required: null }]);
    expect(normalizeMergeState({ ...readyPr, statusCheckRollup: null }, allMethodsPolicy, unreadableRules).checks).toEqual([]);
  });

  it.each([
    ['prefers squash when the repository sets a squash title', allMethodsPolicy, readableRules,
      { methods: ['squash', 'merge', 'rebase'], defaultMethod: 'squash' }],
    ['prefers a merge commit when only its title is set',
      { ...allMethodsPolicy, squash_merge_commit_title: null }, readableRules,
      { methods: ['squash', 'merge', 'rebase'], defaultMethod: 'merge' }],
    ['ignores the squash title when squash is disabled',
      { ...allMethodsPolicy, allow_squash_merge: false, merge_commit_title: null }, readableRules,
      { methods: ['merge', 'rebase'], defaultMethod: 'merge' }],
    ['ignores the merge title when branch rules forbid merge commits',
      { ...allMethodsPolicy, squash_merge_commit_title: null }, { ...readableRules, allowedMergeMethods: ['rebase', 'squash'] } satisfies GithubMergeRequirements,
      { methods: ['squash', 'rebase'], defaultMethod: 'squash' }],
    ['falls back to the first offered method without titles',
      { allow_merge_commit: false, allow_squash_merge: false, allow_rebase_merge: true }, readableRules,
      { methods: ['rebase'], defaultMethod: 'rebase' }],
    ['offers no method to a viewer GitHub hides the merge settings from', {}, readableRules,
      { methods: [], defaultMethod: null }],
    ['offers every enabled method when branch rules are unreadable',
      { ...allMethodsPolicy, merge_commit_title: null, squash_merge_commit_title: null }, unreadableRules,
      { methods: ['squash', 'merge', 'rebase'], defaultMethod: 'squash' }],
  ])('%s', (_name, policy, rules, expected) => {
    const { methods, defaultMethod } = normalizeMergeState(readyPr, policy, rules);
    expect({ methods, defaultMethod }).toEqual(expected);
  });

  it('exposes merge-queue and auto-merge state flags only when true', () => {
    const plain = normalizeMergeState(readyPr, allMethodsPolicy, readableRules);
    expect(plain.requiresMergeQueue).toBeUndefined();
    expect(plain.isInMergeQueue).toBeUndefined();
    expect(plain.autoMergeEnabled).toBeUndefined();
    expect(plain.autoMergeAllowed).toBeUndefined();

    const queued = normalizeMergeState(
      { ...readyPr, autoMergeRequest: { enabledAt: null } },
      { ...allMethodsPolicy, allow_auto_merge: true },
      { ...readableRules, requiresMergeQueue: true, isInMergeQueue: true },
    );
    expect(queued).toMatchObject({
      requiresMergeQueue: true,
      isInMergeQueue: true,
      autoMergeEnabled: true,
      autoMergeAllowed: true,
    });

    const directQueue = normalizeMergeState(
      { ...readyPr, isInMergeQueue: true, autoMergeRequest: null },
      allMethodsPolicy,
      readableRules,
    );
    expect(directQueue.isInMergeQueue).toBe(true);
    expect(directQueue.autoMergeEnabled).toBeUndefined();
  });

  it('evaluates merge-queue eligibility for BEHIND/BLOCKED PRs and marks unknown/torn queue reads safely', () => {
    const queueRules: GithubMergeRequirements = { ...readableRules, requiresMergeQueue: true };
    for (const status of ['BEHIND', 'BLOCKED'] as const) {
      const candidate = { ...readyPr, mergeStateStatus: status };
      expect(normalizeMergeState(candidate, allMethodsPolicy, queueRules)).toMatchObject({ canMerge: false, canEnqueue: true });
      const nonQueue = normalizeMergeState(candidate, allMethodsPolicy, readableRules);
      expect(nonQueue.canMerge).toBe(false);
      expect(nonQueue.canEnqueue).toBeUndefined();
      const optFail = normalizeMergeState({ ...candidate, statusCheckRollup: [...readyPr.statusCheckRollup, { __typename: 'CheckRun', name: 'opt', status: 'COMPLETED', conclusion: 'FAILURE' }] }, allMethodsPolicy, queueRules);
      expect(optFail).toMatchObject({ canMerge: false, canEnqueueWithoutOptionalChecks: true });
      expect(optFail.canEnqueue).toBeUndefined();
    }
    for (const [blockedPr, r] of [
      [{ ...readyPr, mergeStateStatus: 'BLOCKED', statusCheckRollup: [failingCheck] }, queueRules],
      [{ ...readyPr, mergeStateStatus: 'BEHIND', mergeable: 'CONFLICTING' }, queueRules],
      [{ ...readyPr, mergeStateStatus: 'BLOCKED', reviewDecision: 'REVIEW_REQUIRED' }, queueRules],
      [{ ...readyPr, mergeStateStatus: 'BLOCKED' }, { ...queueRules, unresolvedThreads: 1 }],
    ] as const) {
      const state = normalizeMergeState(blockedPr, allMethodsPolicy, r);
      expect(state.canEnqueue).toBeUndefined();
      expect(state.canEnqueueWithoutOptionalChecks).toBeUndefined();
    }
    const torn = normalizeMergeState(readyPr, allMethodsPolicy, { ...queueRules, isInMergeQueue: true, mergeQueueEvicted: true, queueHeadSha: 'f'.repeat(40) });
    expect(torn).toMatchObject({ requiresMergeQueue: true, queueStateUnknown: true });
    expect(torn.isInMergeQueue).toBeUndefined();
    expect(torn.mergeQueueEvicted).toBeUndefined();
    const unknownQueue = normalizeMergeState(readyPr, allMethodsPolicy, { ...queueRules, queueStateUnknown: true });
    expect(unknownQueue).toMatchObject({ requiresMergeQueue: true, queueStateUnknown: true });
  });

  it.each([
    ['nothing else blocks', {}, { eligibility: 'ready', blockers: [], canMerge: true }],
    ['GitHub reports DRAFT', { mergeStateStatus: 'DRAFT' }, { eligibility: 'ready', blockers: [], canMerge: true }],
    ['a check fails', { statusCheckRollup: [failingCheck] }, { eligibility: 'blocked', blockers: [{ code: 'checks-failing', message: 'Failing checks: test.' }], canMerge: false }],
    ['it conflicts', { mergeable: 'CONFLICTING', mergeStateStatus: 'DIRTY' }, { eligibility: 'blocked', blockers: [{ code: 'conflicts', message: 'Conflicts must be resolved before merging.' }], canMerge: false }],
    ['a review is missing', { reviewDecision: 'REVIEW_REQUIRED', mergeStateStatus: 'BLOCKED' }, { eligibility: 'blocked', blockers: [{ code: 'reviews', message: 'A required review is missing.' }], canMerge: false }],
  ])('a draft stays blocked and tells what is left once ready: %s', (_name, overrides, whenReady) => {
    const state = normalizeMergeState({ ...readyPr, isDraft: true, ...overrides }, allMethodsPolicy, readableRules);
    expect(state).toMatchObject({ canMerge: false, blockers: [{ code: 'draft' }], whenReady });
  });

  it('reports whenReady for an open draft only', () => {
    expect(normalizeMergeState(readyPr, allMethodsPolicy, readableRules)).not.toHaveProperty('whenReady');
    expect(normalizeMergeState({ ...readyPr, isDraft: true, state: 'CLOSED' }, allMethodsPolicy, readableRules)).not.toHaveProperty('whenReady');
  });
});
