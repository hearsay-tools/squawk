import { waitPartDescribers, blockedDone, blockingWorker, liveRefusal, replyBlockedAgain, repliesDoneAgain, nativeWire, ignoreRefusal, workerWaits, parkNotices, delivered, parkedOn, messenger, workerParent, listed, inputsFor, expectPoolCapacity, settled, prompted, workerWake, turnEnds, waitOfKind, fireTimer } from './waits-parity-fixture.testkit.ts';
import { join } from 'node:path';
import { expect, it as registerTest, vi } from 'vitest';
import { RUN_STATUS } from '@open-mercato/cezar-contract/test-factories.testkit';
import { WAIT_PHASE, WAIT_KIND, WAIT_SOURCE, WAIT_VIA } from '@open-mercato/cezar-contract/wait-factories.testkit';
import { toRunSummary } from '@open-mercato/cezar-contract/runs';

import { HARNESS_ADAPTERS } from '../core/harness-parity-core.testkit.ts';
import { delegatingParent, checkpoint, until, store, timeline, spendWorkerBudget, manager, fixtureUpdateRun, restart, root, worker } from './worker-wait-core.testkit.ts';
import { workerOperationSchema } from '@open-mercato/cezar-contract/delegation';
import { timed } from './waits.testkit.ts';
import { readPersistedRuns } from '../runs/run-store.testkit.ts';
import { isSupervisorQuestionNotice } from './run/worker-questions.ts';
import { toolCall } from './waits-parity.testkit.ts';

// The completion part of the wait parity cells (`WAIT_PARITY_PARTS` in `waits-parity-catalog.testkit.ts`).
// A wait parity file imports this module first, so it loads no other part's cells (hearsay-tools/cezarion#3242).
export const { describeWaitParity } = waitPartDescribers('completion', completionCells);

/** A delegating parent parked on Squawk's completion wait (`ignoreRefusal`) on worker `w`, which
 *  sends it messages with its own credential, as `cez message progress` does. `w` is created after the
 *  done its reply turn sends was accepted, then starts and plain-parks: an idle worker that only
 *  talks. Its park sends the parent one park notice (hearsay-tools/cezarion#1327), which wakes it
 *  once; the parent is parked on the completion wait again when this returns. */
async function completionParkOnMessenger(runner: string) {
  const reply = repliesDoneAgain();
  nativeWire(runner);
  process.env[HARNESS_ADAPTERS.fixture!.binEnv] = HARNESS_ADAPTERS.fixture!.mockBin;
  const { p, service, callerFor } = await delegatingParent({ task: HARNESS_ADAPTERS[runner]!.scenarios.baseline!, runner, permissions: ['spawn', 'wait', 'steer', 'inspect'] });
  checkpoint('parent-opening-repark');
  await until(() => store.getRun(p.id)?.status === 'waiting', () => timeline(p.id));
  const { second: w, entry } = await ignoreRefusal(runner, p.id, reply, () => workerWaits(p.id)[0]?.phase === 'open');
  spendWorkerBudget(w.id);
  manager.enqueueOwnedRun(w.id);
  checkpoint('completion-messenger-park');
  await until(() => store.getRun(w.id)?.status === 'waiting' && parkNotices(p.id, w.id).length === 1, () => timeline(w.id));
  const notice = parkNotices(p.id, w.id)[0]!;
  await until(() => delivered(p.id, notice.id) && store.getRun(p.id)?.status === 'waiting' && parkedOn(p.id, workerWaits(p.id)[0]), () => timeline(p.id));
  expect(workerWaits(p.id)).toEqual([expect.objectContaining({ id: entry.id, phase: WAIT_PHASE.open })]);
  return { f: { p, w, ...messenger(service, callerFor, p, w) }, entry: workerWaits(p.id)[0]! };
}

