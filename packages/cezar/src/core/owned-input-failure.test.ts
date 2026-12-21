import { sealTestRunners } from './runner-registry.testkit.ts';
import { claudeRunner } from '../runners/claude/definition.ts';
import { opencodeRunner } from '../runners/opencode/definition.ts';
import { captureSessions } from '../workflows/runner-session-capture.testkit.ts';
import { agentInputSchema } from '@open-mercato/cezar-contract/agent-input';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import type { AgentSession } from './agent-runner.ts';
import { OpencodeServerRunner } from '../runners/opencode/opencode-server-runner.ts';
import './created-runners.testkit.ts';
import { withOwnedInputRun } from './worker-parity-core.testkit.ts';
import { waitForProduct } from '../workflows/fixture-manager.testkit.ts';
import { blockRunWrites, muteLockedDatabaseLogs } from '../runs/run-store.testkit.ts';

sealTestRunners(claudeRunner, opencodeRunner);

type Fixture = Parameters<Parameters<typeof withOwnedInputRun>[2]>[0];

async function openSession(fixture: Fixture, mode: 'fresh' | 'continuation'): Promise<void> {
  const { manager, store, runId } = fixture;
  manager.enqueueOwnedRun(runId);
  await waitForProduct(manager, store, () => store.getRun(runId)?.status === 'waiting');
  if (mode === 'continuation') {
    manager.finish(runId);
    await waitForProduct(manager, store, () => !manager.isActive(runId));
    expect(manager.continueRun(runId, { text: 'continue baseline' }).ok).toBe(true);
    await waitForProduct(manager, store, () => manager.isActive(runId) && store.getRun(runId)?.status === 'waiting');
  }
  // The idle worker parks on Squawk's fallback question, notifying its supervisor
  // (hearsay-tools/cezarion#1301, hearsay-tools/squawk#4779).
  await waitForProduct(manager, store, () => store.eventLog.readEvents(runId).some(event => event.type === 'supervisor-question-notified'));
}

/** The checkpoint now follows the real HTTP ACK, so the previous fixture's
 * same-request fetch failure is impossible. Inject a secondary callback at the
 * observed interrupt instead; the ACK and disk fault themselves remain real. */
it.each(['fresh', 'continuation'] as const)('%s acknowledged input checkpoint remains primary over a later session error', async mode => {
  let ownedSession: AgentSession;
  const start = OpencodeServerRunner.prototype.startSession;
  let emitError: (() => void) | undefined;
  const spy = vi.spyOn(OpencodeServerRunner.prototype, 'startSession').mockImplementation(function (this: OpencodeServerRunner, spec, onEvent, opts) {
    emitError = () => onEvent?.({ type: 'error', message: 'opencode: agent input failed: later transport failure' });
    ownedSession = start.call(this, spec, onEvent, opts);
    return ownedSession;
  });
  try {
    await withOwnedInputRun('opencode', 'baseline', async fixture => {
      await openSession(fixture, mode);
      const { store, manager, runId, repoRoot, parentRunId } = fixture;
      const session = ownedSession!;
      const interrupt = session.interrupt.bind(session);
      const checkpointReports = () => store.eventLog.readEvents(runId).filter(event => event.type === 'error' &&
        typeof event.message === 'string' && event.message.includes('agent input delivery checkpoint failed'));
      const reportsAtInterrupt: number[] = [];
      // The interrupt spy injects the later error once; the test waits on that call.
      let injected = false;
      let markInjected!: () => void;
      const injection = new Promise<void>(resolve => { markInjected = resolve; });
      vi.spyOn(session, 'interrupt').mockImplementation(() => {
        reportsAtInterrupt.push(checkpointReports().length);
        expect(checkpointReports()).toEqual([]);
        if (!injected) { injected = true; emitError?.(); markInjected(); }
        interrupt();
        expect(checkpointReports()).toEqual([]);
      });
      store.persistence.flush();
      let unblock: (() => void) | undefined;
      // The input supersedes that question with a write to the parent's conversation first; the
      // failure injected here is the input's own delivery checkpoint, after it.
      const observe = ({ event }: { event: { type: string; reason?: unknown } }) => {
        if (event.type === 'human-ask-closed' && event.reason === 'superseded') unblock ??= blockRunWrites(join(repoRoot, '.ai/squawk'));
      };
      const input = { id: randomUUID(), source: agentInputSchema.shape.source.enum.agent, parentRunId, text: 'mock:hold', createdAt: new Date().toISOString() };
      const stopObserve = store.lifecycle.subscribe({ 'run.event': observe });
      const unmute = muteLockedDatabaseLogs();
      try {
        expect(manager.steerWorker(runId, input)).toBe('queued');
        await injection;
        unblock?.();
        await waitForProduct(manager, store, () => !manager.isActive(runId));
        const errors = store.eventLog.readEvents(runId).filter(event => event.type === 'error').map(event => event.message);
        expect(reportsAtInterrupt.length).toBeGreaterThan(0);
        expect(reportsAtInterrupt.every(count => count === 0)).toBe(true);
        expect(checkpointReports()).toHaveLength(1);
        expect(errors).toContain('opencode: agent input failed: later transport failure');
        expect(store.getRun(runId)?.status).toBe('failed');
        expect(store.getRun(runId)?.agentInputs).toEqual([input]);
        expect(store.getRun(runId)?.error).toContain('agent input delivery checkpoint failed');
      } finally {
        stopObserve();
        unblock?.();
        unmute();
      }
    });
  } finally { spy.mockRestore(); }
}, 60_000);

it.each(['fresh', 'continuation'] as const)('%s provider failure is recorded before the real session interrupt', async mode => {
  const sessionOf = captureSessions();
  await withOwnedInputRun('opencode', 'baseline', async fixture => {
    await openSession(fixture, mode);
    const { store, manager, runId } = fixture;
    const session = sessionOf(runId);
    const interrupt = session.interrupt.bind(session);
    let observedProviderInterrupt = false;
    vi.spyOn(session, 'interrupt').mockImplementation(() => {
      observedProviderInterrupt = true;
      expect(store.eventLog.readEvents(runId).some(event => event.type === 'error' &&
        typeof event.message === 'string' && event.message.includes('invalid_request_error'))).toBe(true);
      interrupt();
    });
    expect(manager.sendMessage(runId, [{ type: 'text', text: 'mock:provider-error' }])).toBe(true);
    await waitForProduct(manager, store, () => !manager.isActive(runId));
    expect(observedProviderInterrupt).toBe(true);
    expect(store.eventLog.readEvents(runId).some(event => event.type === 'error' && typeof event.message === 'string' && event.message.includes('invalid_request_error'))).toBe(true);
    expect(store.getRun(runId)?.status).toBe('failed');
    expect(store.getRun(runId)?.error).toContain('(HTTP 400)');
  });
}, 60_000);
