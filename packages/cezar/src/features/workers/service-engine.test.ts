import './boot.testkit.ts';
import '../../built-in-run-slots.testkit.ts';
import { sealTestRunners } from '../../core/runner-registry.testkit.ts';
import { claudeRunner } from '../../runners/claude/definition.ts';
import { codexRunner } from '../../runners/codex/definition.ts';
import { opencodeRunner } from '../../runners/opencode/definition.ts';
import { testHome } from '../../home/test-home.testkit.ts';
import { RUN_STATUS } from '@open-mercato/cezar-contract/test-factories.testkit';
import { WAIT_KIND, WAIT_PHASE } from '@open-mercato/cezar-contract/wait-factories.testkit';
import { scopeFixtureProcesses } from '../../task-scope/process-scope.testkit.ts';
import { setRunStatus } from '../../runs/run-store.testkit.ts';
import { syncBuiltinESMExports } from 'node:module';
import '../../core/created-runners.testkit.ts';
import { createFixtureManager } from '../../workflows/fixture-manager.testkit.ts';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { readFileSync, writeFileSync } from "node:fs";
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RunStore } from '../../runs/store.ts';

import { fixture } from "./service-engine.testkit.ts";
import { seedWorkerWait } from "./service.testkit.ts";
import { workerCleanups } from '../../workspaces/task-cleanup.ts';
import { fixedSkillCatalog } from '../../core/runner-skill-fixture.testkit.ts';

sealTestRunners(claudeRunner, codexRunner, opencodeRunner);

