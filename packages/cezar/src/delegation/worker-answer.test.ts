import { sealTestRunners } from '../core/runner-registry.testkit.ts';
import { makeRunRecord, RUN_STATUS } from '@open-mercato/cezar-contract/test-factories.testkit';
import { delegationErrorResponseSchema, workerAnswerResultSchema, workerOperationSchema } from '@open-mercato/cezar-contract/delegation';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { startSessionTransport, type SessionTransport } from '../core/session-transport.ts';
import { DelegationPolicyError } from '../core/delegation-error.ts';
import { uuidFrom } from '../core/uuid-from.ts';
import { setRunStatus } from '../runs/run-store.testkit.ts';
import { authorizeSupervisorAnswer } from './policy.ts';
import { openCompletionRequests } from './completion-obligations.ts';
import { createDelegationRoutes, DELEGATION_ROUTE_PREFIX } from './routes.ts';
import { runWorkerCommand } from './cli.ts';
import { fixture } from './service.testkit.ts';
import { workerCleanups } from '../workspaces/task-cleanup.ts';

sealTestRunners();

const expectPolicyError = (fn: () => void, code: string) => {
  try {
    fn();
    expect.unreachable(`expected DelegationPolicyError(${code})`);
  } catch (error) {
    expect(error).toBeInstanceOf(DelegationPolicyError);
    expect((error as DelegationPolicyError).code).toBe(code);
  }
};

