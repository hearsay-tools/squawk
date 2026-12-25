import { describe, expect, it } from 'vitest';
import type { GithubPrCheck } from '@hearsay-tools/squawk/plugin/contract/github';
import { parseChecksObservation, type GithubCheck } from './ci-wait/github.ts';
import { checksPage, checkTuple } from './ci-wait/github-wire.testkit.ts';
import { checkVerdict, type CheckVerdict } from './github-check-verdict.ts';
import { normalizeMergeState } from './github-merge-state.ts';

/** hearsay-tools/squawk#5864: the merge state and the PR wait translate one verdict per GitHub check state. */
type RollupCheck = { state?: string; status?: string; conclusion?: string };

function mergeState(check: RollupCheck): GithubPrCheck['state'] {
  const pr = {
    number: 12, title: 'PR', url: 'https://github.com/org/repo/pull/12', state: 'OPEN', headRefName: 'fix', baseRefName: 'main',
    headRefOid: 'a'.repeat(40), statusCheckRollup: [{ name: 'build', ...check }],
  };
  return normalizeMergeState(pr, {}, { readable: true, requiredChecks: ['build'] }).checks[0]!.state;
}

function waitBucket(check: Parameters<typeof checkTuple>[0]): GithubCheck['bucket'] {
  return parseChecksObservation(JSON.stringify(checksPage({ contexts: [checkTuple(check)] }))).checks[0]!.bucket;
}

describe('a GitHub check state', () => {
  it.each<[string, CheckVerdict, GithubPrCheck['state'], GithubCheck['bucket']]>([
    ['SUCCESS', 'passed', 'passing', 'pass'],
    ['SKIPPED', 'skipped', 'passing', 'skipping'],
    ['NEUTRAL', 'skipped', 'passing', 'skipping'],
    ['FAILURE', 'failed', 'failing', 'fail'],
    ['ERROR', 'failed', 'failing', 'fail'],
    ['TIMED_OUT', 'failed', 'failing', 'fail'],
    ['ACTION_REQUIRED', 'failed', 'failing', 'fail'],
    ['STARTUP_FAILURE', 'failed', 'failing', 'fail'],
    ['CANCELLED', 'cancelled', 'failing', 'cancel'],
    ['PENDING', 'pending', 'pending', 'pending'],
    ['IN_PROGRESS', 'pending', 'pending', 'pending'],
    ['QUEUED', 'pending', 'pending', 'pending'],
    ['EXPECTED', 'pending', 'pending', 'pending'],
    ['WAITING', 'pending', 'pending', 'pending'],
    ['REQUESTED', 'pending', 'pending', 'pending'],
    ['STALE', 'unknown', 'unknown', 'pending'],
    ['A_NEW_GITHUB_STATE', 'unknown', 'unknown', 'pending'],
    ['', 'unknown', 'unknown', 'pending'],
  ])('%j is %s: merge state %s, PR wait %s', (state, verdict, merge, wait) => {
    expect(checkVerdict(state)).toBe(verdict);
    expect(mergeState({ status: state })).toBe(merge);
    expect(waitBucket({ status: state, conclusion: '' })).toBe(wait);
  });

  it('takes the conclusion, then the state, then the status in the merge state, in any case', () => {
    expect(mergeState({ conclusion: 'FAILURE', state: 'SUCCESS', status: 'QUEUED' })).toBe('failing');
    expect(mergeState({ conclusion: '', state: 'SUCCESS', status: 'QUEUED' })).toBe('passing');
    expect(mergeState({ conclusion: 'startup_failure' })).toBe('failing');
  });

  it('takes the conclusion of a check run, then its status, in the PR wait, in upper case only', () => {
    expect(waitBucket({ status: 'IN_PROGRESS', conclusion: 'FAILURE' })).toBe('fail');
    expect(waitBucket({ type: 's', status: 'SUCCESS', conclusion: 'FAILURE' })).toBe('pass');
    expect(waitBucket({ conclusion: 'success' })).toBe('pending');
  });
});