export function completionCells(runners: string[], it: typeof registerTest = registerTest): void {
  for (const runner of runners) {
    it(`${runner} U21 an ignored refusal with live workers parks on a Squawk worker wait that settlement wakes`, async () => {
      const reply = repliesDoneAgain();
      const p = await workerParent(runner);
      const { second: w, entry } = await ignoreRefusal(runner, p.id, reply, () => workerWaits(p.id)[0]?.phase === 'open');
      // Only Squawk's completion wait is open: no implicit live-worker re-check timer beside it.
      expect(store.getRun(p.id)?.waits).toEqual([entry]);
      expect(entry).toMatchObject({ kind: WAIT_KIND.task, source: WAIT_SOURCE.cezar, via: WAIT_VIA.completion, mode: 'all', ids: [w.id], phase: WAIT_PHASE.open });
      expect(entry).not.toHaveProperty('deadline');
      expect(entry).not.toHaveProperty('timeoutSeconds');
      expect(listed(p.id, entry.id)).toEqual(entry);
      expect(inputsFor(p.id, entry.id)).toEqual([]);
      await expectPoolCapacity(runner, p.id, false);
      expect(store.getRun(p.id)?.delegation).not.toHaveProperty('wait');
      expect(store.getRun(p.id)?.delegation).not.toHaveProperty('completion');
      expect(toRunSummary(store.getRun(p.id)!).waitingOn).toEqual({ kind: 'workers', count: 1 });
      fixtureUpdateRun(w.id, { status: RUN_STATUS.done });
      await until(() => settled(p.id, entry.id)?.phase === 'delivered' && prompted(runner, workerWake(entry)).length > 0);
      expect(settled(p.id, entry.id)).toMatchObject({ result: { reason: 'outcome' } });
      expect(inputsFor(p.id, entry.id)).toHaveLength(1);
      expect(prompted(runner, workerWake(entry))).toHaveLength(1);
      await until(() => store.getRun(p.id)?.status === 'waiting');
    });

    it(`${runner} U21s a worker that started a worker gets the same gate: an ignored refusal parks it off the pool on a Squawk worker wait, and its worker's settlement wakes it and not the root`, async () => {
      const reply = repliesDoneAgain();
      const r = await workerParent(runner);
      // W: a worker of the root with the grant to start workers, parked after its opening turn.
      const w = await worker(r.id, HARNESS_ADAPTERS[runner]!.scenarios.baseline!, runner);
      store.commitDelegation([{ id: w.id, delegation: { ...w.delegation!, permissions: [...workerOperationSchema.options], spawnGrant: { kinds: ['shared'], live: 2 } } as never }]);
      spendWorkerBudget(w.id);
      manager.enqueueOwnedRun(w.id);
      await until(() => store.getRun(w.id)?.status === 'waiting' && !!store.getRun(w.id)?.worktreePath, () => timeline(w.id));
      // The first done is refused once; the reply's done parks W on Squawk's wait on the worker it started.
      const { second: c, entry } = await ignoreRefusal(runner, w.id, reply, () => workerWaits(w.id)[0]?.phase === 'open');
      expect(store.getRun(c.id)?.delegation).toMatchObject({ parentRunId: r.id, supervisorRunId: w.id });
      expect(store.getRun(w.id)?.waits).toEqual([entry]);
      expect(entry).toMatchObject({ kind: WAIT_KIND.task, source: WAIT_SOURCE.cezar, via: WAIT_VIA.completion, mode: 'all', ids: [c.id], phase: WAIT_PHASE.open });
      await expectPoolCapacity(runner, w.id, false);
      const rootInputs = new Set((store.getRun(r.id)?.agentInputs ?? []).map(input => input.id));
      fixtureUpdateRun(c.id, { status: RUN_STATUS.done });
      await until(() => settled(w.id, entry.id)?.phase === 'delivered' && prompted(runner, workerWake(entry)).length > 0);
      expect(settled(w.id, entry.id)).toMatchObject({ result: { reason: 'outcome' } });
      expect(inputsFor(w.id, entry.id)).toHaveLength(1);
      expect(workerWaits(r.id)).toEqual([]);
      // C's settlement reaches the root by no input. W may idle after its wake and ask its
      // supervisor, the root: that question's notice is the only input the root may get.
      expect((store.getRun(r.id)?.agentInputs ?? []).filter(input => !rootInputs.has(input.id) && !isSupervisorQuestionNotice(input))).toEqual([]);
    });

    it(`${runner} U21g a root's ignored refusal parks off the pool on a worker that an ended worker started and that has not terminated, and its termination wakes the root once`, async () => {
      const reply = repliesDoneAgain();
      const r = await workerParent(runner);
      // C's stop is slow: the cancel that W's end sends it is held, so C stays live after W ended.
      let slow: string | undefined;
      const cancel = manager.cancel.bind(manager);
      vi.spyOn(manager, 'cancel').mockImplementation(id => id === slow ? true : cancel(id));
      const first = await blockedDone(r.id, () => blockingWorker(r.id));
      await until(() => prompted(runner, liveRefusal(first)).length > 0, () => timeline(r.id));
      const { w, c } = await replyBlockedAgain(r.id, reply, first, async () => {
        const w = await worker(r.id, undefined, 'fixture');
        store.commitDelegation([{ id: w.id, delegation: { ...w.delegation!, permissions: [...workerOperationSchema.options], spawnGrant: { kinds: ['shared'], live: 1 } } as never }]);
        fixtureUpdateRun(w.id, { status: RUN_STATUS.running, worktreePath: root });
        const c = await worker(w.id, undefined, 'fixture');
        slow = c.id;
        // W ends and its execution is proven complete; C has not terminated.
        fixtureUpdateRun(w.id, { status: RUN_STATUS.cancelled });
        return { w, c };
      });
      await until(() => store.getRun(r.id)?.status === 'waiting' && workerWaits(r.id)[0]?.phase === 'open', () => timeline(r.id));
      expect(store.getRun(c.id)).toMatchObject({ status: RUN_STATUS.queued, delegation: { supervisorRunId: w.id } });
      const entry = workerWaits(r.id)[0]!;
      expect(store.getRun(r.id)?.waits).toEqual([entry]);
      expect(entry).toMatchObject({ kind: WAIT_KIND.task, source: WAIT_SOURCE.cezar, via: WAIT_VIA.completion, ids: [c.id], phase: WAIT_PHASE.open });
      expect(prompted(runner, liveRefusal(first))).toHaveLength(1);
      await expectPoolCapacity(runner, r.id, false);
      slow = undefined;
      fixtureUpdateRun(c.id, { status: RUN_STATUS.cancelled });
      await until(() => settled(r.id, entry.id)?.phase === 'delivered' && prompted(runner, workerWake(entry)).length > 0);
      expect(settled(r.id, entry.id)).toMatchObject({ result: { reason: 'outcome' } });
      expect(inputsFor(r.id, entry.id)).toHaveLength(1);
      expect(prompted(runner, workerWake(entry))).toHaveLength(1);
      expect(store.getRun(w.id)?.agentInputs ?? []).toEqual([]);
      expect(store.getRun(w.id)?.waits ?? []).toEqual([]);
    });

    it(`${runner} U21r after a restart, a deadline-less completion wait resolves on the worker's settlement and wakes the parent once`, async () => {
      const reply = repliesDoneAgain();
      // Recovery re-queues the worker (`reviveQueuedRun`), which then runs its task and settles
      // done: a store write cannot settle a queued run the scheduler starts (hearsay-tools/cezarion#1804).
      const p = await workerParent(runner);
      const { entry } = await ignoreRefusal(runner, p.id, reply, () => workerWaits(p.id)[0]?.phase === 'open', { task: 'mock:cezar-done' });
      store.persistence.flush();
      await restart(false, readPersistedRuns(join(root, '.ai/squawk')));
      expect(workerWaits(p.id)).toEqual([entry]);
      await until(() => settled(p.id, entry.id)?.phase === 'delivered' && prompted(runner, workerWake(entry)).length > 0);
      expect(settled(p.id, entry.id)).toMatchObject({ result: { reason: 'outcome' } });
      expect(inputsFor(p.id, entry.id)).toHaveLength(1);
      expect(prompted(runner, workerWake(entry))).toHaveLength(1);
      await until(() => store.getRun(p.id)?.status === 'waiting');
    });

    it(`${runner} U21m a worker message wakes a parent parked on the completion wait and the wait stays open`, async () => {
      const { f, entry } = await completionParkOnMessenger(runner);
      if (entry.kind !== WAIT_KIND.task) throw Error(`expected task wait, got ${entry.kind}`);
      // Inspection shows the parked parent's completion wait, without a deadline (hearsay-tools/cezarion#1301).
      const inspected = await f.inspect();
      expect(inspected).not.toHaveProperty('wait');
      expect(inspected.completionWait).toEqual({ id: entry.id, via: WAIT_VIA.completion, workerIds: [f.w.id], mode: 'all', phase: 'parked',
        outcomes: [], revisions: entry.revisions.map(({ taskId, revision }) => ({ workerId: taskId, revision })), wakeId: entry.id });
      const turns = turnEnds(f.p.id);
      const id = await f.progress('Worker progress u21m');
      await until(() => delivered(f.p.id, id) && prompted(runner, 'Worker progress u21m').length > 0);
      // The wake's footer names the open completion wait, which has no deadline.
      expect(prompted(runner, 'Worker progress u21m')).toEqual([expect.stringContaining(`Still open: worker wait ${entry.id} on 1 worker, no deadline.`)]);
      await until(() => turnEnds(f.p.id) > turns && parkedOn(f.p.id, workerWaits(f.p.id)[0]));
      expect(store.getRun(f.p.id)?.waits).toEqual([expect.objectContaining({ id: entry.id, via: WAIT_VIA.completion, phase: WAIT_PHASE.open })]);
      expect(inputsFor(f.p.id, entry.id)).toEqual([]);
      await expectPoolCapacity(runner, f.p.id, false);
      // The wait still ends on its own event, once.
      expect(manager.finish(f.w.id)).toBe(true);
      await until(() => settled(f.p.id, entry.id)?.phase === 'delivered' && prompted(runner, workerWake(entry)).length > 0);
      expect(inputsFor(f.p.id, entry.id)).toHaveLength(1);
      await until(() => store.getRun(f.p.id)?.status === 'waiting');
    });

    // Review round 1 (hearsay-tools/cezarion#1301): a blocked done never opens the completion wait
    // beside an open timer (U11), but the reverse order is reachable. A worker message wakes a parent
    // parked on its completion wait (U21m), and an explicit squawk_wait in that turn opens the
    // agent's timer beside it.
    it(`${runner} U21t an agent timer registered beside a completion-wait park keeps its deadline and wakes beside it`, async () => {
      checkpoint('u21t-completion-refusal');
      const { f, entry } = await completionParkOnMessenger(runner);
      const waitAt = async (phase: string, predicate: () => boolean) => {
        checkpoint(`u21t-${phase}`);
        await until(predicate, () => timeline(f.p.id));
      };
      let turns = turnEnds(f.p.id);
      const timerPrompt = toolCall('squawk_wait', { kind: WAIT_KIND.timer, seconds: 600, note: 'u21t explicit timer' });
      checkpoint('u21t-timer-admission');
      const id = await f.progress(timerPrompt);
      await waitAt('timer-native-prompt', () => prompted(runner, timerPrompt).length > 0);
      await waitAt('timer-delivery', () => delivered(f.p.id, id));
      await waitAt('timer-turn-end', () => turnEnds(f.p.id) > turns);
      await waitAt('timer-repark', () => parkedOn(f.p.id, waitOfKind(f.p.id, 'timer')));
      const timer = timed(waitOfKind(f.p.id, 'timer')!);
      expect(timer).toMatchObject({ via: WAIT_VIA.squawk_wait, note: 'u21t explicit timer' });
      expect(store.getRun(f.p.id)?.waits).toEqual([
        expect.objectContaining({ id: entry.id, via: WAIT_VIA.completion, phase: WAIT_PHASE.open }),
        expect.objectContaining({ id: timer.id, source: WAIT_SOURCE.agent, phase: WAIT_PHASE.open, deadline: timer.deadline }),
      ]);
      expect(workerWaits(f.p.id)[0]).not.toHaveProperty('deadline');
      // The timer wakes the parent once; the completion wait stays open, with no deadline.
      turns = turnEnds(f.p.id);
      fireTimer(timer.id);
      await waitAt('timer-wake-delivery', () => settled(f.p.id, timer.id)?.phase === 'delivered');
      await waitAt('timer-wake-native-prompt', () => prompted(runner, inputsFor(f.p.id, timer.id)[0]!.text).length > 0);
      await waitAt('timer-wake-turn-end', () => turnEnds(f.p.id) > turns);
      await waitAt('timer-wake-repark', () => parkedOn(f.p.id, workerWaits(f.p.id)[0]));
      expect(inputsFor(f.p.id, timer.id)).toHaveLength(1);
      expect(prompted(runner, inputsFor(f.p.id, timer.id)[0]!.text)).toEqual([expect.stringContaining(`Still open: worker wait ${entry.id} on 1 worker, no deadline.`)]);
      expect(store.getRun(f.p.id)?.waits).toEqual([expect.objectContaining({ id: entry.id, via: WAIT_VIA.completion, phase: WAIT_PHASE.open })]);
      expect(workerWaits(f.p.id)[0]).not.toHaveProperty('deadline');
      expect(inputsFor(f.p.id, entry.id)).toEqual([]);
      // The worker's settlement still resolves the completion wait, and it wakes the parent once.
      expect(manager.finish(f.w.id)).toBe(true);
      await waitAt('completion-wake-delivery', () => settled(f.p.id, entry.id)?.phase === 'delivered');
      await waitAt('completion-wake-native-prompt', () => prompted(runner, workerWake(entry)).length > 0);
      expect(inputsFor(f.p.id, entry.id)).toHaveLength(1);
      expect(prompted(runner, workerWake(entry))).toHaveLength(1);
      await waitAt('completion-wake-repark', () => store.getRun(f.p.id)?.status === 'waiting');
    });

  }
}
