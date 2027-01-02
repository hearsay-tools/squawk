import { proveCrossing } from '../core/maintenance-admission.testkit.ts';
import { testHome } from '../home/test-home.testkit.ts';
import { createRunInputSchema } from '@open-mercato/cezar-contract/runs';
import { randomUUID } from 'node:crypto';
import { fixture } from '../features/workers/service.testkit.ts';
import { sealTestRunners } from '../core/runner-registry.testkit.ts';
import { expect, it, vi } from 'vitest';
import { startSupervisedTask } from './task-actor-spawn.ts';

sealTestRunners();

it('refuses a timer wake-up limit on a task that a task starts (hearsay-tools/squawk#188)', async () => {
  const project = { id: 'project' } as Parameters<typeof startSupervisedTask>[0];
  const caller = { runId: 'run' } as Parameters<typeof startSupervisedTask>[1];
  await expect(startSupervisedTask(project, caller, createRunInputSchema.parse({ task: 'poll', workflow: 'quick-task', wakeLimit: 'none' }))).rejects.toMatchObject({
    code: 'invalid_input', message: 'Only the user sets wakeLimit; a worker keeps the default wake-up limit',
  });
});

it('prevents a stop while an owned caller waits for serialized validation', async () => {
  const home = testHome();
  const project = { id: 'project', home, store: { getRun: () => undefined } } as unknown as Parameters<typeof startSupervisedTask>[0];
  const caller = { runId: 'absent' } as Parameters<typeof startSupervisedTask>[1];
  const pending = startSupervisedTask(project, caller, createRunInputSchema.parse({ task: 'worker', workflow: 'quick-task' }));
  proveCrossing(home);
  await expect(pending).rejects.toMatchObject({ code: 'denied_scope' });
});

it('schedules the committed worker once even when the checkpoint read fails', async () => {
  const f = fixture();
  const request = { task: 'worker', baseline: 'HEAD', requestId: randomUUID() };
  const enqueue = vi.spyOn(f.manager, 'enqueueOwnedRun');
  const read = vi.spyOn(f.store.maintenance, 'admissionOrder').mockImplementation(() => { throw new Error('unavailable'); });
  try {
    await expect(f.service.spawn(f.caller, request)).rejects.toThrow(/maintenance state is unavailable/i);
    const [id] = f.store.queries.listWorkerIds();
    expect(id).toBeDefined();
    expect(f.manager.isActive(id!)).toBe(true);
    await expect(f.service.spawn(f.caller, request)).rejects.toThrow(/maintenance state is unavailable/i);
    read.mockRestore();
    expect(f.store.maintenance.admissionOrder(id!)).toBeDefined();
    expect((await f.service.spawn(f.caller, request)).workerId).toBe(id);
    expect(enqueue).toHaveBeenCalledOnce();
    expect(f.store.queries.listWorkerIds()).toEqual([id]);
  } finally { vi.restoreAllMocks(); await f.close(); }
});
