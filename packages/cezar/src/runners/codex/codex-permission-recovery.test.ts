import { BUILT_IN_RUNNER_IDS } from '../../core/built-in-runner-ids.testkit.ts';
import { RUN_STATUS } from '@open-mercato/cezar-contract/test-factories.testkit';
import { describe, expect, it } from 'vitest';
import { exemptionFor, HARNESS_ADAPTERS } from '../../core/harness-parity.testkit.ts';
import { withOwnedInputRun } from '../../core/worker-parity.testkit.ts';
import { waitForProduct } from '../../workflows/fixture-manager.testkit.ts';

/** P1 restart extension: native permission waits are unfinished turns, including owned workers. */
describe('native permission recovery (hearsay-tools/cezarion#1049)', () => {
  for (const backend of BUILT_IN_RUNNER_IDS) {
    const exemption = exemptionFor('P1', backend);
    if (exemption) {
      it(`${backend} P1 recovery exemption — ${exemption.reason}`, () => {
        expect(exemption.kind).toBe('scenario-unconstructible');
        expect(HARNESS_ADAPTERS[backend]!.scenarios.approval).toBeUndefined();
      });
      continue;
    }
    it(`${backend} P1 recovers an owned permission wait without reporting unfinished work as done`, async () => {
      await withOwnedInputRun(backend, 'approval', async fixture => {
        // The backend receives this prompt on resume too, so its native mock requests
        // a fresh approval instead of treating recovery as the baseline scenario.
        fixture.store.updateRun(fixture.runId, { systemPrompt: 'mock:approval' });
        fixture.manager.enqueueOwnedRun(fixture.runId);
        await waitForProduct(fixture.manager, fixture.store, () => fixture.store.eventLog.readEvents(fixture.runId).some(event => event.type === 'permission.requested'));
        const original = fixture.store.eventLog.readEvents(fixture.runId).find(event => event.type === 'permission.requested')!;
        const originalOption = (original.options as Array<{ id: string }>)[0]!;
        expect(fixture.store.getRun(fixture.runId)).toMatchObject({ status: RUN_STATUS.waiting, hasPendingPermission: true });

        const recovered = await fixture.restart();
        expect(recovered.store.getRun(fixture.runId)?.status).not.toBe('done');
        expect(recovered.store.getRun(fixture.runId)?.status).not.toBe('review');
        expect(recovered.manager.respondPermission(fixture.runId, original.requestId as string, originalOption.id)).toBe(false);
        await waitForProduct(recovered.manager, recovered.store, () => recovered.store.eventLog.readEvents(fixture.runId).filter(event => event.type === 'permission.requested').length === 2);
        const next = recovered.store.eventLog.readEvents(fixture.runId).filter(event => event.type === 'permission.requested')[1]!;
        expect(next.requestId).not.toBe(original.requestId);
        expect(recovered.store.getRun(fixture.runId)).toMatchObject({ status: RUN_STATUS.waiting, hasPendingPermission: true });
        const { pick } = HARNESS_ADAPTERS[backend]!.approvalDecisions![0]!;
        const decline = (next.options as Array<{ id: string; label: string }>).find(option => option.label.toLowerCase().includes(pick))!;
        expect(recovered.manager.respondPermission(fixture.runId, next.requestId as string, decline.id)).toBe(true);
        await waitForProduct(recovered.manager, recovered.store, () => !recovered.manager.isActive(fixture.runId));
        expect(recovered.store.getRun(fixture.runId)?.status).toBe('done');
      });
    }, 45_000);
  }
});
