import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RUN_STATUS, makeRunRecord } from '@open-mercato/cezar-contract/test-factories.testkit';
import {
  WAIT_KIND,
  WAIT_PHASE,
  WAIT_SOURCE,
  WAIT_VIA,
  makeCardWait,
  makeHumanWait,
  makePeerWait,
  makePluginWait,
  makePrWait,
  makeProcessWait,
  makeRequestWait,
  makeSubagentWait,
  makeTimerWait,
  makeWorkerWait,
} from '@open-mercato/cezar-contract/wait-factories.testkit';
import type { CiWaitResult } from '@open-mercato/cezar-contract/ci-wait';
import type { RunRecord } from '../../runs/store.ts';
import type { RunLookup } from '../../runs/ports.ts';
import { claudeRunner } from '../../runners/claude/definition.ts';
import { sealTestRunners } from '../../core/runner-registry.testkit.ts';
import { registerBuiltInWaitKinds, sealBuiltInWaitKinds } from '../../built-in-wait-kinds.ts';
import { prWaitKind } from '../../features/pull-requests/pr-wait-kind.ts';
import { requestWaitKindRegistration } from '../../features/conversations/request-wait-kind.ts';
import { workflowRunWait } from '../../features/github/workflow-run-wait.ts';
import { registerWaitKind } from './wait-kind-registry.ts';
import { projectWaitDisplay } from './wait-display.ts';
import { withCardUis, withUsage } from '../../server/task-projections.ts';

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const FIXED_NOW = '2026-09-22T12:00:00.000Z';
const minute = (n: number) => `2026-09-22T12:${String(n).padStart(2, '0')}:00.000Z`;

registerBuiltInWaitKinds();
registerWaitKind(prWaitKind);
registerWaitKind(requestWaitKindRegistration());
registerWaitKind(workflowRunWait);
sealBuiltInWaitKinds();
sealTestRunners(claudeRunner);

function makeStore(records: RunRecord[]): RunLookup {
  const byId = new Map(records.map(record => [record.id, record]));
  return { getRun: id => byId.get(id) };
}

beforeEach(() => {
  vi.useFakeTimers({ now: new Date(FIXED_NOW) });
});

afterEach(() => {
  vi.useRealTimers();
});

