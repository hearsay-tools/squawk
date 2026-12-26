// real-clock: the manager compares the standing watch deadline and provider hold with its own clock.
import '../features/pull-requests/boot.testkit.ts';
import { makePrWait, WAIT_PHASE } from '@open-mercato/cezar-contract/wait-factories.testkit';
import type { PrWaitEntry } from '@open-mercato/cezar-contract/waits';
import { randomUUID } from 'node:crypto';
import { enqueueAgentInput } from '../core/agent-input-queue.ts';
import { afterEach, expect, it, vi } from 'vitest';
import { sealTestRunners } from '../core/runner-registry.testkit.ts';
import '../runners/claude/claude-runner.testkit.ts';
import { useBoundaryRunner } from './boundary-runner.testkit.ts';
import { setupMonitoringFixture, waitForProduct } from './run-fixture.testkit.ts';
import { InputDelivery } from './run/input-delivery.ts';
import { RunFinish } from './run/run-finish.ts';

sealTestRunners();
const f = setupMonitoringFixture();
const runner = useBoundaryRunner();
afterEach(() => vi.restoreAllMocks());

async function start(chain = false) {
  const launches = vi.spyOn(f.manager, 'squawkToolHandlers');
  const workflow = chain ? { ...f.SINGLE_STEP, steps: [...f.SINGLE_STEP.steps, { id: 'tail', prompt: 'tail' }] } : f.SINGLE_STEP;
  const { id } = f.manager.startRun(workflow, { task: 'work', runner: 'claude', worktree: false });
  f.currentId = id;
  const opened = async (count: number) => {
    await waitForProduct(f.manager, f.store, () => runner.sessions.length === count || f.store.getRun(id)?.status === 'failed');
    expect(runner.sessions).toHaveLength(count);
  };
  await opened(1);
  return {
    id, opened, events: () => f.store.eventLog.readEvents(id),
    done: () => expect(f.manager.acceptDone(id, launches.mock.calls.at(-1)![1], { summary: 'Complete' }).ok).toBe(true),
    closed: async () => {
      await waitForProduct(f.manager, f.store, () => !f.manager.isActive(id));
      return f.store.getRun(id)!;
    },
  };
}

const limit = `Claude AI usage limit reached|${Math.floor(Date.now() / 1000) + 3600}`;
it.each([['limit', limit], ['timeout', 'agent timed out'], ['crash', 'runner crashed']] as const)('keeps done on result rejection alone: %s', async (_kind, message) => {
  const run = await start();
  run.done();
  runner.crash(new Error(message));
  expect((await run.closed()).status).toBe('done');
  expect(run.events()).toContainEqual(expect.objectContaining({ type: 'note', message: `Runner error after squawk_done: ${message}` }));
});

it('keeps a Continue result after turn end and reports duplicate shutdown signals once', async () => {
  const run = await start();
  runner.sessions[0]!.end();
  await run.closed();
  expect(f.manager.continueRun(run.id, { text: 'continue' }).ok).toBe(true);
  await run.opened(2);
  run.done();
  runner.emitAgent({ type: 'turn-end' });
  runner.emitUi({ type: 'session.error', fatal: true, message: limit });
  runner.emitAgent({ type: 'error', message: limit });
  runner.emitAgent({ type: 'error', message: 'connection closed during shutdown' });
  expect((await run.closed()).status).toBe('done');
  expect(run.events().filter(e => String(e.message).includes(limit) || String(e.message).includes('connection closed'))).toEqual([expect.objectContaining({ type: 'note' })]);
});

it('advances an intermediate step once without a turn end and ignores its late signals', async () => {
  const run = await start(true);
  run.done();
  runner.emitAgent({ type: 'error', message: 'lost connection' });
  runner.emitAgent({ type: 'turn-end' });
  await waitForProduct(f.manager, f.store, () => runner.sessions.length === 2 || !f.manager.isActive(run.id));
  expect(runner.sessions).toHaveLength(2);
  run.done();
  runner.emitAgent({ type: 'turn-end' });
  expect((await run.closed()).steps.map(s => s.status)).toEqual(['done', 'done']);
  expect(run.events().filter(e => e.type === 'step-end').map(e => e.stepId)).toEqual(['task', 'tail']);
});

it('fails normally when a human message withdraws done before the fault', async () => {
  const run = await start();
  run.done();
  expect(f.manager.sendMessage(run.id, [{ type: 'text', text: 'more work' }])).toBe(true);
  runner.emitAgent({ type: 'error', message: 'invalid request' });
  expect((await run.closed()).status).toBe('failed');
});

it('keeps Stop ahead of a late fault', async () => {
  const run = await start();
  run.done();
  expect(f.manager.cancel(run.id)).toBe(true);
  runner.emitAgent({ type: 'error', message: 'terminated' });
  expect((await run.closed()).status).toBe('cancelled');
});

it('does not turn a receipt failure into a successful close', async () => {
  const run = await start();
  run.done();
  vi.spyOn(InputDelivery.prototype, 'requeueUnreadAtClose').mockImplementationOnce(() => { throw new Error('receipt failed'); });
  runner.crash(new Error('runner crashed'));
  expect((await run.closed()).error).toContain('receipt failed');
});

