import { sealTestRunners } from '../core/runner-registry.testkit.ts';
import { observedResult } from '@open-mercato/cezar-contract/run-predicates';
import { STEP_KIND, STEP_STATUS } from '@open-mercato/cezar-contract/test-factories.testkit';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { RunStore } from '../runs/store.ts';
import { claudeRunner } from '../runners/claude/definition.ts';
import { acceptanceOver } from './continuation-acceptance-fakes.testkit.ts';

sealTestRunners(claudeRunner);

const roots: string[] = [];
const stores: RunStore[] = [];

function failedTask() {
  const root = mkdtempSync(join(tmpdir(), 'cez-continue-result-'));
  roots.push(root);
  const store = RunStore.open(join(root, '.ai/squawk'));
  stores.push(store);
  const { id } = store.createRun({ title: 'task', task: 'task', workflow: 'original', steps: [{ id: 'work', name: 'Work', kind: STEP_KIND.agent }] });
  store.updateStep(id, 'work', { status: STEP_STATUS.failed, sessionId: 'old-session' });
  store.move(id, 'start');
  store.move(id, 'fail');
  return { store, id, seen: observedResult(store.getRun(id)!), manager: acceptanceOver(store, root) };
}

afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('Retry and Send continue only the result that the user saw (hearsay-tools/squawk#6111)', () => {
  it('starts the task once for two presses on the same failure', () => {
    const { store, id, seen, manager } = failedTask();
    expect(manager.continueRun(id, { text: 'first', expectedResult: seen })).toEqual({ ok: true });
    const started = structuredClone(store.getRun(id));
    expect(manager.continueRun(id, { text: 'second', expectedResult: seen }))
      .toEqual({ ok: false, code: 'stale_result', error: 'The task continued after this result.' });
    expect(store.getRun(id)).toEqual(started);
  });

  it('refuses a result that a newer failure replaced, and leaves the task as it is', () => {
    const { store, id, seen, manager } = failedTask();
    store.move(id, 'continue-now');
    store.move(id, 'fail');
    const before = structuredClone(store.getRun(id));
    expect(manager.continueRun(id, { text: 'again', expectedResult: seen })).toMatchObject({ ok: false, code: 'stale_result' });
    expect(store.getRun(id)).toEqual(before);
    expect(manager.continueRun(id, { text: 'again', expectedResult: observedResult(before!) })).toEqual({ ok: true });
  });

  it('refuses a message that was sent while the task was live, until the user sends it on the finish', () => {
    const { store, id, manager } = failedTask();
    const before = structuredClone(store.getRun(id));
    expect(manager.continueRun(id, { text: 'typed while live', expectedResult: 'none' }))
      .toEqual({ ok: false, code: 'stale_result', error: 'The task finished after you looked at it.' });
    expect(store.getRun(id)).toEqual(before);
    expect(manager.continueRun(id, { text: 'typed while live', expectedResult: observedResult(before!) })).toEqual({ ok: true });
  });

  it('continues without a check when the caller names no result', () => {
    const { id, manager } = failedTask();
    expect(manager.continueRun(id, { text: 'automatic' })).toEqual({ ok: true });
  });
});
