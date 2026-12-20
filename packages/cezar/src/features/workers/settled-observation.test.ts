import { sealTestRunners } from '../../core/runner-registry.testkit.ts';
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RUN_STATUS } from '@open-mercato/cezar-contract/test-factories.testkit';
import { setRunStatus } from '../../runs/run-store.testkit.ts';
import { fixture } from './service.testkit.ts';

sealTestRunners();

describe('worker settlement observations (hearsay-tools/squawk#3901)', () => {
  let f: ReturnType<typeof fixture>;
  afterEach(async () => { await f?.close(); vi.restoreAllMocks(); });

  async function worker() {
    f = fixture();
    const { workerId } = await f.service.spawn(f.caller, { task: 'work', baseline: 'HEAD', requestId: randomUUID() });
    f.manager.cancel(workerId);
    // bound: drain the scheduler entry before seeding a session's private completion state.
    expect(await f.manager.awaitRunTermination(workerId, 8_000)).toBe(true);
    return workerId;
  }

  it('collect sees termination completed during its evidence read at the same revision as inspect and list', async () => {
    const workerId = await worker();
    const generation = f.store.taskExecutions.commitTaskExecutionStart(workerId, { subject: 'worker' });
    setRunStatus(f.store, workerId, RUN_STATUS.review);
    const originalSourceDataDir = f.store.claims.sourceDataDir.bind(f.store.claims);
    vi.spyOn(f.store.claims, 'sourceDataDir').mockImplementationOnce((id) => {
      expect(f.store.taskExecutions.readTaskExecution(workerId)?.phase).toBe('starting');
      f.store.taskExecutions.commitTaskExecutionComplete(workerId, generation);
      return originalSourceDataDir(id);
    });
    const collected = await f.service.collect(f.caller, { workerId });
    const inspected = await f.service.inspect(f.caller, { workerId });
    const listed = (await f.service.list(f.caller, {})).workers[0]!;
    expect(collected.revision).toBe(listed.revision);
    expect(listed.settled).toBe(true);
    expect(collected).toMatchObject({ settled: true, partial: false });
    expect(inspected).toMatchObject({ settled: true });
  });

  it('keeps every observation unsettled until private termination is proven', async () => {
    const workerId = await worker();
    const generation = f.store.taskExecutions.commitTaskExecutionStart(workerId, { subject: 'worker' });
    setRunStatus(f.store, workerId, RUN_STATUS.cancelled);
    expect(await f.service.inspect(f.caller, { workerId })).toMatchObject({ settled: false });
    expect((await f.service.list(f.caller, {})).workers[0]).toMatchObject({ settled: false });
    expect(await f.service.collect(f.caller, { workerId })).toMatchObject({ settled: false, partial: true });
    f.store.taskExecutions.commitTaskExecutionComplete(workerId, generation);
  });
});
