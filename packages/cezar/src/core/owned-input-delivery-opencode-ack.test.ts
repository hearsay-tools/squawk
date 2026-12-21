import { sealTestRunners } from './runner-registry.testkit.ts';
import { claudeRunner } from '../runners/claude/definition.ts';
import { opencodeRunner } from '../runners/opencode/definition.ts';
import { agentInputSchema } from '@open-mercato/cezar-contract/agent-input';

import { randomUUID } from 'node:crypto';

import { expect, it } from 'vitest';
import { withHeldAck } from './owned-input-delivery.testkit.ts';

import './created-runners.testkit.ts';
import { withOwnedInputRun } from './worker-parity-core.testkit.ts';
import { waitForProduct } from '../workflows/fixture-manager.testkit.ts';

sealTestRunners(claudeRunner, opencodeRunner);

const delivered = (input: object, stored: { consumedAt?: string | undefined; awaitingRead?: true | undefined } | undefined) =>
  ({ ...input, deliveredAt: expect.any(String), ...(stored?.consumedAt ? { consumedAt: expect.any(String) } : {}),
    ...(stored?.awaitingRead ? { awaitingRead: true } : {}) });
it.each(['fresh', 'continuation'] as const)('opencode %s provider failure before HTTP ACK retains the accepted input receipt', async mode => {
  await withHeldAck('opencode', async release => {
    await withOwnedInputRun('opencode', 'baseline', async ({ store, manager, runId, parentRunId }) => {
      manager.enqueueOwnedRun(runId);
      await waitForProduct(manager, store, () => store.getRun(runId)?.status === 'waiting');
      if (mode === 'continuation') {
        manager.finish(runId);
        await waitForProduct(manager, store, () => !manager.isActive(runId));
        expect(manager.continueRun(runId, { text: 'baseline continuation' }).ok).toBe(true);
        await waitForProduct(manager, store, () => manager.isActive(runId) && store.getRun(runId)?.status === 'waiting');
      }
      const input = { id: randomUUID(), source: agentInputSchema.shape.source.enum.agent, parentRunId,
        text: 'mock:provider-error', createdAt: new Date().toISOString() };
      expect(manager.steerWorker(runId, input)).toBe('queued');
      await waitForProduct(manager, store, () => store.eventLog.readEvents(runId).some(event => event.type === 'session.error'));
      release();
      await waitForProduct(manager, store, () => !manager.isActive(runId));
      expect(store.getRun(runId)?.status).toBe('failed');
      expect(store.getRun(runId)?.agentInputs).toEqual([delivered(input, store.getRun(runId)?.agentInputs?.[0])]);
      expect(store.eventLog.readEvents(runId).filter(event => event.type === 'agent-input')).toHaveLength(1);
    });
  }, 'mock:provider-error');
}, 60_000);
