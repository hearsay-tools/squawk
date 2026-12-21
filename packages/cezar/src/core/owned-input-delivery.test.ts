import '../built-in-run-slots.testkit.ts';
import { runnerDefinition } from './runner-registry.ts';
import { agentInputSchema } from '@open-mercato/cezar-contract/agent-input';
import { fixtureWork } from '../workflows/fixture-cleanup.testkit.ts';
import { randomUUID } from 'node:crypto';

import { expect, it } from 'vitest';
import { runnersWhere } from './runner-facts.ts';
import { untilInFlightWithHeldAck, withDelayedAck } from './owned-input-delivery.testkit.ts';

import { withOwnedInputRun } from './worker-parity.testkit.ts';
import { waitForProduct } from '../workflows/fixture-manager.testkit.ts';
import { thenSay, toolCall } from '../workflows/waits-parity.testkit.ts';
const delivered = (input: object, stored: { consumedAt?: string | undefined; awaitingRead?: true | undefined } | undefined) =>
  ({ ...input, deliveredAt: expect.any(String), ...(stored?.consumedAt ? { consumedAt: expect.any(String) } : {}),
    ...(stored?.awaitingRead ? { awaitingRead: true } : {}) });
for (const backend of runnersWhere(facts => facts.inputDelivery.acknowledgement === 'response')) {
  it(`${backend} delayed ACK keeps the in-flight input in the 32 cap and merges concurrent queue writes exactly once`, async () => {
    await withDelayedAck(backend, async (release, held) => {
      await withOwnedInputRun(backend, 'baseline', async ({ store, manager, runId, parentRunId }) => {
        manager.enqueueOwnedRun(runId);
        await waitForProduct(manager, store, () => store.getRun(runId)?.status === 'waiting');
        const makeInput = (text: string) => ({ id: randomUUID(), source: agentInputSchema.shape.source.enum.agent, parentRunId, text, createdAt: new Date().toISOString() });
        const first = makeInput('mock:agent-echo delay-owned-ack first');
        expect(manager.steerWorker(runId, first)).toBe('queued');
        await untilInFlightWithHeldAck(backend, held, store, runId, 'delay-owned-ack first');
        const rest = Array.from({ length: 31 }, (_, i) => makeInput(`mock:agent-echo next ${i}`));
        for (const input of rest) expect(manager.steerWorker(runId, input)).toBe('queued');
        expect(() => manager.steerWorker(runId, makeInput('over cap'))).toThrow(/capacity/i);
        expect(store.getRun(runId)?.agentInputs).toEqual([first, ...rest]);
        expect(store.eventLog.readEvents(runId).filter(e => e.type === 'text' && String(e.text).includes('mock:agent-echo next'))).toHaveLength(0);
        release();
        await waitForProduct(manager, store, () => store.getRun(runId)?.agentInputs?.every(input => !!input.deliveredAt) === true);
        await waitForProduct(manager, store, () => store.getRun(runId)?.status === 'waiting');
        expect(store.getRun(runId)?.agentInputs?.map(input => input.id)).toEqual([first, ...rest].map(input => input.id));
        expect(store.eventLog.readEvents(runId).filter(e => e.type === 'agent-input')).toHaveLength(32);
        expect(store.eventLog.readEvents(runId).filter(e => e.type === 'text' && String(e.text).includes('delay-owned-ack first'))).toHaveLength(1);
      });
    });
  }, 60_000);

  it(`${backend} automatic steerWorker DONE before ACK closes only after acceptance without needing a phantom turn`, async () => {
    await withDelayedAck(backend, async (release, held) => {
      await withOwnedInputRun(backend, 'baseline', async ({ store, manager, runId, parentRunId }) => {
        manager.enqueueOwnedRun(runId);
        await waitForProduct(manager, store, () => store.getRun(runId)?.status === 'waiting');
        // An accepted squawk_done in the turn whose input ACK the fixture holds ('delay-owned-ack').
        const input = { id: randomUUID(), source: agentInputSchema.shape.source.enum.agent, parentRunId,
          text: `delay-owned-ack ${toolCall('squawk_done', {})} ${thenSay('delay-owned-ack finished')}`, createdAt: new Date().toISOString() };
        const session = [...fixtureWork(manager).liveSessions][0]!;
        const turns = store.eventLog.readEvents(runId).filter(event => event.type === 'turn-end').length;
        expect(manager.steerWorker(runId, input)).toBe('queued');
        // bound: the held-ACK turn must end before checking that DONE still waits for acceptance.
        if (runnerDefinition(backend).mock.promptResponseEndsTurn) {
          // The turn's first agent work acknowledges the input, so its held turn has not run yet.
          await held.when();
          expect(store.eventLog.readEvents(runId).filter(event => event.type === 'turn-end')).toHaveLength(turns);
        } else {
          await waitForProduct(manager, store, () => store.eventLog.readEvents(runId).filter(event => event.type === 'turn-end').length > turns);
        }
        expect(manager.isActive(runId)).toBe(true);
        expect(session.open).toBe(true);
        expect(store.getRun(runId)?.agentInputs ?? []).toEqual([input]);
        release();
        await waitForProduct(manager, store, () => !manager.isActive(runId));
        expect(['done', 'review']).toContain(store.getRun(runId)?.status);
        expect(store.getRun(runId)?.agentInputs ?? []).toEqual([delivered(input, store.getRun(runId)?.agentInputs?.[0])]);
      });
    });
  }, 60_000);
}
