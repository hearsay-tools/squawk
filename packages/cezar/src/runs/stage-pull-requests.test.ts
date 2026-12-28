import { expect, it, vi } from 'vitest';
import { taskStage } from '@open-mercato/cezar-contract/run-predicates';
import { makePrWait, WAIT_PHASE } from '@open-mercato/cezar-contract/wait-factories.testkit';
import { boundaryOrderFixture } from '../workflows/run/boundary-order.testkit.ts';
import { seedWaits } from './run-store.testkit.ts';
import { RunStore } from './store.ts';
import { CiProgressRegistry } from '../ci-wait/progress.ts';

const remote = { owner: 'acme', repo: 'repo', host: 'github.com' };
const created = { number: 12, source: 'created' as const };
const a = 'a'.repeat(40);
const b = 'b'.repeat(40);
function fixture() {
  const { store, run, root, context } = boundaryOrderFixture();
  store.repoScope.setRepoHandle({ owner: remote.owner, name: remote.repo });
  store.updateRun(run.id, { pullRequests: [created], worktreePath: root });
  const stage = () => taskStage(store.getRun(run.id)!);
  const read = (checks: 'passing' | 'pending' | 'failing' | null, at: number) => store.stagePrs.observe(run.id, remote, 12, { checks, at });
  const wait = makePrWait({ registeredAt: new Date(10).toISOString() });
  return { store, run, context, wait, stage, read };
}

it('keeps the observation when a number gains a URL and does not share it with a foreign PR', () => {
  const { store, run, wait, stage, read } = fixture();
  read('passing', 11);
  store.updateRun(run.id, { pullRequests: [{ ...created, url: wait.prUrl }] });
  expect(stage()).toBe('deliver');
  expect(Object.keys(run.stageHistory!.prs!)).toEqual([wait.prUrl]);
  store.updateRun(run.id, { pullRequests: [{ ...created, url: wait.prUrl.replace('acme', 'foreign') }] });
  expect(stage()).toBe('verify');
});

it('keeps an equal read as an in-memory fence but emits no run write or summary', () => {
  const { store, stage, read } = fixture();
  read('passing', 20);
  const changed = vi.fn();
  store.lifecycle.subscribe({ 'run.updated': changed });
  read('passing', 40);
  read('failing', 30);
  expect(stage()).toBe('deliver');
  expect(changed).not.toHaveBeenCalled();
});

it('uses a stored result immediately, ignores older waits and keeps a merge through restart', () => {
  const { store, run, context, wait, stage, read } = fixture();
  function settle(outcome: 'passed' | 'failed' | 'merged', at: number) {
    const result = { outcome, observedAt: new Date(at).toISOString(), headSha: a, checks: [], totalChecks: 1, truncated: false };
    seedWaits(store, run.id, { lastWaits: [makePrWait({ registeredAt: wait.registeredAt, phase: WAIT_PHASE.delivered, result })] });
  }
  settle('passed', 15);
  expect(stage()).toBe('deliver');
  read('pending', 40);
  settle('passed', 25);
  expect(stage()).toBe('verify');
  settle('merged', 50);
  expect(stage()).toBe('deliver');
  store.persistence.flush();
  const reopened = RunStore.open(context.dataDir);
  try {
    expect(taskStage(reopened.getRun(run.id)!)).toBe('deliver');
    reopened.stagePrs.observe(run.id, remote, 12, { checks: 'failing', at: 60 });
    expect(reopened.getRun(run.id)?.stageHistory).toEqual(run.stageHistory);
  } finally { reopened.close(); }
});

it('invalidates old passes at a push; a null answer needs status and checks on the same head', () => {
  const { store, run, wait, stage, read } = fixture();
  seedWaits(store, run.id, { waits: [wait] });
  read('passing', 20);
  store.stagePrs.pushed(run.id, remote, [12], 30);
  expect(stage()).toBe('verify');
  read('passing', 29);
  expect(stage()).toBe('verify');
  read(null, 35);
  expect(stage()).toBe('verify');
  store.stagePrs.observe(run.id, remote, 12, { at: 40, state: 'open', headSha: b });
  expect(stage()).toBe('verify');
  read(null, 41);
  expect(stage()).toBe('deliver');
});

