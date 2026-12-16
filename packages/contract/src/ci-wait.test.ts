import { describe, expect, it } from 'vitest';
import { formatPrWatchSnapshotFacts, formatPrWatchSummaryFacts, type PrWatchSummary } from './ci-wait.ts';

const SUMMARY: PrWatchSummary = {
  state: 'OPEN',
  isDraft: false,
  headSha: 'a'.repeat(40),
  baseRefName: 'main',
  reviewDecision: 'NONE',
  unresolvedThreads: 0,
  outdatedThreads: 0,
  answeredThreads: 0,
  isInMergeQueue: false,
  autoMergeEnabled: false,
  observedAt: new Date(0).toISOString(),
};

describe('formatPrWatchSummaryFacts', () => {
  it('returns no facts for a quiet or missing summary', () => {
    expect(formatPrWatchSummaryFacts(undefined)).toEqual([]);
    expect(formatPrWatchSummaryFacts(SUMMARY)).toEqual([]);
  });

  it('names the queue, the checks, the review decision and the threads in that order', () => {
    expect(formatPrWatchSummaryFacts({
      ...SUMMARY, isInMergeQueue: true, reviewDecision: 'APPROVED', unresolvedThreads: 2, answeredThreads: 1,
      checks: { total: 4, passed: 3, failed: 0, pending: 1, skipped: 0, cancelled: 0 },
    })).toEqual(['In merge queue', '3/4 checks', 'Approved', '2 unresolved', '1 answered']);
  });

  it('names auto-merge only when the PR is not in the queue', () => {
    expect(formatPrWatchSummaryFacts({ ...SUMMARY, autoMergeEnabled: true })).toEqual(['Auto-merge armed']);
    expect(formatPrWatchSummaryFacts({ ...SUMMARY, autoMergeEnabled: true, isInMergeQueue: true })).toEqual(['In merge queue']);
  });

  it('leaves the checks out when asked to', () => {
    const checks = { total: 2, passed: 2, failed: 0, pending: 0, skipped: 0, cancelled: 0 };
    expect(formatPrWatchSummaryFacts({ ...SUMMARY, checks })).toEqual(['2/2 checks passed']);
    expect(formatPrWatchSummaryFacts({ ...SUMMARY, checks }, { includeChecks: false })).toEqual([]);
  });
});

describe('formatPrWatchSnapshotFacts', () => {
  it.each([
    [{ pass: 1, fail: 2, pending: 0, skipping: 0, cancel: 1 }, '1/4 checks (2 failing, 1 cancelled)'],
    [{ pass: 3, fail: 0, pending: 1, skipping: 0, cancel: 0 }, '3/4 checks'],
    [{ pass: 4, fail: 0, pending: 0, skipping: 3, cancel: 0 }, '4/4 checks passed'],
  ])('words the check counts %j as %s', (counts, text) => {
    expect(formatPrWatchSnapshotFacts({ counts })).toEqual([text]);
  });

  it('states no check fact when no check is active', () => {
    expect(formatPrWatchSnapshotFacts({ counts: { pass: 0, fail: 0, pending: 0, skipping: 2, cancel: 0 } })).toEqual([]);
  });
});
