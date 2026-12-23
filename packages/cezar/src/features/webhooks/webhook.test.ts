import { testHome } from '../../home/test-home.testkit.ts';
import {
  makeRunRecord,
  makeStepState,
  RUN_STATUS,
  STEP_KIND,
  STEP_STATUS,
} from '@open-mercato/cezar-contract/test-factories.testkit';
import {
  makePeerWait,
  makeCardWait,
  makeWorkerWait,
  WAIT_KIND,
  WAIT_PHASE,
  WAIT_SOURCE,
  WAIT_VIA,
} from '@open-mercato/cezar-contract/wait-factories.testkit';
import { appendFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { historyPaths } from '../../runs/history-file.ts';
import { publishRunWrite, RunLifecycle, snapshotRun } from '../../runs/lifecycle.ts';
import type { Wait } from '@open-mercato/cezar-contract';
import type { SupervisorCard } from '@open-mercato/cezar-contract/cards';
import type { RunEvent, RunRecord } from '../../runs/store.ts';
import { mergeWriteWorkspaceConfig } from '../../workspace/config.ts';
import { registerProject } from '../../workspace/projects.ts';
import * as registry from '../../workspace/registry-entry.ts';
import { WEBHOOK_TRIGGERS, type WebhookTrigger } from '@open-mercato/cezar-contract/attention';
import { sendAgentReport, TaskWebhook, TaskWebhooks, WEBHOOK_ATTEMPTS, type TaskWebhookOptions, type TaskWebhookStore, type TaskWebhookTarget } from './webhook.ts';

/** The task webhook (#589): what a run lifecycle transition turns into on the wire, and what a
 *  failing endpoint is allowed to change (the record's `webhook` outcome and one thread event —
 *  never the run's status). No run store: a fake publishes each write as the store does. */

type RecordPatch = Partial<Omit<RunRecord, 'id'>>;

/**
 * The webhook's store dependency over records in a map, with the lifecycle it publishes to. Each
 * write snapshots the record, patches it in place and publishes it (`publishRunWrite`), as the
 * store's write paths do; `appendEvent` writes the run's NDJSON history, which the pending
 * question is read from. Nothing publishes for a record `seed` adds: a store load publishes nothing.
 */
type FakeRuns = ReturnType<typeof fakeRuns>;

function setRunStatus(store: FakeRuns, id: string, status: RunRecord['status'], extras: RecordPatch = {}): RunRecord | undefined {
  return store.setStatus(id, status, extras);
}

function fakeRuns(dataDir: string) {
  const lifecycle = new RunLifecycle();
  const runs = new Map<string, RunRecord>();
  const events = new Map<string, RunEvent[]>();
  let seq = 0;
  const write = (id: string, patch: RecordPatch): RunRecord | undefined => {
    const run = runs.get(id);
    if (!run) return undefined;
    const before = snapshotRun(run);
    Object.assign(run, patch);
    publishRunWrite(lifecycle, run, before);
    return run;
  };
  const store: TaskWebhookStore = {
    getRun: (id) => runs.get(id),
    claims: { sourceDataDir: () => dataDir, runOwnership: (id) => (runs.has(id) ? 'held' : undefined) },
    updateRun: (id, patch) => write(id, patch),
    eventLog: {
      appendEvent: (runId, event) => {
        const line = { ...event, seq: ++seq, ts: new Date().toISOString() } as RunEvent;
        events.set(runId, [...(events.get(runId) ?? []), line]);
        const file = historyPaths(dataDir, runId).plain;
        mkdirSync(dirname(file), { recursive: true });
        appendFileSync(file, `${JSON.stringify(line)}\n`);
        return line;
      },
    },
  };
  return {
    ...store,
    lifecycle,
    /** A queued run, published as `run.created`. */
    create(over: Pick<Partial<RunRecord>, 'pluginOptions' | 'steps'> = {}): RunRecord {
      const run = makeRunRecord({ status: RUN_STATUS.queued, pluginOptions: over.pluginOptions, steps: over.steps ?? [] });
      runs.set(run.id, run);
      publishRunWrite(lifecycle, run, undefined);
      return run;
    },
    /** A record already in the store, as a load leaves it: nothing is published. */
    seed(over: Partial<RunRecord> = {}): RunRecord {
      const run = makeRunRecord(over);
      runs.set(run.id, run);
      return run;
    },
    /** A status write with no exit, as `setRunStatus` in the store testkit makes. */
    setStatus: (id: string, status: RunRecord['status'], extras: RecordPatch = {}) => write(id, { ...extras, status }),
    /** Open `wait` beside the run's other waits, as `commitWait` does. */
    commitWait: (id: string, wait: Wait) => write(id, { waits: [...(runs.get(id)?.waits ?? []), wait] }),
    readEvents: (id: string) => events.get(id) ?? [],
  };
}

const target = { id: 'bot', name: 'Bot', url: 'https://bot.example/hook' };

interface Call { url: string; headers: Record<string, string>; body: Record<string, unknown> }

function recorder(answer: (call: Call, index: number) => Response | Promise<Response> = () => new Response(null, { status: 204 })) {
  const calls: Call[] = [];
  const fetchImpl = (async (url: string, init: RequestInit) => {
    const call = { url, headers: init.headers as Record<string, string>, body: JSON.parse(String(init.body)) as Record<string, unknown> };
    calls.push(call);
    return answer(call, calls.length - 1);
  }) as unknown as typeof fetch;
  return { calls, fetchImpl };
}

describe('TaskWebhook', () => {
  let dataDir: string;
  let store: FakeRuns;
  let hook: TaskWebhook | undefined;
  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'cez-webhook-'));
    store = fakeRuns(dataDir);
  });
  afterEach(() => {
    hook?.dispose();
    rmSync(dataDir, { recursive: true, force: true });
  });

  const create = (webhooks: boolean) =>
    store.create({ pluginOptions: { webhooks }, steps: [makeStepState({ id: 's', name: 's', kind: STEP_KIND.agent, status: STEP_STATUS.pending, iterations: 0 })] });
  /** Opted in AFTER creation, so a case about transitions sees no creation-time task.subscribed. */
  const optedIn = () => {
    const run = create(false);
    return store.updateRun(run.id, { pluginOptions: { webhooks: true } })!;
  };

  const attach = (fetchImpl: typeof fetch, extra: Partial<TaskWebhookOptions> = {}, triggers?: WebhookTrigger[]) => {
    hook = new TaskWebhook(store.lifecycle, store, {
      resolveProject: async () => ({
        id: 'proj',
        webhooks: [{ ...target, token: 'secret-token', ...(triggers === undefined ? {} : { triggers }) }],
      }),
      origin: () => 'http://127.0.0.1:4321',
      dataDir,
      dryRun: false,
      fetch: fetchImpl,
      sleep: async () => undefined,
      ...extra,
    });
    return hook;
  };

  it('POSTs each entry into a selected state with the Bearer token, in order', async () => {
    const { calls, fetchImpl } = recorder();
    const webhook = attach(fetchImpl, {}, ['running', 'needs-you']);
    const run = create(true);
    setRunStatus(store, run.id, RUN_STATUS.running);
    setRunStatus(store, run.id, RUN_STATUS.waiting);
    await webhook.idle();

    expect(calls.map((call) => [call.body.event, call.body.previousStatus, call.body.status, call.body.state])).toEqual([
      ['task.subscribed', null, 'queued', null],
      ['task.status', 'queued', 'running', 'running'],
      ['task.status', 'running', 'waiting', 'needs-you'],
    ]);
    expect(calls[0]!.url).toBe('https://bot.example/hook');
    expect(calls[0]!.headers.authorization).toBe('Bearer secret-token');
    expect(calls.map((call) => call.body.seq)).toEqual([1, 2, 3]);
    expect(calls[2]!.body).toMatchObject({
      projectId: 'proj',
      runId: run.id,
      url: `http://127.0.0.1:4321/p/proj/tasks/${run.id}`,
      task: { id: run.id, status: RUN_STATUS.waiting, notify: true },
    });
    expect(store.getRun(run.id)?.webhook?.lastDeliveredAt).toBeTruthy();
  });

  it('sends nothing for a run that did not opt in', async () => {
    const { calls, fetchImpl } = recorder();
    const webhook = attach(fetchImpl);
    const quiet = create(false);
    setRunStatus(store, quiet.id, RUN_STATUS.running);
    await webhook.idle();
    expect(calls).toEqual([]);
  });

  it('sends task.subscribed when a run is created opted in, so a queued run is announced (#594 review)', async () => {
    const { calls, fetchImpl } = recorder();
    const webhook = attach(fetchImpl);
    const run = create(true);
    await webhook.idle();
    expect(calls.map((call) => call.body.event)).toEqual(['task.subscribed']);
    expect(calls[0]!.body).toMatchObject({ runId: run.id, status: RUN_STATUS.queued, previousStatus: null, seq: 1 });
    expect(calls[0]!.body).not.toHaveProperty('message');
  });

  it('sends a question as one task.question under Needs you, not a task.status beside it', async () => {
    const { calls, fetchImpl } = recorder();
    const webhook = attach(fetchImpl);
    const run = optedIn();
    setRunStatus(store, run.id, RUN_STATUS.running);
    // The ask lands mid-turn, while the run still runs; the park is what enters Needs you.
    store.commitWait(run.id, { id: '00000000-0000-4000-8000-0000000000ac', kind: WAIT_KIND.human, source: WAIT_SOURCE.agent, via: WAIT_VIA.squawk_ask, registeredAt: '2026-09-05T00:00:00.000Z', phase: WAIT_PHASE.open, turnId: 'turn-1' });
    setRunStatus(store, run.id, RUN_STATUS.waiting);
    await webhook.idle();
    expect(calls.map((call) => [call.body.event, call.body.state, call.body.previousStatus])).toEqual([
      ['task.question', 'needs-you', 'running'],
    ]);
  });

  // A question card opens after the run is under Needs you: `squawk_ask` commits its barrier wait
  // first, and a later question can open beside a card that is not one.
  it('sends task.question each time the run goes from no open question card to one', async () => {
    const { calls, fetchImpl } = recorder();
    const webhook = attach(fetchImpl);
    const run = optedIn();
    setRunStatus(store, run.id, RUN_STATUS.running);
    const ids = ['00000000-0000-4000-8000-0000000000c1', '00000000-0000-4000-8000-0000000000c2', '00000000-0000-4000-8000-0000000000c3'];
    const questionCard = (id: string, askSeq: number, phase: SupervisorCard['phase'] = 'open'): SupervisorCard => ({
      id, key: `ask:${id}`, kind: 'question', authority: 'supervisor', blocking: true, notify: 'while-open', phase, title: `Q${askSeq}`,
      payload: { askSeq, questions: [{ header: `Q${askSeq}`, question: `Question ${askSeq}?` }] },
      createdAt: run.createdAt, updatedAt: run.createdAt, createdByRunId: run.id,
    });
    store.commitWait(run.id, makeCardWait({ id: '00000000-0000-4000-8000-0000000000b1', cardIds: ids }));
    store.updateRun(run.id, { cards: [questionCard(ids[0]!, 1)] });
    store.updateRun(run.id, { cards: [questionCard(ids[0]!, 1), questionCard(ids[1]!, 2)] });
    store.updateRun(run.id, { cards: [questionCard(ids[0]!, 1, 'submitted'), questionCard(ids[1]!, 2, 'cleared')] });
    store.updateRun(run.id, { cards: [questionCard(ids[0]!, 1, 'submitted'), questionCard(ids[1]!, 2, 'cleared'), questionCard(ids[2]!, 3)] });
    await webhook.idle();
    expect(calls.map((call) => [call.body.event, call.body.state])).toEqual([
      ['task.status', 'needs-you'],
      ['task.question', 'needs-you'],
      ['task.question', 'needs-you'],
    ]);
    expect(calls[2]!.body.task).toMatchObject({ question: [{ header: 'Q3', question: 'Question 3?' }] });
  });

  // hearsay-tools/cezarion#1458: the payload carries the context the card shows above the question.
  it('carries the pending question and its context in task.question', async () => {
    const { calls, fetchImpl } = recorder();
    const webhook = attach(fetchImpl);
    const run = optedIn();
    setRunStatus(store, run.id, RUN_STATUS.running);
    const questions = [{ header: 'Choice', question: 'Which module?', options: [{ label: 'Parser' }, { label: 'Runner' }] }];
    store.eventLog.appendEvent(run.id, { type: 'ask.requested', requestId: 'ask-1', context: '## Findings', questions });
    store.commitWait(run.id, { id: '00000000-0000-4000-8000-0000000000ad', kind: WAIT_KIND.human, source: WAIT_SOURCE.agent, via: WAIT_VIA.squawk_ask, registeredAt: '2026-09-05T00:00:00.000Z', phase: WAIT_PHASE.open, turnId: 'turn-1', context: '## Findings', questions });
    setRunStatus(store, run.id, RUN_STATUS.waiting);
    await webhook.idle();
    expect(calls.map((call) => call.body.event)).toEqual(['task.question']);
    expect(calls[0]!.body.task).toMatchObject({ question: questions, questionContext: '## Findings' });
  });

  // hearsay-tools/cezarion#1808: the payload's question fields are the ones `cez task status` prints,
  // from the same ask projection. Each case pins the delivered task fields as stored.
  const choice = [{ header: 'Choice', question: 'Which module?', options: [{ label: 'Parser' }, { label: 'Runner', description: 'The executor' }] }];
  const open = [{ header: 'Name', question: 'What should it be called?' }, { header: 'Tags', question: 'Which tags?', options: [{ label: 'a' }, { label: 'b' }], multiSelect: true }];
  it.each([
    ['an ask without context', [{ requestId: 'ask-1', questions: choice }], { question: choice }, ['questionContext']],
    ['open and multiSelect questions', [{ requestId: 'ask-1', context: 'Two.', questions: open }], { question: open, questionContext: 'Two.' }, []],
    ['only the newest of two asks', [{ requestId: 'ask-1', context: 'old', questions: open }, { requestId: 'ask-2', questions: choice }], { question: choice }, ['questionContext']],
    ['an ask the questions schema rejects', [{ requestId: 'ask-1', context: 'ctx', questions: [{ header: 'Far too long a header', question: 'Which?' }] }], {}, ['question', 'questionContext']],
  ])('delivers %s in task.question', async (_name, asks, expected, absent) => {
    const { calls, fetchImpl } = recorder();
    const webhook = attach(fetchImpl);
    const run = optedIn();
    setRunStatus(store, run.id, RUN_STATUS.running);
    for (const ask of asks) store.eventLog.appendEvent(run.id, { type: 'ask.requested', ...ask });
    store.commitWait(run.id, { id: '00000000-0000-4000-8000-0000000000ae', kind: WAIT_KIND.human, source: WAIT_SOURCE.agent, via: WAIT_VIA.squawk_ask, registeredAt: '2026-09-05T00:00:00.000Z', phase: WAIT_PHASE.open, turnId: 'turn-1' });
    setRunStatus(store, run.id, RUN_STATUS.waiting);
    await webhook.idle();
    expect(calls.map((call) => call.body.event)).toEqual(['task.question']);
    expect(calls[0]!.body.task).toMatchObject(expected);
    for (const key of absent) expect(calls[0]!.body.task).not.toHaveProperty(key);
  });

  it('delivers no question once a delivery answered the ask', async () => {
    const { calls, fetchImpl } = recorder();
    const webhook = attach(fetchImpl);
    const run = optedIn();
    setRunStatus(store, run.id, RUN_STATUS.running);
    const asked = store.eventLog.appendEvent(run.id, { type: 'ask.requested', requestId: 'ask-1', context: 'ctx', questions: choice });
    store.eventLog.appendEvent(run.id, { type: 'human-input-delivered', askSeq: asked.seq, source: 'human' });
    store.commitWait(run.id, { id: '00000000-0000-4000-8000-0000000000af', kind: WAIT_KIND.human, source: WAIT_SOURCE.agent, via: WAIT_VIA.squawk_ask, registeredAt: '2026-09-05T00:00:00.000Z', phase: WAIT_PHASE.open, turnId: 'turn-1' });
    setRunStatus(store, run.id, RUN_STATUS.waiting);
    await webhook.idle();
    expect(calls.map((call) => call.body.event)).toEqual(['task.question']);
    expect(calls[0]!.body.task).not.toHaveProperty('question');
    expect(calls[0]!.body.task).not.toHaveProperty('questionContext');
  });

  it('with no stored triggers sends only Needs you, Failed, Done and Cancelled', async () => {
    const { calls, fetchImpl } = recorder();
    const webhook = attach(fetchImpl);
    const enter = (patch: NonNullable<Parameters<typeof setRunStatus>[3]> & { status: Parameters<typeof setRunStatus>[2] }) => {
      const run = optedIn();
      setRunStatus(store, run.id, RUN_STATUS.running);
      const { status, ...extras } = patch;
      setRunStatus(store, run.id, status, extras);
    };
    enter({ status: RUN_STATUS.waiting });
    enter({ status: RUN_STATUS.failed });
    enter({ status: RUN_STATUS.waiting, autoResumeAt: '2026-10-20T23:00:00.000Z' });
    enter({ status: RUN_STATUS.done });
    enter({ status: RUN_STATUS.cancelled });
    enter({ status: RUN_STATUS.queued });
    await webhook.idle();
    expect(calls.map((call) => call.body.state).sort()).toEqual(['cancelled', 'done', 'failed', 'needs-you']);
  });

  it('sends nothing but task.subscribed for an empty selection', async () => {
    const { calls, fetchImpl } = recorder();
    const webhook = attach(fetchImpl, {}, []);
    const run = create(true);
    setRunStatus(store, run.id, RUN_STATUS.running);
    setRunStatus(store, run.id, RUN_STATUS.done);
    await webhook.idle();
    expect(calls.map((call) => call.body.event)).toEqual(['task.subscribed']);
  });

  it('sends nothing when the run leaves a selected state for an unselected one, and one delivery on re-entry', async () => {
    const { calls, fetchImpl } = recorder();
    const webhook = attach(fetchImpl, {}, ['running']);
    const run = optedIn();
    setRunStatus(store, run.id, RUN_STATUS.running);
    store.updateRun(run.id, { title: 'renamed' });
    setRunStatus(store, run.id, RUN_STATUS.waiting);
    setRunStatus(store, run.id, RUN_STATUS.running);
    await webhook.idle();
    expect(calls.map((call) => [call.body.state, call.body.seq])).toEqual([['running', 1], ['running', 2]]);
  });

  it('reads the selection per delivery, so a settings change applies without a restart', async () => {
    const { calls, fetchImpl } = recorder();
    let triggers: WebhookTrigger[] = ['done'];
    const webhook = attach(fetchImpl, {
      resolveProject: async () => ({ id: 'proj', webhooks: [{ ...target, triggers }] }),
    });
    const first = optedIn();
    setRunStatus(store, first.id, RUN_STATUS.running);
    await webhook.idle();
    triggers = ['running'];
    const second = optedIn();
    setRunStatus(store, second.id, RUN_STATUS.running);
    await webhook.idle();
    expect(calls.map((call) => call.body.runId)).toEqual([second.id]);
  });

  // hearsay-tools/cezarion#1233: a CI park is `waiting` with an open wait.
  it('with waiting-ci selected sends one delivery each time a run starts waiting on CI', async () => {
    const { calls, fetchImpl } = recorder();
    const webhook = attach(fetchImpl, {}, ['waiting-ci']);
    const run = optedIn();
    setRunStatus(store, run.id, RUN_STATUS.running);
    const now = Date.now();
    store.commitWait(run.id, { id: '55555555-5555-4555-8555-555555555555', kind: WAIT_KIND.pr, source: WAIT_SOURCE.agent, via: WAIT_VIA.squawk_wait,
      registeredAt: new Date(now).toISOString(), deadline: new Date(now + 1_800_000).toISOString(), phase: WAIT_PHASE.open, turnId: 'turn-1',
      prUrl: 'https://github.com/o/r/pull/12', repository: 'o/r', prNumber: 12, headSha: 'a'.repeat(40), generation: 'gen-1', timeoutSeconds: 1800, until: 'checks' as const, wakeOnConflict: true });
    setRunStatus(store, run.id, RUN_STATUS.waiting);
    store.updateRun(run.id, { title: 'still on CI' });
    setRunStatus(store, run.id, RUN_STATUS.running);
    setRunStatus(store, run.id, RUN_STATUS.waiting);
    await webhook.idle();
    expect(calls.map((call) => call.body.event)).toEqual(['task.status', 'task.status']);
    expect(calls.at(-1)!.body).toMatchObject({
      event: 'task.status', state: 'waiting-ci', status: RUN_STATUS.waiting, previousStatus: 'running',
      task: { status: RUN_STATUS.waiting, attentionLabel: 'waiting for CI' },
    });
  });

  it('only waits it has no option for match waiting-other', async () => {
    const { calls, fetchImpl } = recorder();
    const webhook = attach(fetchImpl, {}, WEBHOOK_TRIGGERS.filter((trigger) => trigger !== 'needs-you'));
    const run = optedIn();
    setRunStatus(store, run.id, RUN_STATUS.running);
    // No wait kind the store writes today lacks an option, so the record a later kind would
    // produce goes straight to the subscriber, as the `run.updated` the store publishes for a write.
    const parked = { ...store.getRun(run.id)!, status: RUN_STATUS.waiting, waitingOn: { kind: 'future-wait' } };
    publishRunWrite(store.lifecycle, parked, snapshotRun(store.getRun(run.id)!));
    await webhook.idle();
    // The store's own record is still `running`; only the emitted one parked.
    expect(calls.map((call) => call.body.state).slice(0, 2)).toEqual(['running', 'waiting-other']);
  });

  it('delivers task.status and task.question solely from run.attention-changed, including waiting-workers <-> waiting-other', async () => {
    const { calls, fetchImpl } = recorder();
    const webhook = attach(fetchImpl, {}, ['waiting-workers', 'waiting-other', 'needs-you']);
    const run = optedIn();
    setRunStatus(store, run.id, RUN_STATUS.running);

    // Raw run.updated without run.attention-changed delivers nothing.
    const rawDone = { ...store.getRun(run.id)!, status: RUN_STATUS.done };
    store.lifecycle.publish('run.updated', { run: rawDone, before: snapshotRun(store.getRun(run.id)!) });
    await webhook.idle();
    expect(calls).toEqual([]);

    // Same-rung transitions under waiting-on-workers: waiting-workers -> waiting-other -> waiting-workers.
    const workerWait = makeWorkerWait({ id: '00000000-0000-4000-8000-000000000101', ids: ['00000000-0000-4000-8000-000000000111'] });
    const peerWait = makePeerWait({ id: '00000000-0000-4000-8000-000000000102', ids: ['00000000-0000-4000-8000-000000000122'] });
    setRunStatus(store, run.id, RUN_STATUS.waiting, { waits: [workerWait] });
    setRunStatus(store, run.id, RUN_STATUS.waiting, { waits: [peerWait] });
    setRunStatus(store, run.id, RUN_STATUS.waiting, { waits: [workerWait] });
    // Unrelated update while still waiting-workers emits no delivery.
    store.updateRun(run.id, { title: 'same state' });
    await webhook.idle();

    expect(calls.map((call) => [call.body.event, call.body.state, call.body.seq])).toEqual([
      ['task.status', 'waiting-workers', 1],
      ['task.status', 'waiting-other', 2],
      ['task.status', 'waiting-workers', 3],
    ]);
  });

  it('sends task.subscribed with the hand-off note', async () => {
    const { calls, fetchImpl } = recorder();
    const webhook = attach(fetchImpl);
    const run = optedIn();
    webhook.subscribed(run.id, 'take over from here');
    await webhook.idle();
    expect(calls).toHaveLength(1);
    expect(calls[0]!.body).toMatchObject({ event: 'task.subscribed', message: 'take over from here', previousStatus: null });
  });

  it('retries a 5xx three times, then records the failure without touching the status', async () => {
    const { calls, fetchImpl } = recorder(() => new Response('down', { status: 503 }));
    const webhook = attach(fetchImpl);
    const run = optedIn();
    setRunStatus(store, run.id, RUN_STATUS.done);
    await webhook.idle();

    expect(calls).toHaveLength(WEBHOOK_ATTEMPTS);
    // One deliveryId across the retries, so a receiver can dedupe.
    expect(new Set(calls.map((call) => call.body.deliveryId)).size).toBe(1);
    const after = store.getRun(run.id)!;
    expect(after.status).toBe('done');
    expect(after.webhook?.lastError).toBe('Bot: HTTP 503');
    const failed = store.readEvents(run.id).flatMap(localEvidence).filter((event) => event.type === 'webhook.failed');
    expect(failed).toHaveLength(1);
    expect(failed[0]).toMatchObject({ event: 'task.status', attempts: 3, status: 503 });
  });

  it('treats a timeout as a failed attempt', async () => {
    // An endpoint that never answers: the per-attempt deadline is what ends each try.
    const calls: Call[] = [];
    const timeoutFetch = (async (url: string, init: RequestInit) => {
      calls.push({ url, headers: {}, body: {} });
      return new Promise<Response>((_, reject) => {
        init.signal?.addEventListener('abort', () => reject(init.signal?.reason));
      });
    }) as unknown as typeof fetch;
    const webhook = attach(timeoutFetch, { timeoutMs: 10 });
    const run = optedIn();
    setRunStatus(store, run.id, RUN_STATUS.done);
    await webhook.idle();
    expect(calls).toHaveLength(WEBHOOK_ATTEMPTS);
    expect(store.getRun(run.id)?.webhook?.lastError).toBe('Bot: timed out');
    expect(store.getRun(run.id)?.status).toBe('done');
  });

  it('does not retry a 4xx the endpoint meant', async () => {
    const { calls, fetchImpl } = recorder(() => new Response(null, { status: 401 }));
    const webhook = attach(fetchImpl);
    const run = optedIn();
    setRunStatus(store, run.id, RUN_STATUS.done);
    await webhook.idle();
    expect(calls).toHaveLength(1);
    expect(store.getRun(run.id)?.webhook?.lastError).toBe('Bot: HTTP 401');
  });

  it('under dry run sends nothing and logs the payload as a run event', async () => {
    const { calls, fetchImpl } = recorder();
    const webhook = attach(fetchImpl, { dryRun: true });
    const run = optedIn();
    setRunStatus(store, run.id, RUN_STATUS.done);
    await webhook.idle();
    expect(calls).toEqual([]);
    const logged = store.readEvents(run.id).flatMap(localEvidence).filter((event) => event.type === 'webhook.dry-run');
    expect(logged).toHaveLength(1);
    expect(logged[0]).toMatchObject({ event: 'task.status', payload: { status: RUN_STATUS.done, previousStatus: 'queued', state: 'done' } });
    expect(JSON.stringify(logged[0])).not.toContain('secret-token');
  });

  // hearsay-tools/cezarion#1576: several webhooks, each with its own selection and queue.
  it('sends each webhook only its own selected states, with its own seq and name', async () => {
    const { calls, fetchImpl } = recorder();
    const webhook = attach(fetchImpl, {
      resolveProject: async () => ({
        id: 'proj',
        webhooks: [
          { id: 'a', name: 'Done bot', url: 'https://a.example/hook', triggers: ['done'] },
          { id: 'b', name: 'Run bot', url: 'https://b.example/hook', triggers: ['running', 'done'] },
        ],
      }),
    });
    const run = optedIn();
    setRunStatus(store, run.id, RUN_STATUS.running);
    setRunStatus(store, run.id, RUN_STATUS.done);
    await webhook.idle();
    const sent = (url: string) => calls.filter((call) => call.url === url).map((call) => [call.body.state, call.body.seq, call.body.webhook]);
    expect(sent('https://a.example/hook')).toEqual([['done', 1, { id: 'a', name: 'Done bot' }]]);
    expect(sent('https://b.example/hook')).toEqual([
      ['running', 1, { id: 'b', name: 'Run bot' }],
      ['done', 2, { id: 'b', name: 'Run bot' }],
    ]);
  });

  it('keeps delivering to other webhooks when one fails, and names the failed one', async () => {
    const { calls, fetchImpl } = recorder((call) => new Response(null, { status: call.url.startsWith('https://a.') ? 500 : 204 }));
    const webhook = attach(fetchImpl, {
      resolveProject: async () => ({
        id: 'proj',
        webhooks: [
          { id: 'a', name: 'Broken bot', url: 'https://a.example/hook', triggers: ['done'] },
          { id: 'b', name: 'Good bot', url: 'https://b.example/hook', triggers: ['done'] },
        ],
      }),
    });
    const run = optedIn();
    setRunStatus(store, run.id, RUN_STATUS.running);
    setRunStatus(store, run.id, RUN_STATUS.done);
    await webhook.idle();
    expect(calls.filter((call) => call.url.startsWith('https://a.'))).toHaveLength(WEBHOOK_ATTEMPTS);
    expect(calls.filter((call) => call.url.startsWith('https://b.'))).toHaveLength(1);
    const after = store.getRun(run.id)!;
    expect(after.status).toBe('done');
    // B's success does not hide A's failure.
    expect(after.webhook).toMatchObject({ lastError: 'Broken bot: HTTP 500', lastErrorWebhookId: 'a' });
    expect(after.webhook?.lastDeliveredAt).toBeDefined();
    const failed = store.readEvents(run.id).flatMap(localEvidence).filter((event) => event.type === 'webhook.failed');
    expect(failed).toEqual([expect.objectContaining({ webhookId: 'a', webhookName: 'Broken bot', status: 500 })]);
  });

  it('does not let a slow webhook hold up another', async () => {
    let release!: () => void;
    const held = new Promise<void>((done) => { release = done; });
    const { calls, fetchImpl } = recorder(async (call) => {
      if (call.url.startsWith('https://a.')) await held;
      return new Response(null, { status: 204 });
    });
    const webhook = attach(fetchImpl, {
      resolveProject: async () => ({
        id: 'proj',
        webhooks: [
          { id: 'a', name: 'Slow', url: 'https://a.example/hook', triggers: ['done'] },
          { id: 'b', name: 'Fast', url: 'https://b.example/hook', triggers: ['done'] },
        ],
      }),
    });
    const run = optedIn();
    setRunStatus(store, run.id, RUN_STATUS.done);
    // bound: the fast webhook's one POST; the slow one stays held until released below.
    await expect.poll(() => calls.filter((call) => call.url.startsWith('https://b.')).length, { timeout: 10_000 }).toBe(1);
    release();
    await webhook.idle();
    expect(calls).toHaveLength(2);
  });

  /** A send queued behind a held one reads the webhook again when its turn comes (#1639 review):
   *  `edit` changes the settings while the first send is held. */
  async function queuedBehindHeld(edit: (webhooks: TaskWebhookTarget[]) => TaskWebhookTarget[]) {
    let release!: () => void;
    const held = new Promise<void>((done) => { release = done; });
    const { calls, fetchImpl } = recorder(async (_call, index) => {
      if (index === 0) await held;
      return new Response(null, { status: 204 });
    });
    let webhooks: TaskWebhookTarget[] = [{ ...target, token: 'old-token', triggers: ['running', 'done'] }];
    let resolved = 0;
    const webhook = attach(fetchImpl, { resolveProject: async () => { resolved += 1; return { id: 'proj', webhooks }; } });
    const run = optedIn();
    setRunStatus(store, run.id, RUN_STATUS.running);
    // bound: the first POST starts and is held until released below.
    await expect.poll(() => calls.length, { timeout: 10_000 }).toBe(1);
    setRunStatus(store, run.id, RUN_STATUS.done);
    // bound: the second change is dispatched against the settings as they were, then queued.
    await expect.poll(() => resolved, { timeout: 10_000 }).toBe(2);
    webhooks = edit(webhooks);
    release();
    await webhook.idle();
    return calls;
  }

  it('sends a queued delivery to the endpoint as edited while it waited', async () => {
    const calls = await queuedBehindHeld(([first]) => [{ ...first!, url: 'https://new.example/hook', token: 'new-token' }]);
    expect(calls.map((call) => call.url)).toEqual(['https://bot.example/hook', 'https://new.example/hook']);
    expect(calls[1]!.headers.authorization).toBe('Bearer new-token');
  });

  it('drops a queued delivery once its webhook is removed or stops wanting that state', async () => {
    expect(await queuedBehindHeld(() => [])).toHaveLength(1);
    hook?.dispose();
    expect(await queuedBehindHeld(([first]) => [{ ...first!, triggers: ['running'] }])).toHaveLength(1);
  });

  it('stops sending once the project webhook is removed', async () => {
    const { calls, fetchImpl } = recorder();
    const webhook = attach(fetchImpl, { resolveProject: async () => ({ id: 'proj', webhooks: [] }) });
    const run = create(true);
    setRunStatus(store, run.id, RUN_STATUS.running);
    await webhook.idle();
    expect(calls).toEqual([]);
  });

  // A restart: the store publishes nothing for the runs it loads (store-lifecycle.test.ts), and the
  // lifecycle replays nothing to a new subscriber.
  it('does not report runs that already existed when it attached, until a write changes their state', async () => {
    const run = create(true);
    setRunStatus(store, run.id, RUN_STATUS.running);
    const loaded = store.seed({ status: RUN_STATUS.waiting, pluginOptions: { webhooks: true } });
    const { calls, fetchImpl } = recorder();
    const webhook = attach(fetchImpl);
    store.updateRun(run.id, { title: 'renamed' });
    store.updateRun(loaded.id, { title: 'renamed' });
    await webhook.idle();
    expect(calls).toEqual([]);
    setRunStatus(store, run.id, RUN_STATUS.done);
    await webhook.idle();
    expect(calls.map((call) => [call.body.event, call.body.runId, call.body.previousStatus, call.body.state])).toEqual([
      ['task.status', run.id, 'running', 'done'],
    ]);
  });

  // A run this process never saw created (another writer's row, first written or replaced here)
  // is reported by its change, never announced with task.subscribed.
  it('sends task.status for an unseen run only when its first update changes the derived state', async () => {
    const { calls, fetchImpl } = recorder();
    const webhook = attach(fetchImpl);
    const unchanged = store.seed({ status: RUN_STATUS.running, pluginOptions: { webhooks: true } });
    store.updateRun(unchanged.id, { title: 'renamed' });
    const changed = store.seed({ status: RUN_STATUS.running, pluginOptions: { webhooks: true } });
    setRunStatus(store, changed.id, RUN_STATUS.failed);
    await webhook.idle();
    expect(calls.map((call) => [call.body.event, call.body.runId, call.body.previousStatus, call.body.state])).toEqual([
      ['task.status', changed.id, 'running', 'failed'],
    ]);
  });
});