it('does not complete a step whose completion gate fails', async () => {
  const run = await start(true);
  run.done();
  vi.spyOn(RunFinish.prototype, 'completionGate').mockImplementationOnce(() => { throw new Error('gate failed'); });
  runner.crash(new Error('runner crashed'));
  expect((await run.closed()).error).toContain('gate failed');
  expect(runner.sessions).toHaveLength(1);
});

it('keeps ordinary failure handling when the gate refuses done', async () => {
  const run = await start(true);
  run.done();
  vi.spyOn(RunFinish.prototype, 'completionGate').mockReturnValueOnce({ code: 'workers_outstanding', message: 'collect first', workers: [], liveWorkerIds: [] });
  runner.crash(new Error('runner crashed'));
  expect((await run.closed()).error).toContain('runner crashed');
  expect(runner.sessions).toHaveLength(1);
});

function queueObservation(runId: string): string {
  const id = randomUUID();
  f.store.commitAgentInputs(runId, enqueueAgentInput(f.store.getRun(runId)!, {
    id, parentRunId: runId, source: 'lifecycle', text: 'result available', createdAt: new Date().toISOString(),
  }));
  return id;
}

async function reopenForDelivery(merging = false) {
  const run = await start();
  const watch = merging ? queueMerge(run.id) : undefined;
  run.done();
  const id = queueObservation(run.id);
  runner.crash(new Error('runner crashed'));
  await run.opened(2);
  expect(f.store.getRun(run.id)?.doneAccepted).toBeDefined();
  return { run, id, watch };
}

it.each(['turn-end', 'usage limit', 'Stop'])('retains accepted done across a delivery continuation: %s', async mode => {
  const { run, id } = await reopenForDelivery();
  if (mode === 'Stop') {
    expect(f.manager.cancel(run.id)).toBe(true);
    runner.emitAgent({ type: 'error', message: limit });
    expect((await run.closed()).status).toBe('cancelled');
    return;
  }
  if (mode === 'usage limit') {
    runner.crash(new Error(limit));
    const parked = await run.closed();
    expect(parked.autoResumeAt).toBeUndefined();
    expect(parked.waitDeliveryFailures).toBe(1);
    expect(parked.doneAccepted?.summary).toBe('Complete');
    const owed = parked.agentInputs?.find(input => input.id === id);
    expect(owed).toBeDefined();
    expect(owed?.deliveredAt).toBeUndefined();
    expect(run.events()).toContainEqual(expect.objectContaining({ type: 'note', message: `Runner error after squawk_done: ${limit}` }));
    return;
  }
  runner.emitAgent({ type: 'turn-end' });
  const result = await run.closed();
  expect(result.status).toBe('done');
  expect(result.agentInputs?.find(input => input.id === id)?.deliveredAt).toBeDefined();
});

it('rechecks a held gate after delivery instead of skipping to the next step', async () => {
  const run = await start(true);
  run.done();
  const blocker = vi.spyOn(RunFinish.prototype, 'completionRefusal').mockReturnValue({ code: 'workers_outstanding', message: 'collect first', workers: [], liveWorkerIds: [] });
  runner.crash(new Error('runner crashed'));
  await run.opened(2);
  expect(f.store.getRun(run.id)?.currentStepId).toBe('continue-1');
  expect(f.store.getRun(run.id)?.steps.find(step => step.id === 'tail')?.status).toBe('pending');
  expect(run.events()).toContainEqual(expect.objectContaining({ type: 'note', message: 'Completion blocked: collect first' }));
  blocker.mockRestore();
  runner.emitAgent({ type: 'turn-end' });
  await run.opened(3);
  expect(f.store.getRun(run.id)?.currentStepId).toBe('tail');
  run.done();
  runner.emitAgent({ type: 'turn-end' });
  expect((await run.closed()).steps.map(s => s.status)).toEqual(['done', 'done', 'done']);
});

it('turns a fatal mapper-only signal with a resolved result into one diagnostic', async () => {
  const run = await start();
  run.done();
  runner.emitUi({ type: 'session.error', fatal: true, message: 'provider disconnected' });
  runner.sessions[0]!.end();
  expect((await run.closed()).status).toBe('done');
  expect(run.events().filter(e => String(e.message).includes('provider disconnected'))).toEqual([expect.objectContaining({ type: 'note' })]);
});

function queueMerge(id: string): PrWaitEntry {
  const observedAt = new Date().toISOString();
  const headSha = 'a'.repeat(40);
  const deadline = new Date(Date.now() + 1800000).toISOString();
  const watch = makePrWait({
    registeredAt: observedAt, deadline, headSha, until: 'merge', checks: 'required',
    watchId: randomUUID(), watchWakeCount: 0, watchExpiresAt: deadline,
    wakeOn: ['merge_blocked', 'check_failed', 'feedback', 'conflict', 'head_changed'],
    lastObservationSummary: { state: 'OPEN', isDraft: false, headSha, baseRefName: 'main', reviewDecision: 'APPROVED',
      unresolvedThreads: 0, outdatedThreads: 0, answeredThreads: 0, isInMergeQueue: true, autoMergeEnabled: false, observedAt },
  });
  f.store.commitWait(id, watch);
  return watch;
}

