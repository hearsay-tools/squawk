import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { recordPosts } from './deliveries.testkit.ts';
import { evidence, openWebhookHost, type WebhookHost } from './host.testkit.ts';

/** The settings routes, the change from the single saved key, and the agent interface that lists
 *  and sends to only the webhooks the owner exposed. */
let kit: WebhookHost;
let deliveries: ReturnType<typeof recordPosts>;

beforeEach(async () => {
  vi.stubEnv('HSQ_DRY_RUN', '0');
  kit = await openWebhookHost();
  deliveries = recordPosts(({ url }) => new Response(null, { status: url.includes('refusing') ? 410 : 204 }));
});
afterEach(async () => {
  deliveries.restore();
  await kit.close();
  vi.unstubAllEnvs();
});

type Answer = Awaited<ReturnType<WebhookHost['send']>>;
type Listed = Record<string, unknown> & { id: string };

const create = (body: Record<string, unknown>) => kit.send(kit.settings('/webhooks'), 'POST', body);
const edit = (id: string, body: Record<string, unknown>) => kit.send(kit.settings(`/webhooks/${id}`), 'PATCH', body);
const remove = (id: string) => kit.send(kit.settings(`/webhooks/${id}`), 'DELETE');
const webhookOf = ({ body }: Answer) => body.webhook as Listed;
const savedList = async () => (await kit.host.projectKeys()).webhooks as Array<Record<string, unknown>>;
async function listed() {
  const answer = await kit.send(kit.settings('/webhooks'));
  expect(answer.status).toBe(200);
  expect(JSON.stringify(answer.body)).not.toMatch(/-token/);
  return answer.body.webhooks as Listed[];
}

const friction = {
  name: 'Friction reports',
  description: 'Send friction you hit with tools here instead of filing a GitHub issue.',
  url: 'https://grok.example/friction',
  token: 'friction-token',
  agent: true,
};

