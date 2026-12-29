// real-clock: fixed report timestamps only.
import { expect, it, vi } from 'vitest';
import { RUN_STATUS } from '@open-mercato/cezar-contract/test-factories.testkit';
import { boundaryOrderFixture } from '../workflows/run/boundary-order.testkit.ts';
import * as observations from './stage-pull-requests.ts';
import { RunStore } from './store.ts';
import { setRunStatus } from './run-store.testkit.ts';
import { declarationWins, taskStage } from '@open-mercato/cezar-contract/run-predicates';

it('moves from a staged step to no stage, then keeps a report across two unstaged steps', () => {
  const { store, run } = boundaryOrderFixture();
  const workflowDef = { name: 'three', source: 'file' as const, steps: [
    { id: 'a', prompt: 'plan', stage: 'plan' as const }, { id: 'b', prompt: 'iterate' }, { id: 'c', command: 'check' },
  ] };
  store.updateRun(run.id, { workflowDef, currentStepId: 'a' });
  expect(taskStage(run)).toBe('plan');
  const declare = () => store.updateRun(run.id, { report: { headline: 'Ready', stage: 'deliver', updatedAt: run.currentStepId === 'a' ? run.createdAt : '2099-01-01T00:00:00.000Z', fingerprint: { pullRequests: [], workers: [] } } });
  declare();
  expect(taskStage(run)).toBe('deliver');
  store.updateRun(run.id, { currentStepId: 'b' });
  expect(taskStage(run)).toBeUndefined();
  declare();
  store.updateRun(run.id, { currentStepId: 'c' });
  expect(taskStage(run)).toBe('deliver');
});

it('drives Plan → Build → Verify → Deliver and back through review entered and left on the same clock', () => {
  const { store, run, root } = boundaryOrderFixture();
  using _now = vi.spyOn(Date, 'now').mockReturnValue(Date.parse(run.createdAt));
  store.updateRun(run.id, { worktreePath: root });
  expect(taskStage(run)).toBe('plan');
  store.updateRun(run.id, { diffStat: { files: 1, adds: 1, dels: 0 } });
  expect(taskStage(run)).toBe('build');
  store.updateRun(run.id, { pullRequests: [{ number: 7, source: 'created' }] });
  expect(taskStage(run)).toBe('verify');
  const checks = (value: 'passing' | 'pending' | 'failing') => store.updateRun(run.id, {
    stageHistory: { ...run.stageHistory, prs: { 7: { checks: value } } },
  });
  checks('passing');
  expect(taskStage(run)).toBe('deliver');
  setRunStatus(store, run.id, RUN_STATUS.review);
  expect(taskStage(store.getRun(run.id)!)).toBe('verify');
  setRunStatus(store, run.id, RUN_STATUS.running);
  expect(taskStage(store.getRun(run.id)!)).toBe('deliver');
  checks('pending');
  const pending = store.getRun(run.id)!.stageHistory?.derived;
  expect(pending?.value).toBe('verify');
  store.updateRun(run.id, { report: { headline: 'Fixing', stage: 'build', updatedAt: run.createdAt, fingerprint: { pullRequests: [], workers: [] } } });
  checks('failing');
  expect(taskStage(store.getRun(run.id)!), 'checks pending to failed with a newer Build').toBe('build');
  expect(store.getRun(run.id)!.stageHistory?.derived).toEqual(pending);
});

it('dates Build before the first file, Verify before a PR, checks passing then failing, and Build while holding', () => {
  const { store, run, root } = boundaryOrderFixture();
  let tick = Date.parse(run.createdAt);
  function declare(stage: 'build' | 'verify') {
    const updatedAt = new Date(++tick).toISOString();
    store.updateRun(run.id, { report: { headline: 'Work', stage, updatedAt, fingerprint: { pullRequests: [], workers: [] } } });
    expect(taskStage(run)).toBe(stage);
    expect(declarationWins(run)).toBe(true);
  }
  store.updateRun(run.id, { worktreePath: root });
  declare('build');
  store.updateRun(run.id, { diffStat: { files: 1, adds: 1, dels: 0 } });
  expect(declarationWins(run), 'first file after Build').toBe(false);
  declare('verify');
  store.updateRun(run.id, { pullRequests: [{ number: 7, source: 'created' }] });
  const remote = { host: 'github.com', owner: 'acme', repo: 'repo' };
  for (const checks of ['pending', 'passing', 'failing'] as const) {
    store.stagePrs.observe(run.id, remote, 7, { checks, at: ++tick });
    expect(declarationWins(run), checks).toBe(false);
    expect(taskStage(run), checks).toBe(checks === 'passing' ? 'deliver' : 'verify');
  }
  declare('build');
  const before = run.stageHistory;
  setRunStatus(store, run.id, RUN_STATUS.waiting);
  expect(taskStage(run)).toBe('build');
  expect(run.stageHistory).toEqual(before);
});

it.each(['commitIndex', 'touch'])('a failing stage derivation cannot stop a %s write', path => {
  const { store, run, context } = boundaryOrderFixture();
  using fold = vi.spyOn(observations, 'foldWaits').mockImplementationOnce(() => { throw Error('unavailable stage fact'); });
  const title = `Saved by ${path}`;
  store.updateRun(run.id, path === 'commitIndex' ? { title, allowMessaging: true } : { title });
  expect(fold).toHaveBeenCalledOnce();
  expect(run.title).toBe(title);
  store.persistence.flush();
  const reopened = RunStore.open(context.dataDir);
  try { expect(reopened.getRun(run.id)?.title).toBe(title); }
  finally { reopened.close(); }
});
