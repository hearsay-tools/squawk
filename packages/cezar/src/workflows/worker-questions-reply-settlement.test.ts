import '../features/conversations/boot.testkit.ts';
import { sealTestRunners } from '../core/runner-registry.testkit.ts';
import { testHome } from '../home/test-home.testkit.ts';
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { CredentialRegistry } from '../core/session-credentials.ts';
import { DelegationPolicyError } from '../core/delegation-error.ts';
import { TaskSessionClient as DelegationService } from '../server/task-session-client.testkit.ts';
import { QUICK_TASK_WORKFLOW } from './types.ts';
import { eventCheckpoint, manager, restart, root, semaphore, store, until, waitOf } from './worker-wait-claude.testkit.ts';
import { eventsOf, closedAs, noHumanCard, askedPair, answered, questionCardOf, said, useWorkerQuestionsFixture } from './worker-questions.testkit.ts';

sealTestRunners();

describe("worker questions route to the parent (hearsay-tools/cezarion#505)", { timeout: 45_000 }, () => {
  useWorkerQuestionsFixture();

// hearsay-tools/cezarion#2410: the question ends with the worker that asked it. Its parent is live,
  // so a Continue goes ahead, as a plain Continue rather than an answer.
  it('closes the question when the asking worker itself stops', async () => {
    const f = await askedPair();
    f.close();
    manager.cancel(f.w.id);
    await until(() => closedAs(f.w.id).length === 1);
    expect(closedAs(f.w.id)).toEqual(['worker-stopped']);
    noHumanCard(f.w.id);
    await until(() => !manager.isActive(f.w.id));
    expect(manager.continueRun(f.w.id, { text: 'mock:agent-echo plain continue' })).toEqual({ ok: true });
    await until(() => said(f.w.id, 'plain continue'));
    expect(eventsOf(f.w.id, 'human-input-delivered')).toEqual([]);
  });

// A reply waiting for capacity does not outlive its cancelled parent (hearsay-tools/cezarion#2410).
  // hearsay-tools/squawk#5226: the reply submits the worker's question card at once; its outcome is
  // the barrier's wake, which waits for admission and dies with the worker.
  it('drops the answered question card\'s wake when the parent is cancelled while it waits for admission', async () => {
    const f = await askedPair();
    try {
      const blocker = manager.startRun(QUICK_TASK_WORKFLOW, { task: 'mock:slow', runner: 'claude' });
      await until(() => store.getRun(blocker.id)?.status === 'running' && semaphore.busy() === 1);
      await f.reply('mock:agent-echo Use the parser');
      // oxlint-disable-next-line cez/test-enum-literal -- a card phase; cards export no phase constants
      expect(questionCardOf(f.w.id, f.askSeq)).toMatchObject({ phase: 'submitted', resolvedBy: 'parent' });
      expect(answered(f.w.id)).toEqual([expect.objectContaining({ askSeq: f.askSeq })]);
      manager.cancel(f.p.id);
      await until(() => store.getRun(f.w.id)?.status === 'cancelled');
      manager.cancel(blocker.id);
      await until(() => !manager.isActive(f.w.id) && !manager.isActive(blocker.id));
      expect(said(f.w.id, 'Use the parser')).toBe(false);
      noHumanCard(f.w.id);
    } finally { f.close(); }
  });

// hearsay-tools/cezarion#1235: the parked wait is a list entry, and the answer that reopens the
  // closed session withdraws nothing.
  it('leaves an earlier wait open when the answer reopens a closed worker session', async () => {
    const f = await askedPair();
    const request = randomUUID();
    const credentials = new CredentialRegistry();
    try {
      const workerCaller = credentials.authenticate(credentials.issue('project', f.w.id, randomUUID()))!;
      // oxlint-disable-next-line cez/test-enum-literal -- conversation message kind, not WaitKind
      await f.service.send(workerCaller, { id: request, recipientRunId: f.p.id, kind: 'request', text: 'Which module? mock:hold', timeoutSeconds: 600 });
    } finally { credentials.close(); }
    const delegation = store.getRun(f.w.id)!.delegation!;
    if (delegation.role !== 'worker') throw Error('missing worker');
    store.commitDelegation([{ id: f.w.id, delegation: { ...delegation, wait: { id: randomUUID(), workerIds: [], requestIds: [request], outcomes: [],
      deadline: new Date(Date.now() + 600_000).toISOString(), phase: 'parked' } } }]);
    f.close();
    await restart(false, undefined, eventCheckpoint());
    const credentials2 = new CredentialRegistry();
    try {
      const parentCaller = credentials2.authenticate(credentials2.issue('project', f.p.id, randomUUID()))!;
      const service = new DelegationService();
      service.registerProject({ home: testHome(), id: 'project', root, store, manager });
      await until(() => ['running', 'waiting'].includes(store.getRun(f.p.id)?.status ?? '') && store.getRun(f.w.id)?.status === 'waiting' && !manager.isActive(f.w.id));
      await service.answer(parentCaller, { workerId: f.w.id }, { askSeq: f.askSeq, text: 'mock:agent-echo Use the parser' });
      await until(() => answered(f.w.id).length === 1);
      expect(waitOf(store.getRun(f.w.id))?.requestIds).toEqual([request]);
      expect(answered(f.w.id)[0]).toMatchObject({ answer: 'mock:agent-echo Use the parser' });
    } finally { credentials2.close(); }
  });

it('refuses an answer the stopping worker can no longer receive', async () => {
    const f = await askedPair();
    try {
      manager.cancel(f.w.id);
      await expect(f.reply('mock:agent-echo Use the parser')).rejects.toSatisfy(error =>
        error instanceof DelegationPolicyError && error.code === 'incompatible_state');
      await until(() => closedAs(f.w.id).length === 1);
      expect(closedAs(f.w.id)).toEqual(['worker-stopped']);
    } finally { f.close(); }
  });

// hearsay-tools/squawk#5226: the reply submits the worker's question card at once. A stop before
  // its wake is admitted drops the wake: no later turn reads the answer, and a plain Continue goes ahead.
  it('drops the answered question card\'s wake when the worker stops before it lands', async () => {
    const f = await askedPair();
    try {
      const blocker = manager.startRun(QUICK_TASK_WORKFLOW, { task: 'mock:slow', runner: 'claude' });
      await until(() => store.getRun(blocker.id)?.status === 'running' && semaphore.busy() === 1);
      await f.reply('mock:agent-echo Use the parser');
      // oxlint-disable-next-line cez/test-enum-literal -- a card phase; cards export no phase constants
      expect(questionCardOf(f.w.id, f.askSeq)).toMatchObject({ phase: 'submitted', resolvedBy: 'parent' });
      manager.cancel(f.w.id);
      await until(() => store.getRun(f.w.id)?.status === 'cancelled');
      manager.cancel(blocker.id);
      await until(() => !manager.isActive(f.w.id) && !manager.isActive(blocker.id));
      expect(answered(f.w.id)).toHaveLength(1);
      noHumanCard(f.w.id);
      expect(manager.continueRun(f.w.id, { text: 'mock:agent-echo plain continue' })).toEqual({ ok: true });
      await until(() => said(f.w.id, 'plain continue') && store.getRun(f.w.id)?.status === 'waiting');
      expect(said(f.w.id, 'Use the parser')).toBe(false);
      // The barrier's wake that carried the answer was never delivered.
      const wake = questionCardOf(f.w.id, f.askSeq)!.waitId!;
      expect(store.getRun(f.w.id)?.agentInputs?.find(input => input.id === wake)?.deliveredAt).toBeUndefined();
    } finally { f.close(); }
  });
});