describe('settings', () => {
  it('creates independent webhooks, each with its own name, selection and switches, and never answers a token', async () => {
    const first = await create({ name: 'Task bot', url: 'https://bot.example/hook', token: 'secret-token', tasks: true, triggers: ['done'] });
    expect(first).toEqual({ status: 201, body: { webhook: {
      id: expect.any(String), name: 'Task bot', url: 'https://bot.example/hook', tokenSet: true, tasks: true, triggers: ['done'], agent: false,
    } } });
    const second = await create(friction);
    expect(second.status).toBe(201);
    expect(await listed()).toEqual([webhookOf(first), webhookOf(second)]);
    expect(webhookOf(second)).toMatchObject({ tasks: false, agent: true });
    expect(webhookOf(second)).not.toHaveProperty('triggers');
    expect((await savedList()).map(({ token }) => token)).toEqual(['secret-token', 'friction-token']);
  });

  it('shows no webhook on the project list, and no token on any answer of core', async () => {
    await create({ ...friction, tasks: true });
    expect(JSON.stringify((await kit.send('/api/v1/projects')).body)).not.toMatch(/webhook|grok\.example|friction-token/);
    for (const path of ['/api/v1/health', kit.scoped('/cockpit/new-task-options')]) {
      expect(JSON.stringify((await kit.send(path)).body), path).not.toContain('friction-token');
    }
    // Core refuses the old write of the single key.
    expect((await kit.send(kit.settings(''), 'PATCH', { webhook: { url: 'https://bot.example/moved' } })).status).toBe(400);
  });

  it('edits one webhook without changing another, keeping the token unless named', async () => {
    const a = webhookOf(await create({ name: 'A', url: 'https://a.example/hook', token: 'a-token', tasks: true }));
    await create({ name: 'B', url: 'https://b.example/hook', triggers: ['failed'] });
    const [, before] = await savedList();
    const edited = await edit(a.id, { url: 'https://a.example/other', description: 'About A', triggers: ['running'], agent: true });
    expect(edited.status).toBe(200);
    expect(webhookOf(edited)).toEqual({ id: a.id, name: 'A', description: 'About A', url: 'https://a.example/other', tokenSet: true, tasks: true, triggers: ['running'], agent: true });
    expect(await savedList()).toEqual([expect.objectContaining({ token: 'a-token', url: 'https://a.example/other' }), before]);

    const cleared = webhookOf(await edit(a.id, { token: '', description: '', triggers: [] }));
    expect(cleared).toMatchObject({ tokenSet: false, triggers: [] });
    expect(cleared).not.toHaveProperty('description');
    expect((await savedList())[0]).not.toHaveProperty('token');
  });

  it('refuses a duplicate name, ignoring case, and an unknown webhook or project', async () => {
    await create({ name: 'Task bot', url: 'https://bot.example/hook' });
    const before = await savedList();
    const duplicate = await create({ name: 'task BOT', url: 'https://other.example/hook' });
    expect(duplicate).toMatchObject({ status: 409, body: { error: expect.stringContaining('already has a webhook named') } });
    expect((await edit('nope', { name: 'x' })).status).toBe(404);
    expect((await remove('nope')).status).toBe(404);
    expect((await kit.send('/api/v1/projects/unknown-project/webhooks', 'POST', { name: 'x', url: 'https://x.example' })).status).toBe(404);
    expect(await savedList()).toEqual(before);
  });

  it.each([
    ['a missing name', { name: '  ', url: 'https://a.example/hook' }],
    ['a file address', { name: 'A', url: 'file:///etc/passwd' }],
    ['an address with a user and password', { name: 'A', url: 'https://user:secret@bot.example/hook' }],
    ['an address with a user', { name: 'A', url: 'https://user@bot.example/hook' }],
    ['an unknown state', { name: 'A', url: 'https://a.example/hook', triggers: ['monitoring'] }],
    ['a repeated state', { name: 'A', url: 'https://a.example/hook', triggers: ['done', 'done'] }],
  ])('refuses %s', async (_name, body) => {
    expect((await create(body)).status).toBe(400);
    expect(await savedList()).toBeUndefined();
  });

  it('refuses an edit that names no field', async () => {
    const { id } = webhookOf(await create({ name: 'A', url: 'https://a.example/hook' }));
    expect((await edit(id, {})).status).toBe(400);
  });

  it('removes one webhook and leaves the rest; removing the last removes the key', async () => {
    const a = webhookOf(await create({ name: 'A', url: 'https://a.example/hook' }));
    const b = webhookOf(await create({ name: 'B', url: 'https://b.example/hook' }));
    expect((await remove(a.id)).status).toBe(200);
    expect((await listed()).map(({ name }) => name)).toEqual(['B']);
    expect((await remove(b.id)).status).toBe(200);
    expect(await kit.host.projectKeys()).not.toHaveProperty('webhooks');
  });

  it('sends a test delivery to the webhook it names', async () => {
    await create({ name: 'A', url: 'https://a.example/hook' });
    const b = webhookOf(await create({ name: 'B', url: 'https://b.example/hook', token: 'b-token' }));
    expect((await kit.send(kit.settings(`/webhooks/${b.id}/test`), 'POST')).body).toEqual({ ok: true, status: 204 });
    expect(deliveries.posts).toEqual([expect.objectContaining({ url: 'https://b.example/hook', body: expect.objectContaining({ event: 'task.test', webhook: { id: b.id, name: 'B' } }) })]);
    expect(deliveries.posts[0]!.init.headers).toMatchObject({ authorization: 'Bearer b-token' });
  });

  it('sends the short test to the first task webhook, nothing under dry run, and refuses without one', async () => {
    const path = kit.settings('/webhook/test');
    await create({ name: 'Reports', url: 'https://reports.example/hook', agent: true });
    expect((await kit.send(path, 'POST')).status).toBe(400);
    await create({ name: 'Tasks', url: 'https://tasks.example/hook', tasks: true });
    expect((await kit.send(path, 'POST')).body).toEqual({ ok: true, status: 204 });
    expect(deliveries.posts).toEqual([expect.objectContaining({ url: 'https://tasks.example/hook', body: expect.objectContaining({ event: 'task.test', projectId: kit.project.id }) })]);
    vi.stubEnv('HSQ_DRY_RUN', '1');
    expect((await kit.send(path, 'POST')).body).toEqual({ ok: true, dryRun: true });
    expect(deliveries.posts).toHaveLength(1);
  });
});

