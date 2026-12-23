import type { TaskState } from '@hearsay-tools/squawk/plugin/contract/attention-constants';
import type { ServerPluginContext, ServerProjectHandle } from '@hearsay-tools/squawk/plugin';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { RUN_STATUS } from './deliveries.testkit.ts';
import { checksWait, evidence, openWebhookHost, questionWait, taskWait, withoutDeliveries, type RunPatch, type WebhookHost } from './host.testkit.ts';
import { webhooksServerHook } from './server-plugin.ts';
import { sendAgentReport, TaskWebhook, WEBHOOK_ATTEMPTS, type TaskWebhookOptions, type TaskWebhookTarget } from './webhook.ts';

/** What a change of a task turns into on the wire, and what a failing endpoint may change: one
 *  thread line, never the status of the task. */

const target = { id: 'bot', name: 'Bot', url: 'https://bot.example/hook' };

interface Call { url: string; headers: Record<string, string>; body: Record<string, unknown> }

function recorder(answer: (call: Call, index: number) => Response | Promise<Response> = () => new Response(null, { status: 204 })) {
  const calls: Call[] = [];
  const fetchImpl: typeof fetch = async (url, init) => {
    const call = { url: String(url), headers: init?.headers as Record<string, string>, body: JSON.parse(String(init?.body)) as Record<string, unknown> };
    calls.push(call);
    return answer(call, calls.length - 1);
  };
  return { calls, fetchImpl };
}

let kit: WebhookHost;
beforeEach(async () => { kit = await openWebhookHost({}, withoutDeliveries); });
afterEach(async () => { await kit.close(); });

const createTask = (on: boolean) => kit.store.createRun({ title: 'Task', task: 'Do it', workflow: 'quick-task', pluginOptions: { webhooks: on }, steps: [] });
type Status = NonNullable<RunPatch['status']>;
const setStatus = (id: string, status: Status, extras: RunPatch = {}) => kit.write(id, { ...extras, status });
const lines = (id: string, type?: string) => evidence(kit.host.runEvents(id), type);

