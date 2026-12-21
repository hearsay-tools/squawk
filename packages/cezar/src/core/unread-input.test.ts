import '../built-in-run-slots.testkit.ts';
import { sealTestRunners } from './runner-registry.testkit.ts';
import { claudeRunner } from '../runners/claude/definition.ts';
import { codexRunner } from '../runners/codex/definition.ts';
import { opencodeRunner } from '../runners/opencode/definition.ts';
import { agentInputSchema } from '@open-mercato/cezar-contract/agent-input';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { AgentInput } from '@open-mercato/cezar-contract';
import type { RunStore } from '../runs/store.ts';
import type { RunManager } from '../workflows/run.ts';
import { fixtureWork, waitForProduct } from '../workflows/fixture-manager.testkit.ts';
import './created-runners.testkit.ts';
import { HARNESS_ADAPTERS } from './harness-parity-core.testkit.ts';
import { withOwnedInputRun } from './worker-parity-core.testkit.ts';
import { waitForRunWrite } from '../runs/lifecycle-listeners.testkit.ts';
import { fileIncludes } from '../file-text.testkit.ts';

sealTestRunners(claudeRunner, codexRunner, opencodeRunner);

// #505: accepted input a finished turn never read goes back to the queue and is
// submitted again; DONE and park never finish over it.
describe('unread agent input is resubmitted (#505)', () => {
  const late = (parentRunId: string): AgentInput => ({ id: randomUUID(), source: agentInputSchema.shape.source.enum.agent, parentRunId,
    text: 'mock:agent-echo late parent guidance', createdAt: new Date().toISOString() });

  /** The run is idle: parked, every input read, and no turn-end bookkeeping pending. That
   * bookkeeping is where unread input goes back to the queue, so a resubmission holds this false
   * until its own turn has ended. */
  const settled = (store: RunStore, manager: RunManager, runId: string): boolean => {
    const run = store.getRun(runId);
    return run?.status === 'waiting' && !!run.agentInputs?.every(input => !!input.consumedAt) &&
      ![...fixtureWork(manager).pending.values()].includes('recordTurnEnd');
  };

  /** A test-owned steer window: HSQ_MOCK_STEER_GATE holds the mock's steering window (the
   * steer-late tail, the steer-tool hold) open until `release`, so a mock timer never ends the
   * turn before the steer lands (hearsay-tools/squawk#3196). `gate` is the env value; `wire` is a
   * scratch file for mocks that record their requests. */
  const steerGate = () => {
    const dir = mkdtempSync(join(tmpdir(), 'cez-steer-gate-'));
    const gate = join(dir, 'release');
    return {
      gate,
      wire: join(dir, 'wire.ndjson'),
      release: (): void => { writeFileSync(gate, ''); },
      cleanup: (): void => { rmSync(dir, { recursive: true, force: true }); },
    };
  };

  it('codex resubmits a steer the finished turn never read, then reads it once', async () => {
    const { gate, release, cleanup } = steerGate();
    try {
      await withOwnedInputRun('codex', 'steer-late', async ({ store, manager, runId, parentRunId }) => {
        manager.enqueueOwnedRun(runId);
        await waitForProduct(manager, store, () => store.eventLog.readEvents(runId).some(e => e.type === 'text' && String(e.text).includes('late window')));
        const input = late(parentRunId);
        manager.steerWorker(runId, input);
        // The gated window is still open: the steer was accepted inside the turn.
        await waitForRunWrite(store.lifecycle, () => expect(store.getRun(runId)?.agentInputs?.[0]?.deliveredAt).toBeDefined());
        release();
        await waitForProduct(manager, store, () => !!store.getRun(runId)?.agentInputs?.[0]?.consumedAt, 15_000);
        expect(store.eventLog.readEvents(runId).some(e => e.type === 'note' && String(e.message).includes('did not read'))).toBe(true);
        // Codex marks it read when it enters the thread history, before the reply text lands.
        const echoes = () => store.eventLog.readEvents(runId).filter(e => e.type === 'text' && String(e.text).includes('late parent guidance'));
        await waitForProduct(manager, store, () => echoes().length > 0, 15_000);
        await waitForProduct(manager, store, () => settled(store, manager, runId), 15_000);
        expect(echoes()).toHaveLength(1);
      }, { env: { HSQ_MOCK_STEER_GATE: gate } });
    } finally { cleanup(); }
  }, 60_000);

  it('codex keeps a squawk_done session open until a resubmitted input is read', async () => {
    const adapter = HARNESS_ADAPTERS.codex as { scenarios: Record<string, string> };
    const original = adapter.scenarios['steer-late']!;
    adapter.scenarios['steer-late'] = 'mock:steer-late mock:late-cezar-done';
    const { gate, release, cleanup } = steerGate();
    try {
      await withOwnedInputRun('codex', 'steer-late', async ({ store, manager, runId, parentRunId }) => {
        manager.enqueueOwnedRun(runId);
        await waitForProduct(manager, store, () => store.eventLog.readEvents(runId).some(e => e.type === 'text' && String(e.text).includes('late window')));
        manager.steerWorker(runId, late(parentRunId));
        // The gated window is still open: the steer was accepted inside the turn.
        await waitForRunWrite(store.lifecycle, () => expect(store.getRun(runId)?.agentInputs?.[0]?.deliveredAt).toBeDefined());
        release();
        await waitForProduct(manager, store, () => !!store.getRun(runId)?.agentInputs?.[0]?.consumedAt, 15_000);
        await waitForProduct(manager, store, () => store.eventLog.readEvents(runId).some(e => e.type === 'text' && String(e.text).includes('late parent guidance')), 15_000);
        // The goal-achieved close never ran over the unread input.
        const closed = store.eventLog.readEvents(runId).findIndex(e => e.type === 'lifecycle' && String(e.message).includes('goal achieved'));
        const echoed = store.eventLog.readEvents(runId).findIndex(e => e.type === 'text' && String(e.text).includes('late parent guidance'));
        expect(echoed).toBeGreaterThan(-1);
        // The run did not close over the unread input: any close comes after it was read.
        expect(closed === -1 || closed > echoed).toBe(true);
        const reads = store.eventLog.readEvents(runId).filter(e => e.type === 'text' && String(e.text).includes('late parent guidance'));
        expect(reads).toHaveLength(1);
      }, { env: { HSQ_MOCK_STEER_GATE: gate } });
    } finally { adapter.scenarios['steer-late'] = original; cleanup(); }
  }, 60_000);

  it('claude replays accepted but unread input after a restart, and reads it', async () => {
    const { gate, release, cleanup } = steerGate();
    try {
      await withOwnedInputRun('claude', 'steer-tool', async fixture => {
        const { runId, parentRunId } = fixture;
        fixture.manager.enqueueOwnedRun(runId);
        await waitForProduct(fixture.manager, fixture.store, () => fixture.store.eventLog.readEvents(runId).some(e => e.type === 'tool-call'));
        const input = late(parentRunId);
        fixture.manager.steerWorker(runId, input);
        // The gated hold keeps the turn open: the steer was accepted inside it, and the restart
        // below ends the turn before the mock could read it. No timer decides.
        await waitForRunWrite(fixture.store.lifecycle, () => expect(fixture.store.getRun(runId)?.agentInputs?.[0]?.deliveredAt).toBeDefined());
        expect(fixture.store.getRun(runId)?.agentInputs?.[0]).toMatchObject({ awaitingRead: true });
        // The resumed session replays the steer-tool scenario, whose hold uses the same gate:
        // release it once the old session is gone and before the new one spawns.
        const { store, manager } = await fixture.restart(() => release());
        expect(store.getRun(runId)?.agentInputs?.[0]?.deliveredAt).toBeUndefined();
        if (!manager.isActive(runId)) expect(manager.continueRun(runId, { text: 'mock:agent-echo resume' }).ok).toBe(true);
        try {
          await waitForProduct(manager, store, () => !!store.getRun(runId)?.agentInputs?.[0]?.consumedAt, 15_000);
        } catch (error) {
          console.error('DEBUG run record:', JSON.stringify(store.getRun(runId), null, 2));
          console.error('DEBUG events:', JSON.stringify(store.eventLog.readEvents(runId), null, 2));
          throw error;
        }
        expect(store.getRun(runId)?.agentInputs?.[0]?.awaitingRead).toBeUndefined();
        // Re-delivered exactly once after the restart.
        const echoes = () => store.eventLog.readEvents(runId).filter(e => e.type === 'text' && String(e.text).includes('late parent guidance'));
        await waitForProduct(manager, store, () => echoes().length > 0, 15_000);
        await waitForProduct(manager, store, () => settled(store, manager, runId), 15_000);
        expect(echoes()).toHaveLength(1);
      }, { env: { HSQ_MOCK_STEER_GATE: gate } });
    } finally { cleanup(); }
  }, 60_000);

  it('codex returns input to the queue when its turn fails before anything read it (#505 review)', async () => {
    const saved = process.env.HSQ_MOCK_CODEX_NO_USER_ITEM; process.env.HSQ_MOCK_CODEX_NO_USER_ITEM = '1';
    try {
      await withOwnedInputRun('codex', 'baseline', async ({ store, manager, runId, parentRunId }) => {
        manager.enqueueOwnedRun(runId);
        await waitForProduct(manager, store, () => store.getRun(runId)?.status === 'waiting');
        const input: AgentInput = { id: randomUUID(), source: agentInputSchema.shape.source.enum.agent, parentRunId, text: 'mock:provider-error guidance', createdAt: new Date().toISOString() };
        manager.steerWorker(runId, input);
        await waitForProduct(manager, store, () => !manager.isActive(runId), 15_000);
        expect(store.getRun(runId)?.status).toBe('failed');
        // Never reported read: it is queued again, not shown as delivered.
        expect(store.getRun(runId)?.agentInputs).toEqual([input]);
      });
    } finally { if (saved === undefined) delete process.env.HSQ_MOCK_CODEX_NO_USER_ITEM; else process.env.HSQ_MOCK_CODEX_NO_USER_ITEM = saved; }
  }, 60_000);

  it('opencode resubmits input its lost-wake report retired while the POST was still unacknowledged (#505 review)', async () => {
    const { gate, wire, release, cleanup } = steerGate();
    try {
      await withOwnedInputRun('opencode', 'steer-late', async ({ store, manager, runId, parentRunId }) => {
        manager.enqueueOwnedRun(runId);
        await waitForProduct(manager, store, () => store.eventLog.readEvents(runId).some(e => e.type === 'text' && String(e.text).includes('late window')));
        manager.steerWorker(runId, late(parentRunId));
        // The steer POST is on the mock's request wire while the gated window still holds the
        // turn; its acknowledgement is deliberately still pending,
        // so the delivery checkpoint cannot be the release signal here.
        await fileIncludes(wire, 'late parent guidance');
        release();
        await waitForProduct(manager, store, () => !!store.getRun(runId)?.agentInputs?.[0]?.consumedAt, 20_000);
        await waitForProduct(manager, store, () => store.getRun(runId)?.status === 'waiting', 20_000);
      }, { env: { HSQ_MOCK_OPENCODE_STEER_ACK_MS: '3000', HSQ_MOCK_STEER_GATE: gate, HSQ_MOCK_ARGS_FILE: wire } });
    } finally { cleanup(); }
  }, 60_000);

  it('codex never closes a squawk_done session as done when requeueing unread input fails (#505 local review)', async () => {
    const adapter = HARNESS_ADAPTERS.codex as { scenarios: Record<string, string> };
    const original = adapter.scenarios['steer-late']!;
    adapter.scenarios['steer-late'] = 'mock:steer-late mock:late-cezar-done';
    const { gate, release, cleanup } = steerGate();
    try {
      await withOwnedInputRun('codex', 'steer-late', async ({ store, manager, runId, parentRunId }) => {
        const commit = store.commitOutcome.bind(store);
        vi.spyOn(store, 'commitOutcome').mockImplementation((id, outcomes, ...rest) => {
          if ([outcomes].flat().some(outcome => outcome.kind === 'requeued')) throw new Error('disk full');
          return commit(id, outcomes, ...rest);
        });
        manager.enqueueOwnedRun(runId);
        await waitForProduct(manager, store, () => store.eventLog.readEvents(runId).some(e => e.type === 'text' && String(e.text).includes('late window')));
        manager.steerWorker(runId, late(parentRunId));
        // The gated window is still open: the steer was accepted inside the turn, so the turn's
        // end requeues it and reaches the injected requeue failure, never a fresh turn's read.
        await waitForRunWrite(store.lifecycle, () => expect(store.getRun(runId)?.agentInputs?.[0]?.deliveredAt).toBeDefined());
        release();
        await waitForProduct(manager, store, () => !manager.isActive(runId), 15_000);
        expect(store.getRun(runId)?.status).toBe('failed');
        expect(store.eventLog.readEvents(runId).some(e => e.type === 'error' && String(e.message).includes('requeue'))).toBe(true);
      }, { env: { HSQ_MOCK_STEER_GATE: gate } });
    } finally { adapter.scenarios['steer-late'] = original; vi.restoreAllMocks(); cleanup(); }
  }, 60_000);
});