describe('projectWaitDisplay', () => {
  it('returns undefined when no renderable wait or error exists (including human and card waits)', () => {
    const run = makeRunRecord({
      id: uuid(1),
      status: RUN_STATUS.waiting,
      waits: [makeHumanWait(), makeCardWait({ cardIds: [uuid(2)] })],
    });
    expect(projectWaitDisplay(run)).toBeUndefined();
  });

  it('projects one row per unsettled supervised worker with resolved title, activity link, and any-mode detail', () => {
    const parentId = uuid(1);
    const workerA = makeRunRecord({
      id: uuid(10),
      title: 'Fallback A',
      titleSummary: 'Fix review for #5382',
      delegation: {
        role: 'worker',
        parentRunId: parentId,
        supervisorRunId: parentId,
        workspace: { kind: 'shared', ownerRunId: parentId, resourceId: 'ws', path: '/tmp/ws', hostRunId: parentId, baselineSha: 'a'.repeat(40) },
        permissions: [],
      },
    });
    const workerB = makeRunRecord({
      id: uuid(11),
      title: 'Independent review for #5382',
      delegation: {
        role: 'worker',
        parentRunId: parentId,
        supervisorRunId: parentId,
        workspace: { kind: 'shared', ownerRunId: parentId, resourceId: 'ws', path: '/tmp/ws', hostRunId: parentId, baselineSha: 'a'.repeat(40) },
        permissions: [],
      },
    });
    const workerDone = makeRunRecord({
      id: uuid(12),
      title: 'Already done worker',
      delegation: {
        role: 'worker',
        parentRunId: parentId,
        supervisorRunId: parentId,
        workspace: { kind: 'shared', ownerRunId: parentId, resourceId: 'ws', path: '/tmp/ws', hostRunId: parentId, baselineSha: 'a'.repeat(40) },
        permissions: [],
      },
    });
    const missingId = uuid(13);
    const wait = makeWorkerWait({
      id: uuid(50),
      mode: 'any',
      deadline: minute(25),
      ids: [workerA.id, workerB.id, workerDone.id, missingId],
      revisions: [
        { taskId: workerA.id, revision: 0 },
        { taskId: workerB.id, revision: 0 },
        { taskId: workerDone.id, revision: 0 },
        { taskId: missingId, revision: 0 },
      ],
      outcomes: [{
        taskId: workerDone.id, revision: 1, reason: 'settled', relation: 'supervised',
        status: RUN_STATUS.done, observedAt: minute(5),
      }],
    });
    const parent = makeRunRecord({ id: parentId, status: RUN_STATUS.waiting, waits: [wait] });
    const store = makeStore([parent, workerA, workerB, workerDone]);

    const display = projectWaitDisplay(parent, store);
    expect(display?.open).toEqual([
      {
        id: `${wait.id}:${workerA.id}`, waitId: wait.id, icon: WAIT_KIND.task, slot: 'worker-wait-status', kind: WAIT_KIND.task,
        label: 'Fix review for #5382', detail: 'any', link: { kind: 'run', runId: workerA.id, inActivity: true }, at: minute(25),
      },
      {
        id: `${wait.id}:${workerB.id}`, waitId: wait.id, icon: WAIT_KIND.task, slot: 'worker-wait-status', kind: WAIT_KIND.task,
        label: 'Independent review for #5382', detail: 'any', link: { kind: 'run', runId: workerB.id, inActivity: true }, at: minute(25),
      },
      {
        id: `${wait.id}:${missingId}`, waitId: wait.id, icon: WAIT_KIND.task, slot: 'worker-wait-status', kind: WAIT_KIND.task,
        label: `Worker ${missingId.slice(0, 8)}`, detail: 'any', at: minute(25),
      },
    ]);
  });

  it('shows the saved GitHub subject instead of the launch command in peer waits', () => {
    const peer = makeRunRecord({
      id: uuid(20), title: '1350: /apptension-sdlc:dev-flow Fix GitHub issue #1350: [Task]: Review the plan…',
    });
    const wait = makePeerWait({ ids: [peer.id], revisions: [{ taskId: peer.id, revision: 0 }] });
    const run = makeRunRecord({ status: RUN_STATUS.waiting, waits: [wait] });
    expect(projectWaitDisplay(run, makeStore([peer]))?.open[0]?.label).toBe('1350: Review the plan…');
  });

  it('projects peer waits with task links (outside activity) and omits any-mode detail on all-mode waits', () => {
    const peer = makeRunRecord({ id: uuid(20), title: '5014: emptying layer-import baseline' });
    const wait = makePeerWait({
      id: uuid(51), mode: 'all', ids: [peer.id], revisions: [{ taskId: peer.id, revision: 0 }], deadline: minute(58),
    });
    const run = makeRunRecord({ id: uuid(1), status: RUN_STATUS.waiting, waits: [wait] });
    const display = projectWaitDisplay(run, makeStore([run, peer]));

    expect(display?.open).toEqual([{
      id: `${wait.id}:${peer.id}`,
      waitId: wait.id,
      icon: WAIT_KIND.task,
      slot: 'peer-wait-status',
      kind: WAIT_KIND.task,
      label: '5014: emptying layer-import baseline',
      link: { kind: 'run', runId: peer.id },
      at: minute(58),
    }]);
  });

  it('includes target Squawk codes on supervised, peer, and request run links', () => {
    const parentId = uuid(1);
    const workerId = uuid(22);
    const peerId = uuid(23);
    const reqId = uuid(24);
    const worker = makeRunRecord({
      id: workerId, title: 'Review worker', squawkCode: '3867.1',
      delegation: {
        role: 'worker', parentRunId: parentId, supervisorRunId: parentId,
        workspace: { kind: 'shared', ownerRunId: parentId, resourceId: 'ws', path: '/tmp/ws', hostRunId: parentId, baselineSha: 'a'.repeat(40) },
        permissions: [],
      },
    });
    const peer = makeRunRecord({ id: peerId, title: 'Peer task', squawkCode: '4812' });
    const workerWait = makeWorkerWait({ id: uuid(55), mode: 'all', ids: [workerId], revisions: [{ taskId: workerId, revision: 0 }], deadline: minute(10) });
    const peerWait = makePeerWait({ id: uuid(56), mode: 'all', ids: [peerId], revisions: [{ taskId: peerId, revision: 0 }], deadline: minute(12) });
    const reqWait = makeRequestWait({ id: uuid(57), mode: 'all', requestIds: [reqId], deadline: minute(14) });
    const parent = makeRunRecord({
      id: parentId, status: RUN_STATUS.waiting, waits: [workerWait, peerWait, reqWait],
      delegation: {
        role: 'root', permissions: [], receipts: [],
        conversation: {
          messages: [{
            id: reqId,
            // oxlint-disable-next-line cez/test-enum-literal -- conversation message kind, not WaitKind
            kind: 'request', relationship: 'family', senderRunId: parentId, recipientRunId: workerId,
            text: 'Status?', requestHash: 'a'.repeat(64), state: 'accepted', createdAt: minute(1),
          }],
          outcomes: [],
        },
      },
    });
    const display = projectWaitDisplay(parent, makeStore([parent, worker, peer]));
    expect(display?.open.map(row => row.link)).toEqual([
      { kind: 'run', runId: workerId, inActivity: true, squawkCode: '3867.1' },
      { kind: 'run', runId: peerId, squawkCode: '4812' },
      { kind: 'run', runId: workerId, inActivity: true, squawkCode: '3867.1' },
    ]);

    const invalidPeer = makeRunRecord({ id: peerId, title: 'Peer task', squawkCode: 'bad' });
    const tolerantDisplay = projectWaitDisplay(parent, makeStore([parent, worker, invalidPeer]));
    expect(tolerantDisplay?.open.map(row => row.link)).toEqual([
      { kind: 'run', runId: workerId, inActivity: true, squawkCode: '3867.1' },
      { kind: 'run', runId: peerId },
      { kind: 'run', runId: workerId, inActivity: true, squawkCode: '3867.1' },
    ]);
  });

  it('projects deadline-less completion waits without an at timestamp', () => {
    const worker = makeRunRecord({ id: uuid(21), title: 'Background worker' });
    const wait = makeWorkerWait({
      id: uuid(52),
      source: WAIT_SOURCE.cezar,
      via: WAIT_VIA.completion,
      deadline: undefined,
      timeoutSeconds: undefined,
      ids: [worker.id],
      revisions: [{ taskId: worker.id, revision: 0 }],
    });
    const run = makeRunRecord({ id: uuid(1), status: RUN_STATUS.waiting, waits: [wait] });
    const display = projectWaitDisplay(run, makeStore([run, worker]));

    expect(display?.open).toHaveLength(1);
    expect(display?.open[0]?.at).toBeUndefined();
    expect(display?.open[0]?.label).toBe('Background worker');
  });

  it('projects request waits with recipient titles from the family conversation ledger', () => {
    const parentId = uuid(1);
    const workerId = uuid(30);
    const reqId = uuid(31);
    const unknownReqId = uuid(32);
    const worker = makeRunRecord({
      id: workerId,
      title: 'Schema worker',
      delegation: {
        role: 'worker',
        parentRunId: parentId,
        supervisorRunId: parentId,
        workspace: { kind: 'shared', ownerRunId: parentId, resourceId: 'ws', path: '/tmp/ws', hostRunId: parentId, baselineSha: 'a'.repeat(40) },
        permissions: [],
      },
    });
    const wait = makeRequestWait({
      id: uuid(53),
      mode: 'all',
      requestIds: [reqId, unknownReqId],
      deadline: minute(15),
    });
    const parent = makeRunRecord({
      id: parentId,
      status: RUN_STATUS.waiting,
      waits: [wait],
      delegation: {
        role: 'root',
        permissions: [],
        receipts: [],
        conversation: {
          messages: [{
            id: reqId,
            // oxlint-disable-next-line cez/test-enum-literal -- conversation message kind, not WaitKind
            kind: 'request',
            relationship: 'family',
            senderRunId: parentId,
            recipientRunId: workerId,
            text: 'Check status',
            requestHash: 'a'.repeat(64),
            state: 'accepted',
            createdAt: minute(1),
          }],
          outcomes: [],
        },
      },
    });
    const display = projectWaitDisplay(parent, makeStore([parent, worker]));

    expect(display?.open).toEqual([
      {
        id: `${wait.id}:${reqId}`, waitId: wait.id, icon: WAIT_KIND.request, slot: 'worker-wait-status', kind: WAIT_KIND.request,
        label: 'Reply from Schema worker', link: { kind: 'run', runId: workerId, inActivity: true }, at: minute(15),
      },
      {
        id: `${wait.id}:${unknownReqId}`, waitId: wait.id, icon: WAIT_KIND.request, slot: 'worker-wait-status', kind: WAIT_KIND.request,
        label: 'Waiting for request reply', at: minute(15),
      },
    ]);

    const omittedMode = makeRequestWait({ id: uuid(54), requestIds: [reqId, unknownReqId], deadline: minute(15) });
    delete (omittedMode as { mode?: string }).mode;
    const omittedDisplay = projectWaitDisplay({ ...parent, waits: [omittedMode] }, makeStore([parent, worker]));
    expect(omittedDisplay?.open.map(row => row.detail)).toEqual(['any', 'any']);
  });

  it('projects pr, timer, process, subagent, and plugin waits in owed-then-deadline order', () => {
    const pr = makePrWait({
      id: uuid(60),
      phase: WAIT_PHASE.resolved,
      repository: 'owner/repo',
      prNumber: 474,
      prUrl: 'https://github.com/owner/repo/pull/474',
      deadline: minute(40),
      result: { outcome: 'passed', headSha: '1234567890', observedAt: minute(2), checks: [], totalChecks: 0, truncated: false },
    });
    const timer = makeTimerWait({ id: uuid(61), deadline: minute(5), note: 'Re-check threads' });
    const proc = makeProcessWait({ id: uuid(62), pid: 4242, deadline: minute(10), note: 'npm test' });
    const sub = makeSubagentWait({
      id: uuid(63),
      deadline: minute(15),
      // oxlint-disable-next-line cez/test-enum-literal -- SubagentChild status, not RunStatus
      children: [{ id: 'c1', status: 'running' }, { id: 'c2', status: 'completed' }],
    });
    const plugin = makePluginWait({
      id: uuid(64),
      pluginKind: 'workflow_run',
      summary: 'GitHub Actions · hearsay-tools/squeal · run 49656940237',
      deadline: minute(20),
    });
    const run = makeRunRecord({ id: uuid(1), status: RUN_STATUS.waiting, waits: [plugin, sub, proc, timer, pr] });
    const display = projectWaitDisplay(run);

    expect(display?.open.map(row => [row.kind, row.label, row.detail, row.owed])).toEqual([
      [WAIT_KIND.pr, 'CI result ready — resuming', undefined, true],
      [WAIT_KIND.timer, 'Next automatic check', 'Re-check threads', undefined],
      [WAIT_KIND.process, 'PID 4242', 'npm test', undefined],
      [WAIT_KIND.subagent, '1 of 2 native subagents running', undefined, undefined],
      [WAIT_KIND.plugin, 'GitHub Actions · hearsay-tools/squeal · run 49656940237', undefined, undefined],
    ]);
    expect(display?.open[0]?.at).toBeUndefined();
    expect(display?.open[0]?.link).toEqual({
      kind: 'external', label: 'owner/repo#474', url: 'https://github.com/owner/repo/pull/474',
    });
  });

  it('projects settled pr tones (success, danger, neutral cancelled/head_changed) and lastWaitsError suppression', () => {
    const merged = makePrWait({
      id: uuid(70),
      phase: WAIT_PHASE.delivered,
      until: 'merge',
      result: { outcome: 'merged', headSha: 'abcdef1234', observedAt: minute(2), checks: [], totalChecks: 0, truncated: false },
    });
    const failed = makePrWait({
      id: uuid(71),
      phase: WAIT_PHASE.delivered,
      result: { outcome: 'failed', headSha: 'abcdef1234', observedAt: minute(3), checks: [], totalChecks: 0, truncated: false },
    });
    const cancelled = makePrWait({
      id: uuid(72),
      phase: WAIT_PHASE.cancelled,
      cancelledAt: minute(4),
      result: { outcome: 'passed', headSha: 'abcdef1234', observedAt: minute(2), checks: [], totalChecks: 0, truncated: false },
    });
    const proc = makeProcessWait({
      id: uuid(73),
      pid: 99,
      phase: WAIT_PHASE.delivered,
      result: { outcome: 'exit_file', exitCode: 0, observedAt: minute(5) },
    });

    expect(projectWaitDisplay(makeRunRecord({ status: RUN_STATUS.done, lastWaits: [merged, proc] }))?.settled)
      .toMatchObject([
        { kind: WAIT_KIND.pr, label: 'PR merged', tone: 'success', at: minute(2) },
        { kind: WAIT_KIND.process, label: 'PID 99 exited with code 0' },
      ]);
    expect(projectWaitDisplay(makeRunRecord({ status: RUN_STATUS.running, lastWaits: [failed] }))?.settled[0]?.tone)
      .toBe('danger');
    const cancelledRow = projectWaitDisplay(makeRunRecord({ status: RUN_STATUS.running, lastWaits: [cancelled] }))?.settled[0];
    expect(cancelledRow?.label).toBe('CI wait cancelled');
    expect(cancelledRow?.tone).toBeUndefined();
    expect(cancelledRow?.at).toBe(minute(4));

    const withError = projectWaitDisplay(makeRunRecord({
      status: RUN_STATUS.running,
      lastWaits: [merged],
      lastWaitsError: 'GitHub unreachable',
    }));
    expect(withError?.error).toBe('GitHub unreachable');
    expect(withError?.settled).toEqual([]);
  });

  it('attaches waitDisplay on both withUsage (GET /runs/:id) and withCardUis (SSE)', () => {
    const worker = makeRunRecord({ id: uuid(80), title: 'Live worker title' });
    const parent = makeRunRecord({
      id: uuid(1),
      status: RUN_STATUS.waiting,
      waits: [makeWorkerWait({ id: uuid(81), ids: [worker.id], revisions: [{ taskId: worker.id, revision: 0 }], deadline: minute(10) })],
    });
    const store = makeStore([parent, worker]);

    expect(withUsage(parent, null, store).waitDisplay?.open[0]?.label).toBe('Live worker title');
    expect(withUsage(parent, null).waitDisplay).toBeUndefined();
    expect(withCardUis(parent, store).waitDisplay?.open[0]?.label).toBe('Live worker title');
  });

  it('projects standing PR watches including pendingFinish and wakeOn state', () => {
    const watchId = uuid(86);
    const pr = makePrWait({
      id: uuid(87),
      watchId,
      wakeOn: ['feedback'],
      watchExpiresAt: minute(59),
      deadline: minute(30),
    });
    const pending = projectWaitDisplay(makeRunRecord({
      status: RUN_STATUS.waiting,
      waits: [pr],
      pendingFinish: { watchId, prKey: 'owner/repo#42', acceptedAt: minute(1), stepId: 'step-1' },
    }));
    expect(pending?.open[0]?.label).toBe('Waiting for merge · Will finish on merge');
    expect(pending?.open[0]?.at).toBe(minute(59));

    const feedback = projectWaitDisplay(makeRunRecord({ status: RUN_STATUS.waiting, waits: [pr] }));
    expect(feedback?.open[0]?.label).toBe('Waiting for feedback');
  });

  describe('Stop watching PR', () => {
    const watchId = uuid(88);
    const summary = {
      state: 'OPEN' as const, isDraft: false, headSha: 'a'.repeat(40), baseRefName: 'main', reviewDecision: 'APPROVED' as const,
      unresolvedThreads: 2, outdatedThreads: 0, answeredThreads: 0, isInMergeQueue: true, autoMergeEnabled: false,
      checks: { total: 4, passed: 3, failed: 0, pending: 1, skipped: 0, cancelled: 0 }, observedAt: minute(1),
    };
    const standing = (over: Partial<ReturnType<typeof makePrWait>> = {}) =>
      makePrWait({ id: uuid(89), watchId, wakeOn: ['feedback'], watchExpiresAt: minute(59), deadline: minute(30), ...over });
    const stop = { id: 'stop-watching', label: 'Stop watching PR' };

    it('offers the action and the watch facts on the open row of a standing watch', () => {
      const row = projectWaitDisplay(makeRunRecord({ status: RUN_STATUS.waiting, waits: [standing({ lastObservationSummary: summary })] }))?.open[0];
      expect(row?.actions).toEqual([stop]);
      expect(row?.detail).toBe('In merge queue · 3/4 checks · Approved · 2 unresolved');
    });

    it('omits the detail when the watch has no facts yet, and still offers the action', () => {
      const row = projectWaitDisplay(makeRunRecord({ status: RUN_STATUS.waiting, waits: [standing()] }))?.open[0];
      expect(row?.actions).toEqual([stop]);
      expect(row).not.toHaveProperty('detail');
    });

    it('offers no action on a one-shot PR wait, an owed result, or a settled row', () => {
      const oneShot = projectWaitDisplay(makeRunRecord({ status: RUN_STATUS.waiting, waits: [makePrWait({ id: uuid(90), deadline: minute(30) })] }));
      expect(oneShot?.open[0]).not.toHaveProperty('actions');
      const owed = projectWaitDisplay(makeRunRecord({ status: RUN_STATUS.waiting, waits: [standing({ phase: WAIT_PHASE.resolved })] }));
      expect(owed?.open[0]).toMatchObject({ owed: true });
      expect(owed?.open[0]).not.toHaveProperty('actions');
      const settled = projectWaitDisplay(makeRunRecord({
        status: RUN_STATUS.waiting,
        waits: [makeTimerWait({ id: uuid(91), deadline: minute(40) })],
        lastWaits: [standing({ phase: WAIT_PHASE.cancelled, cancelledAt: minute(2) })],
      }));
      expect(settled?.settled[0]).toMatchObject({ kind: WAIT_KIND.pr, label: 'CI wait cancelled' });
      expect(settled?.settled[0]).not.toHaveProperty('actions');
    });

    it('ends the watch through the withdrawal the engine binds to the wait', () => {
      const withdraw = vi.fn(() => ({ ok: true as const }));
      const wait = standing();
      const run = makeRunRecord({ id: uuid(1), status: RUN_STATUS.waiting, waits: [wait] });
      const row = projectWaitDisplay(run)!.open[0]!;
      const result = prWaitKind.act!(wait, { rowId: row.id, actionId: 'stop-watching' }, { runId: run.id, run, row, withdraw });
      expect(result).toEqual({ ok: true });
      expect(withdraw).toHaveBeenCalledExactlyOnceWith();
    });

    it('passes the engine refusal through and refuses any other action', () => {
      const refusal = { ok: false as const, status: 409 as const, code: 'watch_already_ended', error: 'Standing PR watch has already ended.' };
      const withdraw = vi.fn(() => refusal);
      const wait = standing();
      const run = makeRunRecord({ id: uuid(1), status: RUN_STATUS.waiting, waits: [wait] });
      const row = projectWaitDisplay(run)!.open[0]!;
      const context = { runId: run.id, run, row, withdraw };
      expect(prWaitKind.act!(wait, { rowId: row.id, actionId: 'stop-watching' }, context)).toEqual(refusal);
      withdraw.mockClear();
      expect(prWaitKind.act!(wait, { rowId: row.id, actionId: 'delete' }, context)).toMatchObject({ ok: false, status: 409, code: 'action_not_available' });
      expect(prWaitKind.act!(makePrWait(), { rowId: row.id, actionId: 'stop-watching' }, context)).toMatchObject({ ok: false, code: 'action_not_available' });
      expect(withdraw).not.toHaveBeenCalled();
    });
  });

  describe('PR wait labels', () => {
    const headSha = 'abcdef1234567890';
    const observed = (outcome: CiWaitResult['outcome'], over: Partial<CiWaitResult> = {}): CiWaitResult =>
      ({ outcome, headSha, observedAt: minute(2), checks: [], totalChecks: 0, truncated: false, ...over });
    const settledLabel = (wait: ReturnType<typeof makePrWait>) =>
      projectWaitDisplay(makeRunRecord({ status: RUN_STATUS.done, lastWaits: [wait] }))?.settled[0]?.label;

    it.each([
      ['merged', 'PR merged'],
      ['closed', 'PR closed without merge — inspect the PR'],
      ['deadline', 'Merge wait timed out — merge not confirmed'],
      ['conflicting', 'PR has merge conflicts — inspect the PR; not merged'],
      ['cancelled', 'Merge wait cancelled'],
      ['error', 'Merge wait unavailable — inspect access and the PR'],
    ] as const)('names a merge wait that ended %s', (outcome, label) => {
      expect(settledLabel(makePrWait({ until: 'merge', phase: WAIT_PHASE.delivered, result: observed(outcome) }))).toBe(label);
    });

    it('names a blocked PR watch result without claiming a merge', () => {
      const watchId = uuid(95);
      const open = projectWaitDisplay(makeRunRecord({ status: RUN_STATUS.waiting, waits: [makePrWait({ id: uuid(96), until: 'merge', watchId, wakeOn: ['merge_blocked'], deadline: minute(30) })] }));
      expect(open?.open[0]?.label).toBe('Watching PR #12');
      expect(settledLabel(makePrWait({ until: 'merge', watchId, wakeOn: ['merge_blocked'], phase: WAIT_PHASE.delivered, result: observed('blocked') })))
        .toBe('Merge blocked — inspect the PR; not merged');
    });

    it('says a settled wait without a result is unavailable and names an unknown observed head', () => {
      expect(settledLabel(makePrWait({ phase: WAIT_PHASE.delivered }))).toBe('CI wait unavailable');
      const row = projectWaitDisplay(makeRunRecord({ status: RUN_STATUS.done, lastWaits: [makePrWait({ phase: WAIT_PHASE.delivered, result: observed('head_changed') })] }))?.settled[0];
      expect(row?.label).toBe('CI head changed — abcdef1 → unknown');
      expect(row).not.toHaveProperty('actions');
    });

    it('shows a settled wait still in waits ahead of an older one in lastWaits', () => {
      const display = projectWaitDisplay(makeRunRecord({
        status: RUN_STATUS.done,
        lastWaits: [makePrWait({ id: uuid(97), phase: WAIT_PHASE.delivered, result: observed('passed') })],
        waits: [makePrWait({ id: uuid(98), phase: WAIT_PHASE.resolved, result: observed('failed') })],
      }));
      expect(display?.settled.map(row => row.label)).toEqual(['CI checks failed — inspect the PR checks']);
    });

    it('keeps a saved wait error beside an open timer until a CI wait replaces it', () => {
      const error = 'Saved CI observation is unreadable';
      const beside = projectWaitDisplay(makeRunRecord({ status: RUN_STATUS.waiting, lastWaitsError: error, waits: [makeTimerWait({ id: uuid(99), deadline: minute(40) })] }));
      expect(beside?.error).toBe(error);
      const replaced = projectWaitDisplay(makeRunRecord({ status: RUN_STATUS.waiting, lastWaitsError: error, waits: [makePrWait({ id: uuid(100), deadline: minute(30) })] }));
      expect(replaced?.error).toBeUndefined();
      expect(replaced?.open[0]?.label).toBe('Waiting for CI');
    });

    it('derives each open standing watch label from its own observation and wake list', () => {
      const observation = (pending: number, queued = false) => ({
        state: 'OPEN' as const, isDraft: false, headSha: 'a'.repeat(40), baseRefName: 'main', reviewDecision: 'NONE' as const,
        unresolvedThreads: 0, outdatedThreads: 0, answeredThreads: 0, isInMergeQueue: queued, autoMergeEnabled: false,
        checks: { total: 2, passed: 2 - pending, failed: 0, pending, skipped: 0, cancelled: 0 }, observedAt: minute(1),
      });
      const watch = (n: number, over: Partial<ReturnType<typeof makePrWait>>) =>
        makePrWait({ id: uuid(110 + n), prNumber: 100 + n, watchId: uuid(120 + n), deadline: minute(10 + n), ...over });
      const display = projectWaitDisplay(makeRunRecord({ status: RUN_STATUS.waiting, waits: [
        watch(1, { until: 'merge', wakeOn: ['feedback'] }),
        watch(2, { until: 'checks', wakeOn: ['checks_settled'], lastObservationSummary: observation(1) }),
        watch(3, { until: 'merge', wakeOn: ['check_failed'], lastObservationSummary: observation(0, true) }),
        watch(4, { until: 'merge', wakeOn: ['check_failed', 'feedback', 'conflict'], lastObservationSummary: observation(0) }),
      ] }));
      expect(display?.open.map(row => row.label)).toEqual(['Waiting for feedback', 'Waiting for CI', 'Waiting for merge', 'Watching PR #104']);
    });
  });

  it('falls back cleanly for unregistered stored plugin waits', () => {
    const wait = makePluginWait({ id: uuid(85), pluginKind: 'removed.plugin', summary: 'Waiting on staging deploy', deadline: minute(30) });
    const run = makeRunRecord({ id: uuid(1), status: RUN_STATUS.waiting, waits: [wait] });
    const display = projectWaitDisplay(run);

    expect(display?.open).toEqual([{
      id: wait.id,
      waitId: wait.id,
      icon: WAIT_KIND.plugin,
      slot: 'plugin-wait-status',
      kind: WAIT_KIND.plugin,
      label: 'Waiting on staging deploy',
      at: minute(30),
    }]);
  });

  it('falls back to pluginKind when a plugin wait summary is whitespace-only', () => {
    const wait = makePluginWait({ id: uuid(84), pluginKind: 'deploy.check', summary: '   ', deadline: minute(25) });
    const display = projectWaitDisplay(makeRunRecord({ id: uuid(1), status: RUN_STATUS.waiting, waits: [wait] }));
    expect(display?.open[0]?.label).toBe('deploy.check wait');
  });

  it('retains all 160 targets across 5 open task waits and records openTruncated above 512 rows', async () => {
    const fiveWaits = Array.from({ length: 5 }, (_, w) => {
      const ids = Array.from({ length: 32 }, (_, i) => uuid(1000 + w * 32 + i));
      return makeWorkerWait({
        id: uuid(200 + w),
        ids,
        revisions: ids.map(taskId => ({ taskId, revision: 0 })),
        deadline: minute(10 + w),
      });
    });
    const full = projectWaitDisplay(makeRunRecord({ id: uuid(1), status: RUN_STATUS.waiting, waits: fiveWaits }));
    expect(full?.open).toHaveLength(160);
    expect(full?.openTruncated).toBeUndefined();

    vi.resetModules();
    const { registerBuiltInWaitKinds: registerBuiltIn, sealBuiltInWaitKinds: sealBuiltIn } = await import('../../built-in-wait-kinds.ts');
    const { BUILT_IN_WAIT_ROWS } = await import('./wait-kinds.ts');
    const { registerWaitKind: registerKind } = await import('./wait-kind-registry.ts');
    const { projectWaitDisplay: project } = await import('./wait-display.ts');
    const { humanOnly: _humanOnly, displayOwesResult: _defaultOwes, ...pluginBase } = BUILT_IN_WAIT_ROWS.plugin;
    registerBuiltIn();
    registerKind({
      ...pluginBase,
      kind: 'many.plugin',
      isPlugin: true,
      requestKinds: ['many.plugin'],
      answerKind: () => 'many.plugin',
      describe: (entry) => Array.from({ length: 520 }, (_, i) => ({
        id: `${entry.id}:${i}`, waitId: entry.id, icon: WAIT_KIND.plugin, slot: 'plugin-wait-status',
        kind: WAIT_KIND.plugin, label: `Item ${i}`,
      })),
    });
    registerKind({
      ...pluginBase,
      kind: 'silent.plugin',
      isPlugin: true,
      displayOwesResult: false,
      requestKinds: ['silent.plugin'],
      answerKind: () => 'silent.plugin',
    });
    sealBuiltIn();

    const many = project(makeRunRecord({
      id: uuid(1),
      status: RUN_STATUS.waiting,
      waits: [makePluginWait({ id: uuid(95), pluginKind: 'many.plugin', summary: 'Many' })],
    }));
    expect(many?.open).toHaveLength(512);
    expect(many?.openTruncated).toBe(8);

    const owedDefault = project(makeRunRecord({
      id: uuid(1),
      status: RUN_STATUS.waiting,
      waits: [makePluginWait({ id: uuid(96), pluginKind: 'many.plugin', phase: WAIT_PHASE.resolved, summary: 'Resolved plugin' })],
    }));
    expect(owedDefault?.open).toHaveLength(512);

    const owedDisabled = project(makeRunRecord({
      id: uuid(1),
      status: RUN_STATUS.waiting,
      waits: [makePluginWait({ id: uuid(97), pluginKind: 'silent.plugin', phase: WAIT_PHASE.resolved, summary: 'Silent plugin' })],
    }));
    expect(owedDisabled).toBeUndefined();
  });

  it('isolates a throwing or malformed plugin describe so sibling waits still project', async () => {
    vi.resetModules();
    const { registerBuiltInWaitKinds: registerBuiltIn, sealBuiltInWaitKinds: sealBuiltIn } = await import('../../built-in-wait-kinds.ts');
    const { BUILT_IN_WAIT_ROWS } = await import('./wait-kinds.ts');
    const { registerWaitKind: registerKind } = await import('./wait-kind-registry.ts');
    const { projectWaitDisplay: project } = await import('./wait-display.ts');
    const { humanOnly: _humanOnly, ...pluginBase } = BUILT_IN_WAIT_ROWS.plugin;
    registerBuiltIn();
    registerKind({
      ...pluginBase,
      kind: 'broken.plugin',
      isPlugin: true,
      requestKinds: ['broken.plugin'],
      answerKind: () => 'broken.plugin',
      describe: () => { throw new Error('plugin crashed'); },
    });
    registerKind({
      ...pluginBase,
      kind: 'invalid.plugin',
      isPlugin: true,
      requestKinds: ['invalid.plugin'],
      answerKind: () => 'invalid.plugin',
      describe: () => [{ id: '', waitId: 'bad', icon: WAIT_KIND.plugin, slot: 'plugin-wait-status', kind: WAIT_KIND.plugin, label: '' }],
    });
    sealBuiltIn();

    const run = makeRunRecord({
      id: uuid(1),
      status: RUN_STATUS.waiting,
      waits: [
        makePluginWait({ id: uuid(90), pluginKind: 'broken.plugin', summary: 'Broken', deadline: minute(10) }),
        makePluginWait({ id: uuid(91), pluginKind: 'invalid.plugin', summary: 'Invalid', deadline: minute(12) }),
        makeTimerWait({ id: uuid(92), deadline: minute(20), note: 'Still healthy' }),
      ],
    });
    const display = project(run);
    expect(display?.open).toEqual([{
      id: uuid(92), waitId: uuid(92), icon: WAIT_KIND.timer, slot: 'monitoring-schedule', kind: WAIT_KIND.timer,
      label: 'Next automatic check', detail: 'Still healthy', at: minute(20),
    }]);
  });
});
