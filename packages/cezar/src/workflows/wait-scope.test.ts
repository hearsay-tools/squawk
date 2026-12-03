import '../built-in-wait-kinds.testkit.ts';
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { RunRecord } from '@open-mercato/cezar-contract';
import { makeRunRecord, RUN_STATUS } from '@open-mercato/cezar-contract/test-factories.testkit';
import { makePeerWait, makeTimerWait, WAIT_PHASE, WAIT_VIA } from '@open-mercato/cezar-contract/wait-factories.testkit';
import { DelegationPolicyError, MessagingOffError } from '../core/delegation-error.ts';
import { delegationWaitRefusal, peerTaskWaitOf, resolveTaskWaitScope, runsAwaitingPeer } from './wait-scope.ts';
import { WAIT_KINDS } from './run/wait-kinds.ts';

// Pure task-wait scope and peer-wait lookup rules (E3, spec 2026-12-02-task-waits.md Decision 2).
const root = (over: Partial<RunRecord> = {}): RunRecord => makeRunRecord({ id: randomUUID(), status: RUN_STATUS.running,
  delegation: { role: 'root', permissions: ['spawn', 'wait'], receipts: [] }, ...over });
const lookup = (...runs: RunRecord[]) => (id: string) => runs.find(run => run.id === id);

describe('resolveTaskWaitScope and taskWaitEntry', () => {
  it('authorizes supervised and peer targets, defaults for by relation, and refuses mixing or message on supervised', () => {
    const a = root();
    const b = root({ delegation: undefined });
    const workerId = randomUUID();
    const worker = makeRunRecord({ id: workerId, status: RUN_STATUS.running,
      delegation: { role: 'worker', permissions: [], parentRunId: a.id, workspace: { ownerRunId: workerId, resourceId: randomUUID(), kind: 'owned-isolated', path: '/w', branch: 'w', baselineSha: 'a'.repeat(40) } } });
    const getRun = lookup(a, b, worker);

    expect(resolveTaskWaitScope(a, [worker.id], undefined, getRun)).toEqual({ relation: 'supervised', for: ['settled'] });
    expect(resolveTaskWaitScope(a, [worker.id], ['attention', 'settled'], getRun)).toEqual({ relation: 'supervised', for: ['attention', 'settled'] });
    expect(resolveTaskWaitScope(a, [b.id], undefined, getRun)).toEqual({ relation: 'peer', for: ['message', 'settled'] });
    expect(resolveTaskWaitScope(a, [b.id], ['attention'], getRun)).toEqual({ relation: 'peer', for: ['attention'] });

    expect(() => resolveTaskWaitScope(a, [worker.id], ['message'], getRun)).toThrow(expect.objectContaining({ code: 'invalid_input' }));
    expect(() => resolveTaskWaitScope(a, [worker.id, b.id], undefined, getRun)).toThrow(expect.objectContaining({ code: 'denied_scope' }));

    const entry = WAIT_KINDS.task.entry({
      ids: [b.id], mode: 'any', for: ['message', 'settled'], relation: 'peer',
      revisions: [{ taskId: b.id, revision: 0 }], timeoutSeconds: 600,
    }, WAIT_VIA['cez-message-wait'], Date.now(), 'turn-1');
    expect(entry).toMatchObject({ phase: WAIT_PHASE.open, ids: [b.id], relation: 'peer', for: ['message', 'settled'], timeoutSeconds: 600, via: WAIT_VIA['cez-message-wait'], turnId: 'turn-1' });
    expect(Date.parse(entry.deadline) - Date.parse(entry.registeredAt)).toBe(600_000);
  });

  it('refuses with denied_scope a worker peer registrant, itself, an unknown task and a family deleting its history', () => {
    const a = root(); const b = root();
    const worker = makeRunRecord({ id: randomUUID(), status: RUN_STATUS.running,
      delegation: { role: 'worker', permissions: [], parentRunId: a.id, workspace: { ownerRunId: 'w', resourceId: randomUUID(), kind: 'owned-isolated', path: '/w', branch: 'w', baselineSha: 'a'.repeat(40) } } });
    const deleting = root({ delegation: { role: 'root', permissions: [], receipts: [], historyDeletion: 'pending' } });
    const getRun = lookup(a, b, worker, deleting);
    expect(() => resolveTaskWaitScope(worker, [b.id], undefined, getRun)).toThrow(expect.objectContaining({ code: 'denied_scope' }));
    for (const ids of [[b.id, worker.id], [a.id], [randomUUID()], [deleting.id]]) {
      expect(() => resolveTaskWaitScope(a, ids, undefined, getRun)).toThrow(expect.objectContaining({ code: 'denied_scope' }));
    }
  });
});

describe('delegationWaitRefusal', () => {
  it('maps policy refusals onto tool codes', () => {
    const policy = (code: ConstructorParameters<typeof DelegationPolicyError>[0]) => new DelegationPolicyError(code, 'x');
    expect(delegationWaitRefusal(policy('denied_scope'), () => true)).toBe('denied_scope');
    expect(delegationWaitRefusal(policy('capacity_limit'), () => true)).toBe('capacity');
    expect(delegationWaitRefusal(policy('invalid_input'), () => true)).toBe('invalid_request');
    expect(delegationWaitRefusal(policy('incompatible_state'), () => true)).toBe('root_finish_pending');
    expect(delegationWaitRefusal(policy('incompatible_state'), () => false)).toBe('unavailable');
    expect(delegationWaitRefusal(new MessagingOffError(), () => true)).toBe('messaging_off');
    expect(() => delegationWaitRefusal(new Error('disk'), () => false)).toThrow('disk');
  });
});

describe('the runs that wait on a peer', () => {
  it('lists runs whose open peer task wait names it, and finds a settled wait by id', () => {
    const peer = randomUUID();
    const open = makePeerWait({ ids: [peer] });
    const settled = makePeerWait({ ids: [peer], phase: WAIT_PHASE.cancelled });
    const waiting = root({ waits: [open, makeTimerWait()] });
    const runs = () => [waiting, root({ lastWaits: [settled] }), root()];
    expect(runsAwaitingPeer(peer, runs)).toEqual([waiting.id]);
    expect(runsAwaitingPeer(root({ id: peer, status: RUN_STATUS.done }), runs)).toEqual([waiting.id]);
    // A live peer settles no wait, and the live set is not read for it.
    expect(runsAwaitingPeer(root({ id: peer }), () => { throw new Error('read'); })).toEqual([]);
    expect(peerTaskWaitOf(root({ lastWaits: [settled] }), settled.id)).toBe(settled);
    expect(() => peerTaskWaitOf(waiting, randomUUID())).toThrow(expect.objectContaining({ code: 'denied_scope' }));
  });
});
