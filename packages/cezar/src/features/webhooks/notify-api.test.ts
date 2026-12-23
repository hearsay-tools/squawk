import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { recordPosts, RUN_STATUS } from './deliveries.testkit.ts';
import { evidence, openWebhookHost, type WebhookHost } from './host.testkit.ts';
import { NO_WEBHOOK_ERROR } from './saved.ts';
import { appendHandoff } from './transcript.ts';

/** `POST /runs/:id/notify`, and a task that starts with the option on. */
let kit: WebhookHost;
let deliveries: ReturnType<typeof recordPosts>;

beforeEach(async () => {
  vi.stubEnv('HSQ_DRY_RUN', '0');
  kit = await openWebhookHost({ webhook: { url: 'https://bot.example/hook?key=private', token: 'secret-token' } });
  deliveries = recordPosts();
});
afterEach(async () => {
  deliveries.restore();
  await kit.close();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const notify = (id: string, body: Record<string, unknown>) => kit.send(kit.scoped(`/runs/${id}/notify`), 'POST', body);
const events = () => deliveries.posts.map(({ body }) => body.event);
const fullOptions = Object.fromEntries(Array.from({ length: 32 }, (_, index) => [`option-${index}`, true]));

describe('a task that starts with the option on', () => {
  it('delivers the subscription exactly once and keeps secrets out of the option', async () => {
    const options = JSON.stringify(await kit.host.newTaskOptions());
    expect(options).toContain('bot.example/hook');
    expect(options).not.toMatch(/private|secret-token/);
    await kit.host.seedRun({ options: { webhooks: true } });
    await kit.idle();
    expect(events()).toEqual(['task.subscribed']);
  });

  it('is refused with a hint on a project without a task webhook', async () => {
    expect(await kit.host.checkNewTaskOptions({ webhooks: true })).toBeUndefined();
    await kit.host.setProjectKeys({ webhook: undefined, webhooks: [{ id: 'a', name: 'Reports', url: 'https://a.example', tasks: false, agent: true }] });
    expect(await kit.host.checkNewTaskOptions({ webhooks: true })).toBe(NO_WEBHOOK_ERROR);
    expect(await kit.host.checkNewTaskOptions({ webhooks: false })).toBeUndefined();
  });
});

describe('POST /runs/:id/notify', () => {
  it('turns deliveries on, records the hand-off and sends it with the Bearer token', async () => {
    const { id } = await kit.host.seedRun();
    expect(await notify(id, { notify: true, message: 'take over from here' })).toMatchObject({ status: 200, body: { id, pluginOptions: { webhooks: true } } });
    await kit.idle();
    expect(evidence(kit.host.runEvents(id), 'handoff')).toEqual([{ type: 'handoff', notify: true, message: 'take over from here' }]);
    expect(deliveries.posts).toHaveLength(1);
    expect(deliveries.posts[0]!.init.headers).toMatchObject({ authorization: 'Bearer secret-token' });
    expect(deliveries.posts[0]!.body).toMatchObject({ event: 'task.subscribed', message: 'take over from here', runId: id });
  });

  it('under dry run logs the delivery and sends nothing', async () => {
    vi.stubEnv('HSQ_DRY_RUN', '1');
    const { id } = await kit.host.seedRun();
    await notify(id, { notify: true, message: 'note' });
    await kit.idle();
    expect(evidence(kit.host.runEvents(id), 'webhook.dry-run')).toEqual([
      expect.objectContaining({ event: 'task.subscribed', payload: expect.objectContaining({ message: 'note' }) }),
    ]);
    expect(deliveries.posts).toEqual([]);
  });

  it('publishes only notes and delivers once per fresh hand-off, never on stop or repeated reads', async () => {
    const { id } = await kit.host.seedRun();
    for (const on of [true, true, false, true]) {
      expect((await notify(id, { notify: on })).status).toBe(200);
      await kit.idle();
    }
    const display = { type: 'cockpit.note', tone: 'dim', text: 'Public', evidence: { payload: 'PRIVATE' } };
    kit.host.appendRunEvent(id, display);
    kit.host.appendRunEvent(id, { ...display, evidence: { type: 'handoff', notify: true } }, { synthetic: true });
    for (let read = 0; read < 2; read++) {
      const { status, body } = await kit.send(kit.scoped(`/runs/${id}/history`));
      expect(status).toBe(200);
      expect(JSON.stringify(body)).not.toMatch(/PRIVATE|evidence/);
      expect((body.events as Array<{ text: string }>).map(({ text }) => text)).toEqual([
        'Handed off to webhook', 'Note sent to webhook', 'Stopped notifying the webhook', 'Handed off to webhook', 'Public', 'Public',
      ]);
    }
    await kit.idle();
    expect(events()).toEqual(['task.subscribed', 'task.subscribed', 'task.subscribed']);
  });

  it.each([false, true])('shares one read of the history between hand-offs and honors a concurrent stop (%s)', async stop => {
    const { id } = await kit.host.seedRun();
    const prior = kit.host.appendRunEvent(id, { type: 'handoff', notify: true });
    let release!: () => void;
    const barrier = new Promise<void>(resolve => { release = resolve; });
    const history = vi.spyOn(kit.store.eventLog.transcript, 'history').mockImplementation(async function* () {
      await barrier;
      yield prior;
    });
    const writes = [appendHandoff(kit.store, id, true, 'one'), appendHandoff(kit.store, id, true, 'two')];
    expect(history).toHaveBeenCalledTimes(1);
    if (stop) await appendHandoff(kit.store, id, false);
    writes.push(appendHandoff(kit.store, id, true, 'three'));
    // More tasks than the writer remembers.
    for (let index = 0; index < 128; index++) {
      const other = kit.store.createRun({ title: 'Other', task: 'Other', workflow: 'quick-task', steps: [] });
      kit.store.eventLog.appendEvent(other.id, { type: 'handoff', notify: true });
    }
    release();
    expect(await Promise.all(writes)).toEqual(Array(3).fill(expect.objectContaining({ ok: true })));
    await kit.idle();
    expect(kit.host.runEvents(id).filter(({ type }) => type === 'cockpit.note').slice(-3).map(({ text }) => text))
      .toEqual([stop ? 'Handed off to webhook' : 'Note sent to webhook', 'Note sent to webhook', 'Note sent to webhook']);
    expect(deliveries.posts.map(({ body }) => body.message)).toEqual(['one', 'two', 'three']);
  });

  it('turns deliveries off and on for a finished task, and sends nothing after the stop', async () => {
    const { id } = await kit.host.seedRun({ options: { webhooks: true }, status: RUN_STATUS.done });
    await kit.idle();
    const before = deliveries.posts.length;
    expect((await notify(id, { notify: false })).status).toBe(200);
    expect(kit.host.taskOptions(id)).toEqual({ webhooks: false });
    expect(evidence(kit.host.runEvents(id), 'handoff')).toEqual([{ type: 'handoff', notify: false }]);
    await kit.host.setRunStatus(id, RUN_STATUS.failed);
    await kit.idle();
    expect(deliveries.posts).toHaveLength(before);
    expect((await notify(id, { notify: true })).status).toBe(200);
    expect(kit.host.taskOptions(id)).toEqual({ webhooks: true });
  });

  it('changes the option of a task that holds 32 with it, and refuses one more on a task that holds 32 without it', async () => {
    const [has, without] = [await kit.host.seedRun(), await kit.host.seedRun()];
    const { 'option-31': _last, ...others } = fullOptions;
    kit.write(has.id, { pluginOptions: { ...others, webhooks: false } });
    kit.write(without.id, { pluginOptions: fullOptions });
    for (const on of [true, false]) {
      expect((await notify(has.id, { notify: on })).status).toBe(200);
      expect(kit.host.taskOptions(has.id)).toEqual({ ...others, webhooks: on });
    }
    const refused = await notify(without.id, { notify: true });
    expect(refused).toMatchObject({ status: 400, body: { error: expect.stringContaining('32 options') } });
    expect(kit.host.runEvents(without.id)).toEqual([]);
    expect((await notify(without.id, { notify: false })).status).toBe(200);
    expect(kit.host.taskOptions(without.id)).toEqual(fullOptions);
  });

  it('answers 400 without a webhook, 404 for an unknown task, 400 for a bad body, and changes nothing', async () => {
    const { id } = await kit.host.seedRun();
    expect((await notify('nope', { notify: false })).status).toBe(404);
    expect((await notify(id, { notify: 'yes' })).status).toBe(400);
    expect((await notify(id, { notify: false, message: 'x'.repeat(100_001) })).status).toBe(400);
    await kit.host.setProjectKeys({ webhook: undefined });
    expect(await notify(id, { notify: true })).toEqual({ status: 400, body: { error: NO_WEBHOOK_ERROR } });
    expect(kit.host.taskOptions(id)).toEqual({});
    expect(kit.host.runEvents(id)).toEqual([]);
  });
});