// A recovered manager, an open wait cancelled, and a restarted manager's process scan need the run engine.
describe('delegation service durable authority', () => {
  let f: ReturnType<typeof fixture>;
  beforeEach(() => { scopeFixtureProcesses(); f = fixture(workerCleanups()); });
  afterEach(async () => { await f?.close(); vi.restoreAllMocks(); syncBuiltinESMExports(); vi.unstubAllEnvs(); });
  const input = () => ({ task: 'do work', baseline: 'parent-head', requestId: randomUUID() });
  describe('explicit skill on spawn (hearsay-tools/cezarion#778)', () => {
    beforeEach(() => {
      f.manager.setSkillCatalog(fixedSkillCatalog([{ id: 'worker-skill', name: 'Worker skill', scope: 'repo', path: join(f.root, '.agents/skills/worker-skill/SKILL.md') }]));
    });
    it('refuses a tampered skill chain', async () => {
      const { workerId } = await f.service.spawn(f.caller, { ...input(), skill: 'worker-skill' });
      const workflow = f.store.getRun(workerId)!.workflowDef!;
      f.store.updateRun(workerId, { workflowDef: { ...workflow, steps: [{ ...workflow.steps[0]!, skill: 'injected' }] } });
      expect(() => f.manager.enqueueOwnedRun(workerId)).toThrow('Accepted worker workflow definition is unavailable or changed');
      // Preserve the root's human attention during recovery so it does not cancel the child.
      setRunStatus(f.store, f.parent.id, RUN_STATUS.waiting);
      f.manager.dispose();
      const recovered = createFixtureManager(f.store, f.root);
      try { await recovered.recover(); } finally { recovered.dispose(); }
      expect(f.store.getRun(workerId)).toMatchObject({ status: RUN_STATUS.failed, error: expect.stringContaining('Accepted worker workflow definition is unavailable or changed') });
    });
  });
  /** A worker wait in the list (hearsay-tools/cezarion#1235, #1301), registered as `cez worker wait` does. */
  async function cancellableWait() {
    const { workerId } = await f.service.spawn(f.caller, input());
    return { workerId, waitId: seedWorkerWait(f.store, f.parent.id, [workerId]) };
  }
  it('cancels a queued parent wait without stopping its worker or authorizing new work', async () => {
    const { workerId, waitId } = await cancellableWait(); setRunStatus(f.store, f.parent.id, RUN_STATUS.queued);
    expect(await f.service.cancelWait(f.caller, { waitId })).toMatchObject({ wait: { id: waitId, phase: 'wake-pending', reason: 'cancelled' } });
    expect(f.store.getRun(workerId)?.status).toBe('queued');
    await expect(f.service.wait(f.caller, { workerIds: [workerId], timeoutSeconds: 600 })).rejects.toMatchObject({ code: 'incompatible_state' });
    await expect(f.service.spawn(f.caller, input())).rejects.toMatchObject({ code: 'incompatible_state' });
  });
  it.each(['done', 'review', 'failed', 'cancelled'] as const)('reads the retained cancel receipt after the parent becomes %s', async status => {
    const { waitId } = await cancellableWait();
    const settled = await f.service.cancelWait(f.caller, { waitId });
    setRunStatus(f.store, f.parent.id, status);
    const before = structuredClone(f.store.getRun(f.parent.id));
    expect(await f.service.cancelWait(f.caller, { waitId })).toEqual(settled);
    expect(f.store.getRun(f.parent.id)).toEqual(before);
  });
  // A failed start is released by cleanup once collect settles it (hearsay-tools/squawk#3817):
  // collect must hold the worker against that release (hearsay-tools/squawk#5603).
  it.each([{ stepStarted: true }, { stepStarted: false }])('collect settles a worker whose crashed generation left no live process (#469), step started: $stepStarted', async ({ stepStarted }) => {
    const { workerId } = await f.service.spawn(f.caller, input());
    const generation = f.store.taskExecutions.commitTaskExecutionStart(workerId, { subject: 'worker' });
    if (stepStarted) f.store.updateStep(workerId, f.store.getRun(workerId)!.steps[0]!.id, { startedAt: new Date().toISOString() });
    setRunStatus(f.store, workerId, RUN_STATUS.failed, { finishedAt: new Date().toISOString() });
    const record = join(f.root, '.ai/squawk/runs', `${workerId}.processes.json`);
    const dead = spawn(process.execPath, ['-e', '']); await new Promise(resolve => dead.once('exit', resolve));
    writeFileSync(record, JSON.stringify({ ...JSON.parse(readFileSync(record, 'utf8')), controller: { pid: dead.pid, startToken: '1' } }));
    // The restart: the old manager and store go with the process.
    f.manager.dispose(); f.store.close();
    // The restarted cezar: a fresh manager owns no execution or queue entry for the worker.
    const reopened = RunStore.open(join(f.root, '.ai/squawk'), { keepLive: true }); const manager = createFixtureManager(reopened, f.root);
    f.service.registerProject({ home: testHome(), id: 'project', root: f.root, store: reopened, manager });
    try {
      // One collect, not the reprobe timer, must settle it: that catches a missing collect hook (#703).
      expect(await f.service.collect(f.caller, { workerId })).toMatchObject({ settled: true });
      expect(reopened.taskExecutions.readTaskExecution(workerId)).toMatchObject({ generation, phase: 'complete' });
    } finally { manager.dispose(); reopened.persistence.flush(); }
  });
  it('returns only the retained old cancellation while a queued parent has a newer wait', async () => {
    const { workerId, waitId } = await cancellableWait(); const old = await f.service.cancelWait(f.caller, { waitId });
    const next = { id: seedWorkerWait(f.store, f.parent.id, [workerId]) };
    setRunStatus(f.store, f.parent.id, RUN_STATUS.queued);
    expect(await f.service.cancelWait(f.caller, { waitId })).toEqual(old);
    await expect(f.service.cancelWait(f.caller, { waitId: randomUUID() })).rejects.toMatchObject({ code: 'denied_scope' });
    expect(f.store.getRun(f.parent.id)?.waits).toEqual([expect.objectContaining({ id: next.id, kind: WAIT_KIND.task, phase: WAIT_PHASE.open })]);
  });
});