describe('supervisor answer policy, route, CLI, and legacy completion obligation (hearsay-tools/squawk#4779)', () => {
  let f: ReturnType<typeof fixture>;
  let app: ReturnType<typeof createDelegationRoutes>;
  let transport: SessionTransport | undefined;

  beforeEach(() => {
    f = fixture(workerCleanups());
    app = createDelegationRoutes(f.service, f.credentials);
  });

  afterEach(async () => {
    await transport?.close();
    transport = undefined;
    await f?.close();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  const postAnswer = (
    workerId: string,
    body: unknown,
    headers: Record<string, string> = {},
    token = f.token,
  ) => app.request(`http://127.0.0.1/${workerId}/answer`, {
    method: 'POST',
    headers: {
      host: '127.0.0.1',
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      ...headers,
    },
    body: JSON.stringify(body),
  });

  it('keeps workerOperationSchema unchanged while authorizing any active supervisor including Finish pending and messaging-off', () => {
    expect(workerOperationSchema.options).toEqual(['spawn', 'inspect', 'steer', 'stop', 'destroy', 'diff', 'wait']);
    const [rootId, workerId, subWorkerId, otherId] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
    const root = makeRunRecord({
      id: rootId,
      status: RUN_STATUS.waiting,
      allowMessaging: false,
      delegation: {
        role: 'root',
        permissions: ['spawn'],
        receipts: [],
        finishRequestedAt: new Date().toISOString(),
      },
    });
    const worker = makeRunRecord({
      id: workerId,
      status: RUN_STATUS.waiting,
      supervisorRunId: rootId,
      delegation: {
        role: 'worker',
        permissions: ['inspect'],
        parentRunId: rootId,
        workspace: { ownerRunId: workerId, resourceId: workerId, kind: 'owned-isolated', path: '/tmp/w', branch: 'cez/w', baselineSha: 'a'.repeat(40) },
      },
    });
    const subWorker = makeRunRecord({
      id: subWorkerId,
      status: RUN_STATUS.waiting,
      supervisorRunId: workerId,
      delegation: {
        role: 'worker',
        permissions: [],
        parentRunId: rootId,
        supervisorRunId: workerId,
        workspace: { ownerRunId: subWorkerId, resourceId: subWorkerId, kind: 'shared', path: '/tmp/w', hostRunId: workerId, baselineSha: 'a'.repeat(40) },
      },
    });
    const callerFor = (runId: string, projectId = 'p1') => f.credentials.authenticate(f.credentials.issue(projectId, runId, randomUUID()))!;

    // Root answers its direct worker even while Finish is pending, allowMessaging is false, and steer is absent.
    expect(() => authorizeSupervisorAnswer(callerFor(rootId), worker, root, 'p1')).not.toThrow();
    // Supervising worker answers its sub-worker.
    expect(() => authorizeSupervisorAnswer(callerFor(workerId), subWorker, worker, 'p1')).not.toThrow();
    // Family root is not the direct supervisor of the sub-worker.
    expectPolicyError(() => authorizeSupervisorAnswer(callerFor(rootId), subWorker, root, 'p1'), 'denied_scope');
    // Unrelated caller or wrong project is denied.
    expectPolicyError(() => authorizeSupervisorAnswer(callerFor(otherId), worker, makeRunRecord({ id: otherId, status: RUN_STATUS.running }), 'p1'), 'denied_scope');
    expectPolicyError(() => authorizeSupervisorAnswer(callerFor(rootId, 'other-project'), worker, root, 'p1'), 'denied_scope');
    // History deletion pending or inactive supervisor is refused.
    const deletingRoot = makeRunRecord({ ...root, delegation: { ...root.delegation!, historyDeletion: 'pending' } as never });
    expectPolicyError(() => authorizeSupervisorAnswer(callerFor(rootId), worker, deletingRoot, 'p1'), 'incompatible_state');
    expectPolicyError(() => authorizeSupervisorAnswer(callerFor(rootId), worker, makeRunRecord({ ...root, status: RUN_STATUS.done }), 'p1'), 'incompatible_state');
    // Stopping or terminal target is refused.
    expectPolicyError(() => authorizeSupervisorAnswer(callerFor(rootId), makeRunRecord({ ...worker, stopping: true }), root, 'p1'), 'incompatible_state');
    expectPolicyError(() => authorizeSupervisorAnswer(callerFor(rootId), makeRunRecord({ ...worker, status: RUN_STATUS.done }), root, 'p1'), 'incompatible_state');
  });

  it('mounts POST /:workerId/answer behind ADR 0046 + bearer auth and maps stale_question to 409', async () => {
    const spawned = await f.service.spawn(f.caller, { task: 'work', baseline: 'parent-head', requestId: randomUUID() });
    setRunStatus(f.store, spawned.workerId, RUN_STATUS.waiting);
    const answerSpy = vi.spyOn(f.manager, 'answerPendingQuestion').mockReturnValue({ ok: true, askSeq: 7, state: 'delivered' });

    // Non-loopback host and cross-site origin are rejected.
    expect((await postAnswer(spawned.workerId, { askSeq: 7, text: 'Choice: A' }, { host: 'evil.example' })).status).toBe(403);
    expect((await postAnswer(spawned.workerId, { askSeq: 7, text: 'Choice: A' }, { 'sec-fetch-site': 'cross-site' })).status).toBe(403);
    expect((await postAnswer(spawned.workerId, { askSeq: 7, text: 'Choice: A' }, { authorization: 'Bearer bad' })).status).toBe(401);

    // Valid answer succeeds.
    const okRes = await postAnswer(spawned.workerId, { askSeq: 7, text: 'Choice: A' });
    expect(okRes.status).toBe(200);
    expect(workerAnswerResultSchema.parse(await okRes.json())).toEqual({ workerId: spawned.workerId, askSeq: 7, state: 'delivered' });
    expect(answerSpy).toHaveBeenCalledWith(spawned.workerId, { text: 'Choice: A', source: 'parent', askSeq: 7 });

    // Stale askSeq refuses with 409 stale_question.
    answerSpy.mockReturnValueOnce({ ok: false, code: 'stale_question', error: 'Question 6 is no longer open (current open question is 7)' });
    const staleRes = await postAnswer(spawned.workerId, { askSeq: 6, text: 'Choice: old' });
    expect(staleRes.status).toBe(409);
    expect(delegationErrorResponseSchema.parse(await staleRes.json())).toMatchObject({ code: 'stale_question' });

    // Blank text or missing askSeq returns 400 invalid_input.
    expect((await postAnswer(spawned.workerId, { askSeq: 7, text: '   ' })).status).toBe(400);
    expect((await postAnswer(spawned.workerId, { text: 'Choice: A' })).status).toBe(400);
  });

  it('parses and dispatches hsq worker answer <worker-id> --ask <askSeq> <answer> through CLI', async () => {
    transport = await startSessionTransport();
    const url = transport.mount(DELEGATION_ROUTE_PREFIX, app).url;
    const env = { CEZ_DELEGATION_URL: url, CEZ_DELEGATION_TOKEN: f.token };
    const output = vi.spyOn(console, 'log').mockImplementation(() => {});
    const json = () => JSON.parse(String(output.mock.calls.at(-1)?.[0]));

    const spawned = await f.service.spawn(f.caller, { task: 'work', baseline: 'parent-head', requestId: randomUUID() });
    setRunStatus(f.store, spawned.workerId, RUN_STATUS.waiting);
    vi.spyOn(f.manager, 'answerPendingQuestion').mockReturnValue({ ok: true, askSeq: 4, state: 'queued' });

    expect(await runWorkerCommand(['answer', spawned.workerId, '--ask', '4', 'Choice: B'], env)).toBe(0);
    expect(json()).toEqual({ workerId: spawned.workerId, askSeq: 4, state: 'queued' });

    expect(await runWorkerCommand(['answer', spawned.workerId, 'Choice: B', '--ask', '4'], env)).toBe(0);
    expect(json()).toEqual({ workerId: spawned.workerId, askSeq: 4, state: 'queued' });

    // Missing or invalid --ask fails cleanly.
    expect(await runWorkerCommand(['answer', spawned.workerId, 'Choice: B'], env)).toBe(1);
    expect(json()).toMatchObject({ code: 'invalid_input', error: expect.stringContaining('--ask') });

    expect(await runWorkerCommand(['answer', spawned.workerId, '--ask', 'abc', 'Choice: B'], env)).toBe(1);
    expect(json()).toMatchObject({ code: 'invalid_input' });

    expect(await runWorkerCommand(['answer', '--help'], {})).toBe(0);
    expect(String(output.mock.calls.at(-1)?.[0])).toContain('--ask');
  });

  it('ignores pre-E5 routed question requests in conversations:open-requests once the asking task pendingAsk has closed', async () => {
    const spawned = await f.service.spawn(f.caller, { task: 'work', baseline: 'parent-head', requestId: randomUUID() });
    const ask = f.store.eventLog.appendEvent(spawned.workerId, {
      type: 'ask.requested',
      requestId: randomUUID(),
      questions: [{ header: 'Choice', question: 'Pick one?' }],
    });
    const requestId = uuidFrom(`worker-question:${spawned.workerId}:${ask.seq}`);
    f.store.eventLog.appendEvent(spawned.workerId, {
      type: 'worker-question-routed',
      askSeq: ask.seq,
      messageId: requestId,
      parentRunId: f.parent.id,
    });
    const now = new Date().toISOString();
    f.store.commitConversation(f.parent.id, {
      messages: [{
        id: requestId,
        senderRunId: spawned.workerId,
        recipientRunId: f.parent.id,
        // oxlint-disable-next-line cez/test-enum-literal -- conversation message kind, not WaitKind
        kind: 'request',
        text: 'Legacy question',
        createdAt: now,
        requestHash: 'a'.repeat(64),
        state: 'accepted',
        question: { questions: [{ header: 'Choice', question: 'Pick one?' }] },
      }],
      outcomes: [],
    });

    // While pendingAsk is open, openCompletionRequests sees the incoming legacy question.
    expect(openCompletionRequests(f.store, f.parent.id).incoming.map(m => m.id)).toEqual([requestId]);

    // Direct operator answer closes the pendingAsk AND the service lifecycle listener commits the legacy outcome.
    f.store.eventLog.appendEvent(spawned.workerId, { type: 'human-input-delivered', askSeq: ask.seq });
    expect(openCompletionRequests(f.store, f.parent.id).incoming).toEqual([]);
    const rootDelegation = f.store.getRun(f.parent.id)?.delegation;
    expect(rootDelegation?.role === 'root' && rootDelegation.conversation?.outcomes.some(o => o.requestId === requestId && o.status === 'completed-without-reply')).toBe(true);
  });
});