it('live wait progress beats an older slow read, disarm removes the listener, and errors cannot affect the wait', () => {
  const { store, run, wait, stage, read } = fixture();
  seedWaits(store, run.id, { waits: [wait] });
  const progress = new CiProgressRegistry();
  const lifetime = new AbortController();
  store.stagePrs.follow(progress, run.id, wait, lifetime.signal);
  progress.publish(wait.id, [], { at: 20, headSha: a });
  expect(stage()).toBe('deliver');
  read('failing', 19);
  expect(stage()).toBe('deliver');
  const observe = vi.spyOn(store.stagePrs, 'observe').mockImplementation(() => { throw new Error('disk full'); });
  progress.publish(wait.id, [], { at: 21, headSha: a });
  lifetime.abort();
  progress.publish(wait.id, [], { at: 22, headSha: a });
  expect(observe).toHaveBeenCalledTimes(1);
});

it('a newer head from a wait invalidates a pass; late checks for the old head do not restore it', () => {
  const { store, run, wait, stage, read } = fixture();
  seedWaits(store, run.id, { waits: [wait] });
  read('passing', 20);
  const newer = makePrWait({ headSha: b, registeredAt: new Date(30).toISOString() });
  seedWaits(store, run.id, { waits: [wait, newer] });
  expect(stage()).toBe('verify');
  const result = { outcome: 'passed' as const, observedAt: new Date(40).toISOString(), headSha: a, checks: [], totalChecks: 1, truncated: false };
  seedWaits(store, run.id, { waits: [newer], lastWaits: [{ ...wait, phase: WAIT_PHASE.delivered, result }] });
  expect(stage()).toBe('verify');
  read('passing', 50);
  expect(stage()).toBe('deliver');
});

it.each(['refresh', 'live wait', 'stored wait'])('keeps an equal newer %s across a wait fold and rejects every older writer', writer => {
  const { store, run, stage, wait, read } = fixture();
  const settle = (outcome: 'passed' | 'failed', at: number) => {
    const result = { outcome, observedAt: new Date(at).toISOString(), headSha: a, checks: [], totalChecks: 1, truncated: false };
    seedWaits(store, run.id, { lastWaits: [{ ...wait, phase: WAIT_PHASE.delivered, result }] });
  };
  settle('passed', 20);
  const live = (checks: 'passing' | 'failing', at: number) => store.stagePrs.observe(run.id, remote, 12, { checks, at, headSha: a, state: 'open' });
  if (writer === 'refresh') read('passing', 40);
  else if (writer === 'live wait') live('passing', 40);
  else settle('passed', 40);
  seedWaits(store, run.id, { waits: [wait] });
  settle('failed', 30);
  expect(stage(), 'older wait result').toBe('deliver');
  const changed = vi.fn();
  store.lifecycle.subscribe({ 'run.updated': changed });
  read('failing', 31);
  live('failing', 32);
  store.stagePrs.pushed(run.id, remote, [12], 33);
  expect(stage()).toBe('deliver');
  expect(changed).not.toHaveBeenCalled();
});

it('a push on a merged pull request sends no frame', () => {
  const { store, run } = fixture();
  store.stagePrs.observe(run.id, remote, 12, { state: 'merged', at: 20 });
  const changed = vi.fn();
  store.lifecycle.subscribe({ 'run.updated': changed });
  store.stagePrs.pushed(run.id, remote, [12], 30);
  expect(changed).not.toHaveBeenCalled();
});

it('takes pending and failing from partial waits, but only full reads can declare a pass', () => {
  const { store, run, stage, wait, read } = fixture();
  const scoped = { ...wait, checks: 'required' as const };
  const counts = { total: 1, passed: 1, failed: 0, pending: 0, cancelled: 0, skipped: 0 };
  function summary(at: number, checks: typeof counts) {
    const lastObservationSummary = {
      state: 'OPEN' as const, isDraft: false, headSha: a, baseRefName: 'main', reviewDecision: 'NONE' as const,
      unresolvedThreads: 0, outdatedThreads: 0, answeredThreads: 0, isInMergeQueue: false, autoMergeEnabled: false,
      observedAt: new Date(at).toISOString(), checks,
    };
    seedWaits(store, run.id, { waits: [{ ...scoped, lastObservationSummary }] });
  }
  summary(20, counts);
  expect(stage(), 'required-only success is not a PR-wide pass').toBe('verify');
  read('passing', 30);
  expect(stage()).toBe('deliver');
  summary(40, { ...counts, passed: 0, pending: 1 });
  expect(stage()).toBe('verify');
  const result = { outcome: 'passed' as const, observedAt: new Date(50).toISOString(), headSha: a, checks: [], totalChecks: 1, truncated: false };
  seedWaits(store, run.id, { lastWaits: [{ ...scoped, phase: WAIT_PHASE.delivered, result }] });
  expect(stage(), 'a scoped settlement cannot overwrite full progress').toBe('verify');
  read('passing', 60);
  summary(70, { ...counts, passed: 0, failed: 1 });
  expect(stage()).toBe('verify');
});