it.each(['park', 'checkpoint failure'])('keeps the standing merge watch after a runner rejection: %s', async mode => {
  const run = await start();
  const watch = queueMerge(run.id);
  run.done();
  const commit = f.store.persistence.commitIndex.bind(f.store.persistence);
  vi.spyOn(f.store.persistence, 'commitIndex').mockImplementation((rows, ...rest) => {
    if (mode === 'checkpoint failure' && rows.get(run.id)?.pendingFinish) throw new Error('park write failed');
    return commit(rows, ...rest);
  });
  runner.crash(new Error(limit));
  const parked = await run.closed();
  expect(parked.status).toBe('waiting');
  expect(parked.waits).toContainEqual(expect.objectContaining({ id: watch.id, phase: WAIT_PHASE.open }));
  if (mode === 'park') {
    expect(parked.pendingFinish).toMatchObject({ watchId: watch.watchId, summary: 'Complete' });
    expect(parked.doneAccepted).toBeUndefined();
  } else {
    expect(parked.pendingFinish).toBeUndefined();
    expect(parked.doneAccepted?.summary).toBe('Complete');
    expect(parked.error).toContain('park write failed');
  }
});

it('retains the pending finish when the runner fails after the live turn parked', async () => {
  const run = await start();
  const watch = queueMerge(run.id);
  run.done();
  runner.emitAgent({ type: 'turn-end' });
  expect(f.store.getRun(run.id)?.pendingFinish?.watchId).toBe(watch.watchId);
  runner.crash(new Error(limit));
  const parked = await run.closed();
  expect(parked.pendingFinish?.watchId).toBe(watch.watchId);
  expect(parked.autoResumeAt).toBeUndefined();
  expect(run.events()).toContainEqual(expect.objectContaining({ type: 'note', message: `Runner error after squawk_done: ${limit}` }));
});

it('delivers a merge observation that wins the race with a fault instead of parking a stale watch', async () => {
  const run = await start();
  const watch = queueMerge(run.id);
  run.done();
  runner.crash(new Error(limit));
  const observedAt = new Date().toISOString();
  f.store.commitWait(run.id, { ...watch, phase: WAIT_PHASE.resolved, resolvedAt: observedAt,
    result: { outcome: 'merged', headSha: watch.headSha, observedAt, checks: [], totalChecks: 0, truncated: false } },
  { id: watch.id, parentRunId: run.id, source: 'lifecycle', createdAt: observedAt, text: 'merged' });
  await run.opened(2);
  expect(f.store.getRun(run.id)?.pendingFinish).toBeUndefined();
  runner.emitAgent({ type: 'turn-end' });
  expect((await run.closed()).status).toBe('done');
});

it.each(['keep', 'withdraw'])('rechecks done after opening acknowledgment with another delivery in flight: %s', async mode => {
  const { run, id } = await reopenForDelivery();
  const send = vi.spyOn(runner.sessions[1]!, 'sendAgentMessage');
  queueObservation(run.id);
  runner.emitAgent({ type: 'turn-end' });
  expect(f.store.getRun(run.id)?.agentInputs?.find(input => input.id === id)?.deliveredAt).toBeDefined();
  expect(send).toHaveBeenCalledOnce();
  if (mode === 'withdraw') expect(f.manager.sendMessage(run.id, [{ type: 'text', text: 'more work' }])).toBe(true);
  runner.emitAgent({ type: 'error', message: limit });
  const closed = await run.closed();
  const notes = run.events().filter(event => event.type === 'note' && event.message === `Runner error after squawk_done: ${limit}`);
  if (mode === 'withdraw') {
    expect(notes).toHaveLength(0);
    expect(closed.autoResumeAt).toBeDefined();
  } else {
    expect(notes).toHaveLength(1);
    expect(closed.autoResumeAt).toBeUndefined();
  }
});

it('keeps done after opening acknowledgment when the runner fails before a pending finish retry', async () => {
  const { run, watch } = await reopenForDelivery(true);
  const commit = f.store.persistence.commitIndex.bind(f.store.persistence);
  let failed = false;
  vi.spyOn(f.store.persistence, 'commitIndex').mockImplementation((rows, ...rest) => {
    if (!failed && rows.get(run.id)?.pendingFinish) {
      failed = true;
      throw new Error('transient park write failure');
    }
    return commit(rows, ...rest);
  });
  runner.emitAgent({ type: 'turn-end' });
  expect(failed).toBe(true);
  runner.emitUi({ type: 'session.error', fatal: true, message: limit });
  runner.crash(new Error(limit));
  const parked = await run.closed();
  expect(parked.pendingFinish?.watchId).toBe(watch!.watchId);
  expect(parked.autoResumeAt).toBeUndefined();
  expect(run.events().filter(event => event.message === limit || String(event.message).includes(`squawk_done: ${limit}`))).toEqual([expect.objectContaining({ type: 'note' })]);
});
