import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { EXIT, type Cockpit, type HttpResult } from '@hearsay-tools/squawk/plugin/cli';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runWebhookCommand, type WebhookIo } from './cli.ts';
import { recordPosts, RUN_STATUS } from './deliveries.testkit.ts';
import { evidence, openWebhookHost, type WebhookHost } from './host.testkit.ts';
import { NO_WEBHOOK_ERROR } from './saved.ts';

/** `hsq webhook`: what each invocation asks the cockpit, and what it prints and exits with. */

const ENV = { HSQ_COCKPIT_URL: 'http://127.0.0.1:4321', HSQ_PROJECT_ID: 'proj', HSQ_TASK_ID: 'run-1' };
const NOTE = '# Friction\nThe queue skipped an edit.';

function harness(answer: (path: string, init?: { method?: string; body?: unknown }) => HttpResult) {
  const lines: string[] = [];
  const requests: Array<{ cockpit: Cockpit; path: string; init?: { method?: string; body?: unknown } | undefined }> = [];
  const discoveries: unknown[] = [];
  const io: WebhookIo = {
    stdout: (line) => lines.push(line),
    readFile: async (path) => (path === 'report.md' ? NOTE : Promise.reject(new Error('ENOENT'))),
    discover: async (options) => {
      discoveries.push(options);
      return { origin: 'http://127.0.0.1:9', projectId: 'found', api: 'http://127.0.0.1:9/api/v1/p/found' };
    },
    http: async (cockpit, path, init) => {
      requests.push({ cockpit, path, init });
      return answer(path, init);
    },
  };
  return { io, lines, requests, discoveries, json: () => JSON.parse(lines.at(-1)!) as Record<string, unknown> };
}

const sent = (ok: boolean) => ({
  status: 200,
  data: { ok, webhook: { id: 'friction', name: 'Friction reports' }, deliveryId: 'd-1', attempts: ok ? 1 : 3, ...(ok ? { status: 204 } : { status: 500, error: 'HTTP 500' }) },
});

describe('hsq webhook', () => {
  it('lists the exposed webhooks through the project-scoped route', async () => {
    const h = harness(() => ({ status: 200, data: { webhooks: [{ id: 'friction', name: 'Friction reports', description: 'Tool friction' }] } }));
    expect(await runWebhookCommand(['list'], ENV, h.io)).toBe(0);
    expect(h.requests[0]!.cockpit.api).toBe('http://127.0.0.1:4321/api/v1/p/proj');
    expect(h.requests[0]!.path).toBe('/agent-webhooks');
    expect(h.json()).toEqual({ webhooks: [{ id: 'friction', name: 'Friction reports', description: 'Tool friction' }] });
  });

  it('sends a report from a file, naming this task, and exits 0 when delivered', async () => {
    const h = harness(() => sent(true));
    const code = await runWebhookCommand(['send', 'Friction reports', '--message-file', 'report.md', '--title', ' Queue ', '--data', '{"severity":"low"}'], ENV, h.io);
    expect(code).toBe(0);
    expect(h.requests[0]!.path).toBe('/agent-webhooks/Friction%20reports');
    expect(h.requests[0]!.init).toEqual({ method: 'POST', body: { message: NOTE, title: 'Queue', data: { severity: 'low' }, runId: 'run-1' } });
    expect(h.json()).toMatchObject({ ok: true, webhook: { name: 'Friction reports' } });
  });

  it('exits 1 when the webhook did not take the report', async () => {
    const h = harness(() => sent(false));
    expect(await runWebhookCommand(['send', 'friction', '--message', 'hi'], ENV, h.io)).toBe(1);
    expect(h.json()).toMatchObject({ ok: false, error: 'HTTP 500' });
  });

  it('passes a refusal through verbatim and exits 2', async () => {
    const h = harness(() => ({ status: 404, data: { error: 'no webhook named "Task bot" is open to agents in this project' } }));
    expect(await runWebhookCommand(['send', 'Task bot', '--message', 'hi'], ENV, h.io)).toBe(2);
    expect(h.json()).toMatchObject({ code: 'refused', status: 404, error: 'no webhook named "Task bot" is open to agents in this project' });
  });

  it.each([
    [['send', 'x'], 'give the report as --message OR --message-file'],
    [['send', 'x', '--message', 'a', '--message-file', 'report.md'], 'give the report as --message OR --message-file'],
    [['send', 'x', '--message', '   '], 'the message is empty'],
    [['send', 'x', '--message', 'a', '--data', '[1]'], '--data must be a JSON object'],
    [['send', 'x', '--message', 'a', '--data', 'nope'], '--data must be a JSON object'],
    [['send', '--message', 'a'], 'send takes one webhook name or id'],
    [['list', 'extra'], 'list takes no positional arguments'],
    [['on'], 'on takes one task id'],
    [['on', 'a', 'b'], 'on takes one task id'],
    [['off'], 'off takes one task id'],
    [['on', 'a', '--message', 'x', '--message-file', 'report.md'], 'give the note as --message OR --message-file'],
    [['on', 'a', '--message', ' \n'], 'the message is empty'],
    [['on', 'a', '--message', 'x'.repeat(100_001)], 'the message is longer than 100000 characters'],
    [['on', 'a', '--message-file', 'missing.md'], 'cannot read missing.md: ENOENT'],
    [['off', 'a', '--message', 'x'], expect.stringContaining('--message')],
    [['fire'], 'unknown command "fire"'],
  ])('refuses case %# with exit 64 before it looks for a cockpit', async (argv, error) => {
    for (const env of [ENV, {}]) {
      const h = harness(() => sent(true));
      expect(await runWebhookCommand(argv, env, h.io)).toBe(64);
      expect(h.json()).toMatchObject({ code: 'invalid_input', error });
      expect([h.requests, h.discoveries]).toEqual([[], []]);
    }
  });

  it('refuses list with exit 2 outside a task when no cockpit is named', async () => {
    const h = harness(() => sent(true));
    expect(await runWebhookCommand(['list'], {}, h.io)).toBe(2);
    expect(h.json()).toMatchObject({ code: 'no-cockpit' });
  });

  it.each([
    [[], process.cwd()],
    [['--repo', '/srv/other'], '/srv/other'],
  ])('on looks for the cockpit of the current folder, or of --repo (%j)', async (flags, repoDir) => {
    const id = '2b7e1c9a-5d4f-4a3b-8c2d-1e0f9a8b7c6d';
    const h = harness(path => ({ status: 200, data: { id, ...(path.endsWith('/notify') ? { pluginOptions: { webhooks: true } } : {}) } }));
    expect(await runWebhookCommand(['on', id, ...flags], {}, h.io)).toBe(0);
    expect(h.discoveries).toMatchObject([{ repoDir }]);
    expect(h.requests.map(({ cockpit, path, init }) => [cockpit.projectId, path, init?.body])).toEqual([
      ['found', `/runs/${id}`, undefined], ['found', `/runs/${id}/notify`, { notify: true, message: undefined }],
    ]);
  });

  it('prints usage for --help', async () => {
    const h = harness(() => sent(true));
    expect(await runWebhookCommand(['--help'], ENV, h.io)).toBe(0);
    for (const line of ['hsq webhook', 'list ', 'send <name|id>', 'on <task>', 'off <task>']) expect(h.lines[0]).toContain(line);
  });
});

