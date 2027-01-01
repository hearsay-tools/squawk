import '../core-registries.testkit.ts';
import { proveCrossing } from '../core/maintenance-admission.testkit.ts';
import { testHome } from '../home/test-home.testkit.ts';
import { createRunInputSchema } from '@open-mercato/cezar-contract/runs';
import { expect, it } from 'vitest';
import { startSupervisedTask } from './task-actor-spawn.ts';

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