describe('TaskWebhook', () => {
  let hook: TaskWebhook | undefined;
  afterEach(() => { hook?.dispose(); });

  /** Turned on after creation, so a case about later changes sees no `task.subscribed`. */
  const optedIn = () => kit.write(createTask(false).id, { pluginOptions: { webhooks: true } });

  const attach = (fetchImpl: typeof fetch, extra: Partial<TaskWebhookOptions> = {}, triggers?: TaskState[]) => {
    hook = new TaskWebhook(kit.store, {
      resolveProject: async () => ({
        id: 'proj',
        webhooks: [{ ...target, token: 'secret-token', ...(triggers === undefined ? {} : { triggers }) }],
      }),
      origin: () => 'http://127.0.0.1:4321',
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
    const run = createTask(true);
    setStatus(run.id, RUN_STATUS.running);
    setStatus(run.id, RUN_STATUS.waiting);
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
    expect(lines(run.id)).toEqual([]);
  });

  it('sends nothing for a run that did not opt in', async () => {
    const { calls, fetchImpl } = recorder();
    const webhook = attach(fetchImpl);
    const quiet = createTask(false);
    setStatus(quiet.id, RUN_STATUS.running);
    await webhook.idle();
    expect(calls).toEqual([]);
  });

  it('sends task.subscribed when a run is created opted in, so a queued run is announced (#594 review)', async () => {
    const { calls, fetchImpl } = recorder();
    const webhook = attach(fetchImpl);
    const run = createTask(true);
    await webhook.idle();
    expect(calls.map((call) => call.body.event)).toEqual(['task.subscribed']);
    expect(calls[0]!.body).toMatchObject({ runId: run.id, status: RUN_STATUS.queued, previousStatus: null, seq: 1 });
    expect(calls[0]!.body).not.toHaveProperty('message');
  });

  it('sends a question as one task.question under Needs you, not a task.status beside it', async () => {
    const { calls, fetchImpl } = recorder();
    const webhook = attach(fetchImpl);
    const run = optedIn();
    setStatus(run.id, RUN_STATUS.running);
    // The ask lands mid-turn, while the run still runs; the park is what enters Needs you.
    kit.write(run.id, { waits: [questionWait()] });
    setStatus(run.id, RUN_STATUS.waiting);
    await webhook.idle();
    expect(calls.map((call) => [call.body.event, call.body.state, call.body.previousStatus])).toEqual([
      ['task.question', 'needs-you', 'running'],
    ]);
  });

  // `squawk_ask` opens the card while the turn still runs, and a second question can join the first.
  it('sends task.question each time the run goes from no open question card to one', async () => {
    const { calls, fetchImpl } = recorder();
    const webhook = attach(fetchImpl);
    const run = optedIn();
    setStatus(run.id, RUN_STATUS.waiting);
    const ask = (name: string) => kit.host.askQuestion(run.id, { questions: [{ header: name, question: `Question ${name}?` }] });
    const [first, second] = [ask('Q1'), ask('Q2')];
    first.answer('one');
    second.answer('two');
    ask('Q3');
    await webhook.idle();
    expect(calls.map((call) => [call.body.event, call.body.state])).toEqual([
      ['task.status', 'needs-you'],
      ['task.question', 'needs-you'],
      // The answers ended the first wait, so the third question enters Needs you again.
      ['task.status', 'needs-you'],
      ['task.question', 'needs-you'],
    ]);
    expect(calls[3]!.body.task).toMatchObject({ question: [{ header: 'Q3', question: 'Question Q3?' }] });
  });

  // hearsay-tools/cezarion#1458: the payload carries the context the card shows above the question.
  it('carries the pending question and its context in task.question', async () => {
    const { calls, fetchImpl } = recorder();
    const webhook = attach(fetchImpl);
    const run = optedIn();
    setStatus(run.id, RUN_STATUS.running);
    const questions = [{ header: 'Choice', question: 'Which module?', options: [{ label: 'Parser' }, { label: 'Runner' }] }];
    kit.store.eventLog.appendEvent(run.id, { type: 'ask.requested', requestId: 'ask-1', context: '## Findings', questions });
    kit.write(run.id, { waits: [questionWait()] });
    setStatus(run.id, RUN_STATUS.waiting);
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
    setStatus(run.id, RUN_STATUS.running);
    for (const ask of asks) kit.store.eventLog.appendEvent(run.id, { type: 'ask.requested', ...ask });
    kit.write(run.id, { waits: [questionWait()] });
    setStatus(run.id, RUN_STATUS.waiting);
    await webhook.idle();
    expect(calls.map((call) => call.body.event)).toEqual(['task.question']);
    expect(calls[0]!.body.task).toMatchObject(expected);
    for (const key of absent) expect(calls[0]!.body.task).not.toHaveProperty(key);
  });

  it('delivers no question once a delivery answered the ask', async () => {
    const { calls, fetchImpl } = recorder();
    const webhook = attach(fetchImpl);
    const run = optedIn();
    setStatus(run.id, RUN_STATUS.running);
    const asked = kit.store.eventLog.appendEvent(run.id, { type: 'ask.requested', requestId: 'ask-1', context: 'ctx', questions: choice });
    kit.store.eventLog.appendEvent(run.id, { type: 'human-input-delivered', askSeq: asked.seq, source: 'human' });
    kit.write(run.id, { waits: [questionWait()] });
    setStatus(run.id, RUN_STATUS.waiting);
    await webhook.idle();
    expect(calls.map((call) => call.body.event)).toEqual(['task.question']);
    expect(calls[0]!.body.task).not.toHaveProperty('question');
    expect(calls[0]!.body.task).not.toHaveProperty('questionContext');
  });

  it('with no stored triggers sends only Needs you, Failed, Done and Cancelled', async () => {
    vi.setSystemTime(new Date('2026-09-05T00:00:00.000Z'));
    onTestFinished(() => { vi.useRealTimers(); });
    const { calls, fetchImpl } = recorder();
    const webhook = attach(fetchImpl);
    const enter = (patch: RunPatch & { status: Status }) => {
      const run = optedIn();
      setStatus(run.id, RUN_STATUS.running);
      const { status, ...extras } = patch;
      setStatus(run.id, status, extras);
    };
    enter({ status: RUN_STATUS.waiting });
    enter({ status: RUN_STATUS.failed });
    enter({ status: RUN_STATUS.waiting, autoResumeAt: '2026-09-05T01:00:00.000Z' });
    enter({ status: RUN_STATUS.done });
    enter({ status: RUN_STATUS.cancelled });
    enter({ status: RUN_STATUS.queued });
    await webhook.idle();
    expect(calls.map((call) => call.body.state).sort()).toEqual(['cancelled', 'done', 'failed', 'needs-you']);
  });

  it('sends nothing but task.subscribed for an empty selection', async () => {
    const { calls, fetchImpl } = recorder();
    const webhook = attach(fetchImpl, {}, []);
    const run = createTask(true);
    setStatus(run.id, RUN_STATUS.running);
    setStatus(run.id, RUN_STATUS.done);
    await webhook.idle();
    expect(calls.map((call) => call.body.event)).toEqual(['task.subscribed']);
  });

  it('sends nothing when the run leaves a selected state for an unselected one, and one delivery on re-entry', async () => {
    const { calls, fetchImpl } = recorder();
    const webhook = attach(fetchImpl, {}, ['running']);
    const run = optedIn();
    setStatus(run.id, RUN_STATUS.running);
    kit.write(run.id, { title: 'renamed' });
    setStatus(run.id, RUN_STATUS.waiting);
    setStatus(run.id, RUN_STATUS.running);
    await webhook.idle();
    expect(calls.map((call) => [call.body.state, call.body.seq])).toEqual([['running', 1], ['running', 2]]);
  });

  it('reads the selection per delivery, so a settings change applies without a restart', async () => {
    const { calls, fetchImpl } = recorder();
    let triggers: TaskState[] = ['done'];
    const webhook = attach(fetchImpl, {
      resolveProject: async () => ({ id: 'proj', webhooks: [{ ...target, triggers }] }),
    });
    const first = optedIn();
    setStatus(first.id, RUN_STATUS.running);
    await webhook.idle();
    triggers = ['running'];
    const second = optedIn();
    setStatus(second.id, RUN_STATUS.running);
    await webhook.idle();
    expect(calls.map((call) => call.body.runId)).toEqual([second.id]);
  });

  // hearsay-tools/cezarion#1233: a CI park is `waiting` with an open wait.
  it('with waiting-ci selected sends one delivery each time a run starts waiting on CI', async () => {
    const { calls, fetchImpl } = recorder();
    const webhook = attach(fetchImpl, {}, ['waiting-ci']);
    const run = optedIn();
    setStatus(run.id, RUN_STATUS.running);
    kit.write(run.id, { waits: [checksWait()] });
    setStatus(run.id, RUN_STATUS.waiting);
    kit.write(run.id, { title: 'still on CI' });
    setStatus(run.id, RUN_STATUS.running);
    setStatus(run.id, RUN_STATUS.waiting);
    await webhook.idle();
    expect(calls.map((call) => call.body.event)).toEqual(['task.status', 'task.status']);
    expect(calls.at(-1)!.body).toMatchObject({
      event: 'task.status', state: 'waiting-ci', status: RUN_STATUS.waiting, previousStatus: 'running',
      task: { status: RUN_STATUS.waiting, attentionLabel: 'waiting for CI' },
    });
  });

  it('sends one delivery for each change between waiting-workers and waiting-other', async () => {
    const { calls, fetchImpl } = recorder();
    const webhook = attach(fetchImpl, {}, ['waiting-workers', 'waiting-other', 'needs-you']);
    const run = optedIn();
    setStatus(run.id, RUN_STATUS.running);

    kit.write(run.id, { title: 'an update that keeps the state' });
    await webhook.idle();
    expect(calls).toEqual([]);

    // Same-rung transitions under waiting-on-workers: waiting-workers -> waiting-other -> waiting-workers.
    const [workerWait, peerWait] = [taskWait('supervised'), taskWait('peer')];
    setStatus(run.id, RUN_STATUS.waiting, { waits: [workerWait] });
    setStatus(run.id, RUN_STATUS.waiting, { waits: [peerWait] });
    setStatus(run.id, RUN_STATUS.waiting, { waits: [workerWait] });
    // Unrelated update while still waiting-workers emits no delivery.
    kit.write(run.id, { title: 'same state' });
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
    setStatus(run.id, RUN_STATUS.done);
    await webhook.idle();

    expect(calls).toHaveLength(WEBHOOK_ATTEMPTS);
    // One deliveryId across the retries, so a receiver can dedupe.
    expect(new Set(calls.map((call) => call.body.deliveryId)).size).toBe(1);
    const after = kit.store.getRun(run.id)!;
    expect(after.status).toBe('done');
    const failed = lines(run.id, 'webhook.failed');
    expect(failed).toHaveLength(1);
    expect(failed[0]).toMatchObject({ event: 'task.status', attempts: 3, status: 503, webhookName: 'Bot', error: 'HTTP 503' });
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
    setStatus(run.id, RUN_STATUS.done);
    await webhook.idle();
    expect(calls).toHaveLength(WEBHOOK_ATTEMPTS);
    expect(lines(run.id, 'webhook.failed')).toEqual([expect.objectContaining({ webhookName: 'Bot', error: 'timed out' })]);
    expect(kit.store.getRun(run.id)?.status).toBe('done');
  });

  it('does not retry a 4xx the endpoint meant', async () => {
    const { calls, fetchImpl } = recorder(() => new Response(null, { status: 401 }));
    const webhook = attach(fetchImpl);
    const run = optedIn();
    setStatus(run.id, RUN_STATUS.done);
    await webhook.idle();
    expect(calls).toHaveLength(1);
    expect(lines(run.id, 'webhook.failed')).toEqual([expect.objectContaining({ webhookName: 'Bot', attempts: 1, error: 'HTTP 401' })]);
  });

  it('under dry run sends nothing and logs the payload as a run event', async () => {
    const { calls, fetchImpl } = recorder();
    const webhook = attach(fetchImpl, { dryRun: true });
    const run = optedIn();
    setStatus(run.id, RUN_STATUS.done);
    await webhook.idle();
    expect(calls).toEqual([]);
    const logged = lines(run.id, 'webhook.dry-run');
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
    setStatus(run.id, RUN_STATUS.running);
    setStatus(run.id, RUN_STATUS.done);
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
    setStatus(run.id, RUN_STATUS.running);
    setStatus(run.id, RUN_STATUS.done);
    await webhook.idle();
    expect(calls.filter((call) => call.url.startsWith('https://a.'))).toHaveLength(WEBHOOK_ATTEMPTS);
    expect(calls.filter((call) => call.url.startsWith('https://b.'))).toHaveLength(1);
    const after = kit.store.getRun(run.id)!;
    expect(after.status).toBe('done');
    const failed = lines(run.id, 'webhook.failed');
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
    setStatus(run.id, RUN_STATUS.done);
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
    setStatus(run.id, RUN_STATUS.running);
    // bound: the first POST starts and is held until released below.
    await expect.poll(() => calls.length, { timeout: 10_000 }).toBe(1);
    setStatus(run.id, RUN_STATUS.done);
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
    const run = createTask(true);
    setStatus(run.id, RUN_STATUS.running);
    await webhook.idle();
    expect(calls).toEqual([]);
  });

  // After a restart the hook sees the saved tasks, and the lifecycle replays nothing to it.
  it('does not report runs that already existed when it attached, until a write changes their state', async () => {
    const [run, other] = [createTask(true), createTask(true)];
    setStatus(run.id, RUN_STATUS.running);
    setStatus(other.id, RUN_STATUS.waiting);
    const { calls, fetchImpl } = recorder();
    const webhook = attach(fetchImpl);
    for (const { id } of [run, other]) kit.write(id, { title: 'renamed' });
    await webhook.idle();
    expect(calls).toEqual([]);
    setStatus(run.id, RUN_STATUS.done);
    await webhook.idle();
    expect(calls.map((call) => [call.body.event, call.body.runId, call.body.previousStatus, call.body.state])).toEqual([
      ['task.status', run.id, 'running', 'done'],
    ]);
  });
});

describe('the deliveries of one project', () => {
  afterEach(() => { vi.unstubAllEnvs(); });

  it('holds the deliveries of recovery until the origin is known, and finds the project by its folder', async () => {
    vi.stubEnv('HSQ_DRY_RUN', '1');
    await kit.host.setProjectKeys({ webhook: { url: 'https://bot.example/hook', token: 'secret-token' } });
    const project = { ...kit.project, id: 'default' };
    webhooksServerHook.onProjectStoreOpened!(project);
    const run = createTask(true);
    setStatus(run.id, RUN_STATUS.done);
    // bound: time in which a delivery that does not wait would log its line.
    await new Promise((done) => { setTimeout(done, 50); });
    expect(lines(run.id)).toEqual([]);

    const context = { cockpitOrigin: Promise.resolve('http://127.0.0.1:4321') } as ServerPluginContext;
    webhooksServerHook.onProjectContextBuilt!({ ...project } as ServerProjectHandle, context);
    await kit.idle();
    const url = `http://127.0.0.1:4321/p/${kit.project.id}/tasks/${run.id}`;
    expect(lines(run.id, 'webhook.dry-run')).toEqual([
      expect.objectContaining({ event: 'task.subscribed', payload: expect.objectContaining({ projectId: kit.project.id, url }) }),
      expect.objectContaining({ event: 'task.status', payload: expect.objectContaining({ projectId: kit.project.id, url }) }),
    ]);
  });
});

describe('sendAgentReport', () => {
  const report = { id: 'friction', name: 'Friction reports', url: 'https://bot.example/friction', token: 'secret-token' };

  it('POSTs an agent.report with the run link and records it on the thread', async () => {
    const run = createTask(false);
    const { calls, fetchImpl } = recorder();
    const result = await sendAgentReport({
      projectId: 'proj',
      webhook: report,
      input: { runId: run.id, title: 'Squeal denied an edit', message: '## What happened\n…', data: { severity: 'low' } },
      store: kit.store,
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
    expect(lines(run.id, 'webhook.report')).toEqual([
      expect.objectContaining({ webhookId: 'friction', webhookName: 'Friction reports', ok: true, title: 'Squeal denied an edit' }),
    ]);
    expect(kit.store.getRun(run.id)!.status).toBe('queued');
  });

  it('reports a failure after the retries without touching the run status', async () => {
    const run = createTask(false);
    const { calls, fetchImpl } = recorder(() => new Response(null, { status: 503 }));
    const result = await sendAgentReport({
      projectId: 'proj', webhook: report, input: { runId: run.id, message: 'm' }, store: kit.store, dryRun: false, fetch: fetchImpl, sleep: async () => undefined,
    });
    expect(result).toMatchObject({ ok: false, attempts: WEBHOOK_ATTEMPTS, status: 503, error: 'HTTP 503' });
    expect(calls).toHaveLength(WEBHOOK_ATTEMPTS);
    expect(lines(run.id, 'webhook.report')).toEqual([
      expect.objectContaining({ ok: false, error: 'HTTP 503', webhookName: 'Friction reports' }),
    ]);
    expect(kit.store.getRun(run.id)!.status).toBe('queued');
  });

  it('removes a reflected endpoint token from errors, public notes and structured report evidence', async () => {
    const run = createTask(false);
    const result = await sendAgentReport({
      projectId: 'proj', webhook: report, input: { runId: run.id, title: 'Title secret-token', message: 'm' }, store: kit.store, dryRun: false,
      fetch: async () => { throw Error('rejected secret-token'); }, sleep: async () => undefined,
    });
    expect(result.ok).toBe(false);
    expect(JSON.stringify([result, kit.host.runEvents(run.id)])).not.toContain('secret-token');
  });

  it('scrubs short quoted and punctuated credentials without changing status words', async () => {
    const run = createTask(false);
    const result = await sendAgentReport({
      projectId: 'proj', webhook: { ...report, token: 't' }, input: { runId: run.id, message: 'm' }, store: kit.store, dryRun: false,
      fetch: async () => { throw Error('status: "t", (t).'); }, sleep: async () => undefined,
    });
    expect(result.error).toBe('status: "[redacted]", ([redacted]).');
    expect(lines(run.id)[0]?.error).toBe(result.error);
  });

  it('sends nothing under dry run and never logs the token', async () => {
    const run = createTask(false);
    const { calls, fetchImpl } = recorder();
    const result = await sendAgentReport({ projectId: 'proj', webhook: report, input: { runId: run.id, message: 'm' }, store: kit.store, dryRun: true, fetch: fetchImpl });
    expect(result).toMatchObject({ ok: true, dryRun: true, attempts: 0 });
    expect(calls).toEqual([]);
    expect(JSON.stringify(kit.host.runEvents(run.id))).not.toContain('secret-token');
  });
});