describe('the single saved key', () => {
  beforeEach(() => kit.host.setProjectKeys({ webhook: { url: 'https://bot.example/hook', token: 'legacy-token', triggers: ['done', 'failed'] } }));
  const task = { id: 'task-webhook', name: 'Task webhook', url: 'https://bot.example/hook', tokenSet: true, tasks: true, triggers: ['done', 'failed'], agent: false };

  it('shows one task webhook that is closed to agents, and a read changes nothing', async () => {
    const before = await kit.host.projectKeys();
    expect(await listed()).toEqual([task]);
    expect((await kit.send(kit.scoped('/agent-webhooks'))).body).toEqual({ webhooks: [] });
    expect(await kit.host.projectKeys()).toEqual(before);
  });

  it('keeps it, token included, when the first write adds a second webhook, and removes the old key', async () => {
    await create(friction);
    const keys = await kit.host.projectKeys();
    expect(keys).not.toHaveProperty('webhook');
    expect(keys.webhooks).toEqual([
      { id: 'task-webhook', name: 'Task webhook', url: 'https://bot.example/hook', token: 'legacy-token', tasks: true, triggers: ['done', 'failed'], agent: false },
      expect.objectContaining({ name: 'Friction reports', token: 'friction-token', tasks: false }),
    ]);
  });

  it('takes an edit and a delete by its name in the list', async () => {
    expect(webhookOf(await edit('task-webhook', { url: 'https://bot.example/moved' }))).toEqual({ ...task, url: 'https://bot.example/moved' });
    expect((await savedList())[0]).toMatchObject({ token: 'legacy-token' });
    await remove('task-webhook');
    expect(await listed()).toEqual([]);
    expect(await kit.host.projectKeys()).not.toHaveProperty('webhook');
  });
});

describe('agent interface', () => {
  const report = (ref: string, body: Record<string, unknown>) => kit.send(kit.scoped(`/agent-webhooks/${encodeURIComponent(ref)}`), 'POST', body);

  it('lists only exposed webhooks, by name and description, never the address', async () => {
    await create({ name: 'Task bot', url: 'https://bot.example/hook', tasks: true });
    await create(friction);
    expect((await kit.send(kit.scoped('/agent-webhooks'))).body).toEqual({ webhooks: [{ id: expect.any(String), name: 'Friction reports', description: friction.description }] });
  });

  it('sends a report through an exposed webhook, by name, and records it on the task', async () => {
    await create(friction);
    const run = await kit.host.seedRun({ title: 'Report it' });
    const answer = await report('friction REPORTS', { runId: run.id, title: 'One edit was denied', message: 'The second edit was skipped.' });
    expect(answer).toMatchObject({ status: 200, body: { ok: true, status: 204, attempts: 1, webhook: { name: 'Friction reports' } } });
    expect(deliveries.posts).toEqual([expect.objectContaining({
      url: 'https://grok.example/friction', body: expect.objectContaining({ event: 'agent.report', runId: run.id, title: 'One edit was denied' }),
    })]);
    expect(deliveries.posts[0]!.init.headers).toMatchObject({ authorization: 'Bearer friction-token' });
    expect(evidence(kit.host.runEvents(run.id), 'webhook.report')).toHaveLength(1);
  });

  it('answers a webhook without agent access exactly like an unknown one, and sends nothing', async () => {
    const hidden = webhookOf(await create({ name: 'Task bot', url: 'https://bot.example/hook', tasks: true }));
    const [byName, byId, unknown] = [await report('Task bot', { message: 'hi' }), await report(hidden.id, { message: 'hi' }), await report('Nobody', { message: 'hi' })];
    expect([byName.status, byId.status, unknown.status]).toEqual([404, 404, 404]);
    expect(byName.body.error).toBe(String(unknown.body.error).replace('Nobody', 'Task bot'));
    expect(deliveries.posts).toEqual([]);
  });

  it('answers a delivery failure with the webhook named and the error, and refuses an empty message', async () => {
    await create({ ...friction, url: 'https://refusing.example/hook' });
    expect(await report('Friction reports', { message: 'm' })).toMatchObject({
      status: 200, body: { ok: false, status: 410, attempts: 1, error: 'HTTP 410', webhook: { name: 'Friction reports' } },
    });
    expect((await report('Friction reports', { message: '  ' })).status).toBe(400);
  });
});

it('keeps a project key that no feature knows, and never sends it', async () => {
  await kit.host.setProjectKeys({ pluginHooks: [{ token: 'unknown-key-token' }] });
  const created = await create({ name: 'Task bot', url: 'https://bot.example/hook' });
  const { id } = webhookOf(created);
  for (const answer of [created, await edit(id, { name: 'Renamed' }), await remove(id)]) {
    expect(JSON.stringify(answer.body)).not.toMatch(/pluginHooks|unknown-key-token/);
  }
  expect(await kit.host.projectKeys()).toHaveProperty('pluginHooks');
});