describe('hsq webhook on and off, against a cockpit', () => {
  let kit: WebhookHost;
  let deliveries: ReturnType<typeof recordPosts>;

  beforeEach(async () => {
    vi.stubEnv('HSQ_DRY_RUN', '0');
    kit = await openWebhookHost({ webhook: { url: 'https://bot.example/hook', token: 'secret-token' } });
    deliveries = recordPosts();
  });
  afterEach(async () => {
    deliveries.restore();
    await kit.close();
    vi.unstubAllEnvs();
  });

  /** What a refused call must not change. */
  const state = (...ids: string[]) => ids.map(id => ({ run: kit.store.getRun(id), events: kit.host.runEvents(id), options: kit.host.taskOptions(id) }));

  async function command(argv: string[], options?: Parameters<typeof kit.host.runCommand>[1]) {
    const result = await kit.host.runCommand(['webhook', ...argv], options);
    expect(result.stderr).toBe('');
    return { exitCode: result.exitCode, answer: JSON.parse(result.stdout) as Record<string, unknown> };
  }

  it.each([RUN_STATUS.running, RUN_STATUS.done])('turns deliveries on with a note and off again, for a task that is %s', async status => {
    const { id } = await kit.host.seedRun({ status });
    const { squawkCode } = (await kit.send(kit.scoped(`/runs/${id}`))).body;
    expect(await command(['on', String(squawkCode), '--message', 'take over'])).toEqual({ exitCode: EXIT.ok, answer: { id, notify: true, message: true } });
    await kit.idle();
    expect(kit.host.taskOptions(id)).toEqual({ webhooks: true });
    expect(deliveries.posts.map(({ body }) => [body.event, body.message])).toEqual([['task.subscribed', 'take over']]);
    expect(await command(['off', id])).toEqual({ exitCode: EXIT.ok, answer: { id, notify: false } });
    await kit.idle();
    expect(kit.host.taskOptions(id)).toEqual({ webhooks: false });
    expect(evidence(kit.host.runEvents(id), 'handoff')).toEqual([
      { type: 'handoff', notify: true, message: 'take over' }, { type: 'handoff', notify: false },
    ]);
    expect(deliveries.posts).toHaveLength(1);
  });

  it('turns deliveries on without a note', async () => {
    const { id } = await kit.host.seedRun();
    expect(await command(['on', id])).toEqual({ exitCode: EXIT.ok, answer: { id, notify: true } });
    expect(evidence(kit.host.runEvents(id), 'handoff')).toEqual([{ type: 'handoff', notify: true }]);
  });

  it('refuses a worker task, names the parent and changes nothing; off still ends its deliveries', async () => {
    const parent = await kit.host.seedRun();
    const worker = await kit.host.seedRun({ workerOf: parent.id });
    const before = state(parent.id, worker.id);
    expect(await command(['on', worker.id, '--message', 'note'])).toEqual({
      exitCode: EXIT.usage,
      answer: {
        code: 'invalid_input', parentId: parent.id,
        error: `task ${worker.id} is a worker of task ${parent.id}; use the parent instead: hsq webhook on ${parent.id}`,
      },
    });
    await kit.idle();
    expect(state(parent.id, worker.id)).toEqual(before);
    expect(deliveries.posts).toEqual([]);
    kit.write(worker.id, { pluginOptions: { webhooks: true } });
    expect(await command(['off', worker.id])).toEqual({ exitCode: EXIT.ok, answer: { id: worker.id, notify: false } });
  });

  it.each(['on', 'off'])('refuses %s when only the task id of a session is set, and changes nothing', async verb => {
    const { id } = await kit.host.seedRun({ options: { webhooks: verb === 'off' } });
    await kit.idle();
    const [before, posted] = [state(id), deliveries.posts.length];
    expect(await command([verb, id], { runId: id })).toEqual({ exitCode: EXIT.refused, answer: { code: 'unauthenticated', error: expect.any(String) } });
    await kit.idle();
    expect(state(id)).toEqual(before);
    expect(deliveries.posts).toHaveLength(posted);
  });

  it.each(['on', 'off'])('asks the session address for %s with a session credential, and reports its refusal', async verb => {
    const seen: Array<string | undefined> = [];
    const session = createServer((request, response) => {
      seen.push(request.headers.authorization);
      response.writeHead(403, { 'content-type': 'application/json' }).end(JSON.stringify({ code: 'denied_scope', error: 'Task actors cannot do this' }));
    });
    await new Promise<void>(resolve => { session.listen(0, '127.0.0.1', resolve); });
    try {
      const { id } = await kit.host.seedRun({ options: { webhooks: verb === 'off' } });
      await kit.idle();
      const [before, token] = [state(id), 'k'.repeat(43)];
      const env = { HSQ_DELEGATION_URL: `http://127.0.0.1:${(session.address() as AddressInfo).port}/api/v1/delegation`, HSQ_DELEGATION_TOKEN: token };
      expect(await command([verb, id], { env })).toEqual({ exitCode: EXIT.refused, answer: { code: 'denied_scope', status: 403, error: 'Task actors cannot do this' } });
      expect(seen).toEqual([`Bearer ${token}`]);
      expect(state(id)).toEqual(before);
    } finally {
      await new Promise(resolve => { session.close(resolve); });
    }
  });

  it('refuses on without a webhook, on a full set of options and for an unknown task, and changes nothing', async () => {
    const { id } = await kit.host.seedRun();
    kit.write(id, { pluginOptions: Object.fromEntries(Array.from({ length: 32 }, (_, index) => [`option-${index}`, true])) });
    const before = state(id);
    expect(await command(['on', id])).toMatchObject({ exitCode: EXIT.refused, answer: { status: 400, error: expect.stringContaining('32 options') } });
    await kit.host.setProjectKeys({ webhook: undefined });
    expect(await command(['on', id])).toMatchObject({ exitCode: EXIT.refused, answer: { status: 400, error: NO_WEBHOOK_ERROR } });
    expect(await command(['on', '2b7e1c9a-5d4f-4a3b-8c2d-1e0f9a8b7c6d'])).toMatchObject({ exitCode: EXIT.refused, answer: { status: 404 } });
    expect(state(id)).toEqual(before);
    expect(deliveries.posts).toEqual([]);
  });

  it('sends a report of the task that runs it', async () => {
    await kit.host.setProjectKeys({ webhook: undefined, webhooks: [{ id: 'reports', name: 'Reports', url: 'https://reports.example/hook', tasks: false, agent: true }] });
    const { id } = await kit.host.seedRun({ title: 'Audit' });
    expect(await command(['list'], { runId: id })).toEqual({ exitCode: EXIT.ok, answer: { webhooks: [{ id: 'reports', name: 'Reports' }] } });
    expect(await command(['send', 'reports', '--message', 'Done'], { runId: id })).toMatchObject({ exitCode: EXIT.ok, answer: { ok: true, status: 204, webhook: { id: 'reports', name: 'Reports' } } });
    expect(deliveries.posts.map(({ body }) => [body.event, body.runId, body.message])).toEqual([['agent.report', id, 'Done']]);
  });
});