describe('TaskWebhooks', () => {
  let dataDir: string;
  let root: string;
  const savedDryRun = process.env.HSQ_DRY_RUN;
  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'cez-webhooks-')));
    dataDir = join(root, '.ai/squawk');
    delete process.env.HSQ_DRY_RUN;
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    rmSync(root, { recursive: true, force: true });
    if (savedDryRun === undefined) delete process.env.HSQ_DRY_RUN;
    else process.env.HSQ_DRY_RUN = savedDryRun;
  });

  it('holds recovery-time deliveries until the origin is known, and resolves the default alias by root', async () => {
    const entry = await registerProject(root, undefined, testHome());
    await mergeWriteWorkspaceConfig((config) => {
      config.projects.find((p) => p.id === entry.id)!.webhook = { url: 'https://bot.example/hook', token: 't' };
    }, testHome());
    const resolved = await registry.registryEntry('default', root, testHome());
    const lookup = vi.spyOn(registry, 'registryEntry').mockResolvedValue(resolved);
    const store = fakeRuns(dataDir);
    const { calls, fetchImpl } = recorder();
    const hooks = new TaskWebhooks({ home: testHome(), fetch: fetchImpl });
    const hook = hooks.attach({ id: 'default', root, store });
    expect(hooks.attach({ id: 'default', root, store })).toBe(hook);

    vi.useFakeTimers();
    const run = store.create({ pluginOptions: { webhooks: true } });
    setRunStatus(store, run.id, RUN_STATUS.done);
    await vi.advanceTimersByTimeAsync(20);
    expect(lookup).not.toHaveBeenCalled();
    expect(calls).toEqual([]);

    hooks.setOrigin('http://127.0.0.1:4321');
    await hook.idle();
    expect(calls.map((call) => call.body.event)).toEqual(['task.subscribed', 'task.status']);
    expect(calls[1]!.body).toMatchObject({ projectId: entry.id, url: `http://127.0.0.1:4321/p/${entry.id}/tasks/${run.id}` });
    hook.dispose();
  });
});

