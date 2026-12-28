import { expect, it, vi } from 'vitest';
import { RUN_STATUS } from '@open-mercato/cezar-contract/test-factories.testkit';
import { boundaryOrderFixture } from '../workflows/run/boundary-order.testkit.ts';
import { setRunStatus } from './run-store.testkit.ts';
import { taskStage } from '@open-mercato/cezar-contract/run-predicates';

it('dates only changes of value, including step changes to and from no stage', () => {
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

it('drives Plan → Build → Verify → Deliver and back on the same clock through both write paths', () => {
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
  checks('failing');
  expect(store.getRun(run.id)!.stageHistory?.derived).toEqual(pending);
});
