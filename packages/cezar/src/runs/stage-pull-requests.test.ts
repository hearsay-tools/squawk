import { expect, it, vi } from 'vitest';
import { taskStage } from '@open-mercato/cezar-contract/run-predicates';
import { makePrWait, WAIT_PHASE } from '@open-mercato/cezar-contract/wait-factories.testkit';
import { boundaryOrderFixture } from '../workflows/run/boundary-order.testkit.ts';
import { seedRuns, seedWaits } from './run-store.testkit.ts';
import type { StagePr } from './task-stage.ts';
import { RunStore } from './store.ts';
import { CiProgressRegistry } from '../ci-wait/progress.ts';

const remote = { owner: 'acme', repo: 'repo', host: 'github.com' };
const created = { number: 12, source: 'created' as const };
const a = 'a'.repeat(40);
const b = 'b'.repeat(40);
const pass = { name: 'ci', state: 'SUCCESS', bucket: 'pass' as const, link: '' };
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

it('uses live rows immediately, ignores older waits and keeps a merge through restart', () => {
  const { store, run, context, wait, stage, read } = fixture();
  function settle(outcome: 'passed' | 'failed' | 'merged', at: number) {
    const result = { outcome, observedAt: new Date(at).toISOString(), headSha: a, checks: [], totalChecks: 1, truncated: false };
    seedWaits(store, run.id, { lastWaits: [makePrWait({ registeredAt: wait.registeredAt, phase: WAIT_PHASE.delivered, result })] });
  }
  store.stagePrs.observe(run.id, remote, 12, { checks: 'passing', at: 14, headSha: a });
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
  store.stagePrs.observe(run.id, remote, 12, { at: 33, headSha: a });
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
  progress.publish(wait.id, [pass], { at: 20, headSha: a });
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

it.each(['refresh', 'live wait'])('keeps an equal newer %s across a wait fold and rejects every older writer', writer => {
  const { store, run, stage, wait, read } = fixture();
  const settle = (outcome: 'passed' | 'failed', at: number) => {
    const result = { outcome, observedAt: new Date(at).toISOString(), headSha: a, checks: [], totalChecks: 1, truncated: false };
    seedWaits(store, run.id, { lastWaits: [{ ...wait, phase: WAIT_PHASE.delivered, result }] });
  };
  read('passing', 20);
  settle('passed', 20);
  const live = (checks: 'passing' | 'failing', at: number) => store.stagePrs.observe(run.id, remote, 12, { checks, at, headSha: a });
  if (writer === 'refresh') read('passing', 40);
  else live('passing', 40);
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

const counts = { total: 1, passed: 1, failed: 0, pending: 0, cancelled: 0, skipped: 0 };
function watchSummary(headSha: string, at: number, checks = counts) {
  return {
    state: 'OPEN' as const, isDraft: false, headSha, baseRefName: 'main', reviewDecision: 'NONE' as const,
    unresolvedThreads: 0, outdatedThreads: 0, answeredThreads: 0, isInMergeQueue: false, autoMergeEnabled: false,
    observedAt: new Date(at).toISOString(), checks,
  };
}

it('takes checks from live rows, never from a scoped summary or settlement', () => {
  const { store, run, stage, wait, read } = fixture();
  const scoped = { ...wait, checks: 'required' as const };
  function summary(at: number, checks: typeof counts) {
    seedWaits(store, run.id, { waits: [{ ...scoped, lastObservationSummary: watchSummary(a, at, checks) }] });
  }
  summary(20, counts);
  expect(stage(), 'required-only success is not a PR-wide pass').toBe('verify');
  read('passing', 30);
  expect(stage()).toBe('deliver');
  summary(40, { ...counts, passed: 0, pending: 1 });
  expect(stage(), 'a summary does not replace rows').toBe('deliver');
  read('pending', 41);
  expect(stage()).toBe('verify');
  const result = { outcome: 'passed' as const, observedAt: new Date(50).toISOString(), headSha: a, checks: [], totalChecks: 1, truncated: false };
  seedWaits(store, run.id, { lastWaits: [{ ...scoped, phase: WAIT_PHASE.delivered, result }] });
  expect(stage(), 'a scoped settlement cannot overwrite full progress').toBe('verify');
  read('passing', 60);
  summary(70, { ...counts, passed: 0, failed: 1 });
  expect(stage()).toBe('deliver');
  read('failing', 71);
  expect(stage()).toBe('verify');
});

it('adopts the first known head after a refresh or push without redating Deliver or hiding a declaration', () => {
  const { store, run, read, stage } = fixture();
  for (const at of [20, 50]) {
    read('passing', at);
    expect(stage()).toBe('deliver');
    const derived = run.stageHistory?.derived;
    store.updateRun(run.id, { report: { headline: 'Working', stage: 'build', updatedAt: new Date(at).toISOString(), fingerprint: { pullRequests: [], workers: [] } } });
    const headSha = at === 20 ? a : b;
    seedWaits(store, run.id, { waits: [makePrWait({ headSha, registeredAt: new Date(at + 1).toISOString() })] });
    expect(run.stageHistory?.prs?.[12]?.headSha).toBe(headSha);
    expect(run.stageHistory?.derived).toEqual(derived);
    expect(stage()).toBe('build');
    if (at === 20) store.stagePrs.pushed(run.id, remote, [12], 40);
  }
  expect(run.stageHistory?.prs?.[12]?.headAt).toBe(40);
  read('failing', 39);
  expect(stage()).toBe('build');
});

it('empty live rows need an open PR on this head; an explicit complete settlement can pass alone', () => {
  const { store, run, wait, stage } = fixture();
  const progress = new CiProgressRegistry();
  store.stagePrs.follow(progress, run.id, wait, new AbortController().signal);
  progress.publish(wait.id, [], { at: 20, headSha: a });
  expect(stage()).toBe('verify');
  store.stagePrs.observe(run.id, remote, 12, { at: 21, state: 'open' });
  expect(stage()).toBe('deliver');
  const result = { outcome: 'no_checks' as const, observedAt: new Date(35).toISOString(), headSha: b, checks: [], totalChecks: 0, truncated: false };
  const newer = makePrWait({ registeredAt: new Date(30).toISOString(), headSha: b });
  seedWaits(store, run.id, { waits: [newer] });
  expect(stage()).toBe('verify');
  seedWaits(store, run.id, { waits: [], lastWaits: [{ ...newer, phase: WAIT_PHASE.delivered, result }] });
  expect(stage()).toBe('deliver');
  expect(run.stageHistory?.prs?.[12]?.state).toBeUndefined();
});

const inputs = ['status', 'checks', 'live', 'summary', 'settlement', 'registration', 'head_changed', 'push'] as const;
type Input = typeof inputs[number];
function supply(f: ReturnType<typeof fixture>, input: Input, headSha: string, at: number) {
  const { store, run, read } = f;
  const observedAt = new Date(at).toISOString();
  const wait = makePrWait({ headSha, registeredAt: observedAt });
  switch (input) {
    case 'status': return store.stagePrs.observe(run.id, remote, 12, { state: 'open', at });
    case 'checks': return read('passing', at);
    case 'push': return store.stagePrs.pushed(run.id, remote, [12], at);
    case 'live': {
      const progress = new CiProgressRegistry();
      const lifetime = new AbortController();
      store.stagePrs.follow(progress, run.id, wait, lifetime.signal);
      progress.publish(wait.id, [pass], { at, headSha });
      lifetime.abort();
      return;
    }
    case 'registration': return seedWaits(store, run.id, { waits: [wait] });
    case 'summary': return seedWaits(store, run.id, { waits: [{ ...wait, lastObservationSummary: watchSummary(headSha, at) }] });
    default: {
      const outcome = input === 'settlement' ? 'passed' as const : 'head_changed' as const;
      const result = { outcome, observedAt, headSha, checks: [], totalChecks: 1, truncated: false };
      return seedWaits(store, run.id, { lastWaits: [{ ...wait, callerHead: true, phase: WAIT_PHASE.delivered, result }] });
    }
  }
}

function expectNewer(input: Input, headSha: string, state: string | undefined, fact: StagePr | undefined, label: string) {
  const withHead = !['status', 'checks', 'push', 'settlement'].includes(input);
  const reset = input === 'push' || (withHead && headSha === b);
  const lifecycle = input === 'status' || input === 'summary';
  const full = input === 'live' || input === 'checks';
  expect(fact?.state, label).toBe(lifecycle ? 'open' : reset && state === 'open' ? undefined : state);
  expect(fact?.headSha, label).toBe(input === 'push' ? undefined : withHead ? headSha : a);
  expect(fact?.checks, label).toBe(full ? 'passing' : reset ? undefined : 'pending');
}

it.each(inputs)('%s updates only observed facts across lifecycle, head and read order', input => {
  const f = fixture();
  const { store, run } = f;
  for (const state of [undefined, 'open', 'closed', 'merged'] as const) {
    for (const headSha of [a, b]) for (const at of [10, 30]) {
      const prior = { headSha: a, headAt: 20, state, stateAt: 20, checks: 'pending' as const, checksAt: 20 };
      seedWaits(store, run.id, { waits: [], lastWaits: [] });
      store.updateRun(run.id, { stageHistory: { prs: { 12: prior } } });
      supply(f, input, headSha, at);
      const fact = run.stageHistory?.prs?.[12];
      const label = `${state ?? 'unknown'}, ${headSha === a ? 'same' : 'new'} head, t${at}`;
      if (state === 'merged' || at === 10) {
        expect(fact, label).toEqual(prior);
        continue;
      }
      expectNewer(input, headSha, state, fact, label);
    }
  }
});

it('excludes a closed PR until explicit reopen; neither scoped nor complete summaries prove a pass', () => {
  const f = fixture();
  const { store, run, stage, wait } = f;
  store.updateRun(run.id, { diffStat: { files: 1, adds: 1, dels: 0 } });
  store.stagePrs.observe(run.id, remote, 12, { at: 20, state: 'closed', headSha: a });
  supply(f, 'live', a, 30);
  supply(f, 'settlement', a, 40);
  expect(stage()).toBe('build');
  const empty = { ...counts, passed: 0, total: 0 };
  const lastObservationSummary = watchSummary(b, 50, empty);
  seedWaits(store, run.id, { waits: [{ ...wait, lastObservationSummary, checks: 'required' }] });
  expect(stage()).toBe('verify');
  seedWaits(store, run.id, { waits: [{ ...wait, lastObservationSummary, checks: 'all' }] });
  expect(stage()).toBe('verify');
  f.read(null, 60);
  expect(run.stageHistory?.prs?.[12]?.checks).toBeNull();
  expect(stage()).toBe('deliver');
});

function delayedWait() {
  const f = fixture();
  const { store, run, wait } = f;
  seedWaits(store, run.id, { waits: [wait] });
  const progress = new CiProgressRegistry();
  store.stagePrs.follow(progress, run.id, wait, new AbortController().signal);
  function settle(outcome: 'passed' | 'skipped' | 'no_checks', options: { required?: boolean; truncated?: boolean } = {}) {
    const result = {
      outcome, observedAt: new Date(40).toISOString(), headSha: a,
      checks: outcome === 'no_checks' ? [] : progress.read(wait.id)!.checks.map(row => ({
        name: row.name, state: row.bucket === 'cancel' ? 'CANCELLED' : 'SUCCESS', link: '',
      })),
      totalChecks: progress.read(wait.id)!.checks.length, truncated: options.truncated ?? false,
    };
    const checks = options.required ? 'required' as const : 'all' as const;
    seedWaits(store, run.id, { waits: [], lastWaits: [{ ...wait, checks, phase: WAIT_PHASE.delivered, result }] });
  }
  return { ...f, settle, progress };
}

it.each(['push', 'refresh'] as const)('a delayed passing settlement cannot overwrite a newer %s', source => {
  const { store, run, stage, wait, progress, settle, read } = delayedWait();
  progress.publish(wait.id, [pass], { headSha: a, at: 20 });
  expect(stage()).toBe('deliver');
  if (source === 'push') store.stagePrs.pushed(run.id, remote, [12], 30);
  else read('pending', 30);
  const before = run.stageHistory?.derived;
  settle('passed');
  expect(stage()).toBe('verify');
  expect(run.stageHistory?.derived).toEqual(before);
});

it.each(['passed', 'skipped'] as const)('an optional cancellation still counts after a %s wait, replay and restart', outcome => {
  const { store, run, context, stage, wait, progress, settle } = delayedWait();
  const cancel = { ...pass, name: 'signal', state: 'CANCELLED', bucket: 'cancel' as const };
  progress.publish(wait.id, [{ ...pass, required: true }, cancel], { headSha: a, at: 20 });
  expect(stage()).toBe('verify');
  settle(outcome);
  expect(stage()).toBe('verify');
  seedWaits(store, run.id, { waits: [] });
  expect(run.stageHistory?.prs?.[12]?.checksAt).toBe(20);
  store.persistence.flush();
  const reopened = RunStore.open(context.dataDir);
  try { expect(taskStage(reopened.getRun(run.id)!)).toBe('verify'); }
  finally { reopened.close(); }
});

it.each(['empty', 'pending', 'failing', 'passing', 'required', 'truncated', 'push'] as const)(
  'no_checks without a watcher only confirms complete empty reads on the same head: %s', kind => {
    const { store, run, stage, wait, progress, settle, read } = delayedWait();
    progress.publish(wait.id, [], { headSha: a, at: 20 });
    if (kind === 'pending' || kind === 'failing' || kind === 'passing') read(kind, 30);
    if (kind === 'push') store.stagePrs.pushed(run.id, remote, [12], 30);
    const before = run.stageHistory?.prs?.[12];
    settle('no_checks', { required: kind === 'required', truncated: kind === 'truncated' });
    if (kind !== 'empty') expect(run.stageHistory?.prs?.[12]).toEqual(before);
    expect(stage()).toBe(kind === 'empty' || kind === 'passing' ? 'deliver' : 'verify');
  },
);

it('no_checks preserves the empty read time so a delayed newer refresh still wins', () => {
  const { run, wait, progress, settle, stage, read } = delayedWait();
  progress.publish(wait.id, [], { headSha: a, at: 20 });
  settle('no_checks');
  expect(stage()).toBe('deliver');
  expect(run.stageHistory?.prs?.[12]?.checksAt).toBe(20);
  read('pending', 30);
  expect(stage()).toBe('verify');
});

it.each(['closed', 'merged'] as const)('a %s settlement changes lifecycle, not the current head or rows', outcome => {
  const { store, run, wait } = fixture();
  store.stagePrs.observe(run.id, remote, 12, { at: 30, headSha: b, checks: 'pending' });
  const result = { outcome, observedAt: new Date(40).toISOString(), headSha: a, checks: [], totalChecks: 0, truncated: false };
  seedWaits(store, run.id, { lastWaits: [{ ...wait, phase: WAIT_PHASE.delivered, result }] });
  expect(run.stageHistory?.prs?.[12]).toMatchObject({ state: outcome, headSha: b, checks: 'pending', checksAt: 30 });
});

it.each([
  { source: 'created', number: 12, stage: 'deliver' },
  { source: 'created', number: 13, stage: 'verify' },
  { source: 'declared', number: 12, stage: undefined },
] as const)('folds a saved merge for PR 12 once on first write: $source PR $number', ({ source, number, stage }) => {
  const { root, run } = boundaryOrderFixture();
  const wait = makePrWait({
    until: 'merge', phase: WAIT_PHASE.delivered, registeredAt: new Date(10).toISOString(),
    result: { outcome: 'merged', observedAt: new Date(20).toISOString(), headSha: a, checks: [], totalChecks: 0, truncated: false },
  });
  seedRuns(root, [{ ...run, stageHistory: undefined, pullRequests: [{ number, source }], lastWaits: [wait] }]);
  const store = RunStore.open(root);
  try {
    store.repoScope.setRepoHandle({ owner: remote.owner, name: remote.repo });
    const saved = store.getRun(run.id)!;
    expect(saved.stageHistory).toBeUndefined();
    using scans = vi.spyOn(saved.lastWaits!, Symbol.iterator);
    store.updateRun(run.id, { title: 'First write' });
    expect(taskStage(saved)).toBe(stage);
    if (source === 'created') {
      expect(scans).toHaveBeenCalledOnce();
    } else {
      expect(saved.stageHistory).toBeUndefined();
      expect(scans).not.toHaveBeenCalled();
    }
    scans.mockClear();
    store.updateRun(run.id, { title: 'Later write' });
    expect(scans).not.toHaveBeenCalled();
  } finally { store.close(); }
});