describe('sendAgentReport', () => {
  let dataDir: string;
  let store: FakeRuns;
  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'cez-agent-report-'));
    store = fakeRuns(dataDir);
  });
  afterEach(() => {
    rmSync(dataDir, { recursive: true, force: true });
  });

  const report = { id: 'friction', name: 'Friction reports', url: 'https://bot.example/friction', token: 'secret-token' };

  it('POSTs an agent.report with the run link and records it on the thread', async () => {
    const run = store.create();
    const { calls, fetchImpl } = recorder();
    const result = await sendAgentReport({
      projectId: 'proj',
      webhook: report,
      input: { runId: run.id, title: 'Squeal denied an edit', message: '## What happened\n…', data: { severity: 'low' } },
      store,
      origin: 'http://127.0.0.1:4321',
      dryRun: false,
      fetch: fetchImpl,
      sleep: async () => undefined,
    });
    expect(result).toMatchObject({ ok: true, attempts: 1, status: 204 });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.headers.authorization).toBe('Bearer secret-token');
    expect(calls[0]!.body).toMatchObject({
      event: 'agent.report',
      deliveryId: result.deliveryId,
      projectId: 'proj',
      webhook: { id: 'friction', name: 'Friction reports' },
      runId: run.id,
      url: `http://127.0.0.1:4321/p/proj/tasks/${run.id}`,
      title: 'Squeal denied an edit',
      message: '## What happened\n…',
      data: { severity: 'low' },
      task: expect.objectContaining({ id: run.id }),
    });
    expect(store.readEvents(run.id).flatMap(localEvidence).filter((event) => event.type === 'webhook.report')).toEqual([
      expect.objectContaining({ webhookId: 'friction', webhookName: 'Friction reports', ok: true, title: 'Squeal denied an edit' }),
    ]);
    expect(store.getRun(run.id)!.status).toBe('queued');
  });

  it('reports a failure after the retries without touching the run status', async () => {
    const run = store.create();
    const { calls, fetchImpl } = recorder(() => new Response(null, { status: 503 }));
    const result = await sendAgentReport({
      projectId: 'proj', webhook: report, input: { runId: run.id, message: 'm' }, store, dryRun: false, fetch: fetchImpl, sleep: async () => undefined,
    });
    expect(result).toMatchObject({ ok: false, attempts: WEBHOOK_ATTEMPTS, status: 503, error: 'HTTP 503' });
    expect(calls).toHaveLength(WEBHOOK_ATTEMPTS);
    expect(store.readEvents(run.id).flatMap(localEvidence).filter((event) => event.type === 'webhook.report')).toEqual([
      expect.objectContaining({ ok: false, error: 'HTTP 503', webhookName: 'Friction reports' }),
    ]);
    expect(store.getRun(run.id)!.status).toBe('queued');
  });

  it('removes a reflected endpoint token from errors, public notes and structured report evidence', async () => {
    const run = store.create();
    const result = await sendAgentReport({
      projectId: 'proj', webhook: report, input: { runId: run.id, title: 'Title secret-token', message: 'm' }, store, dryRun: false,
      fetch: async () => { throw Error('rejected secret-token'); }, sleep: async () => undefined,
    });
    expect(result.ok).toBe(false);
    expect(JSON.stringify([result, store.readEvents(run.id)])).not.toContain('secret-token');
  });

  it('scrubs short quoted and punctuated credentials without changing status words', async () => {
    const run = store.create();
    const result = await sendAgentReport({
      projectId: 'proj', webhook: { ...report, token: 't' }, input: { runId: run.id, message: 'm' }, store, dryRun: false,
      fetch: async () => { throw Error('status: "t", (t).'); }, sleep: async () => undefined,
    });
    expect(result.error).toBe('status: "[redacted]", ([redacted]).');
    expect(store.readEvents(run.id).flatMap(localEvidence)[0]?.error).toBe(result.error);
  });

  it('sends nothing under dry run and never logs the token', async () => {
    const run = store.create();
    const { calls, fetchImpl } = recorder();
    const result = await sendAgentReport({ projectId: 'proj', webhook: report, input: { runId: run.id, message: 'm' }, store, dryRun: true, fetch: fetchImpl });
    expect(result).toMatchObject({ ok: true, dryRun: true, attempts: 0 });
    expect(calls).toEqual([]);
    expect(JSON.stringify(store.readEvents(run.id))).not.toContain('secret-token');
  });
});

function localEvidence(event: { type: string; evidence?: unknown }) {
  return event.type === 'cockpit.note' && event.evidence ? [event.evidence as Record<string, unknown>] : [];
}
