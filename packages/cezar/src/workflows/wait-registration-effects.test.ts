import '../features/pull-requests/boot.testkit.ts';
import '../ci-wait/tools.testkit.ts';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CiToolController } from '../ci-wait/controller.ts';
import { callSquawkWait } from '../ci-wait/client.ts';
import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi, onTestFinished } from 'vitest';
import { WAIT_KIND, WAIT_PHASE } from '@open-mercato/cezar-contract/wait-factories.testkit';
import { GENERATION, waitRegistryFixture } from './ci-wait-registration.testkit.ts';

// Registration receipts: the `squawk_wait` tool handler over `WaitRegistry` and the store's
// `waitRegistrations`, with the CI lookup and watch faked.
const pr = 'https://github.com/acme/repo/pull/12';

describe('wait registration effects', () => {
  it('refuses an unsupported custom kind over IPC without a receipt or automatic retry', async () => {
    const f = waitRegistryFixture();
    const controller = await CiToolController.start();
    onTestFinished(() => controller.close());
    const tools = f.tools();
    const register = vi.fn(tools.registerWait);
    const session = controller.provision({ ...tools, registerWait: register });
    const answer = await callSquawkWait({ kind: 'deploy', operation_id: randomUUID() }, session.env);
    expect(answer).toMatchObject({ ok: false, effect: 'refused', code: 'invalid_request' });
    expect(register).toHaveBeenCalledTimes(1);
    expect(f.store.getRun(f.run.id)?.waitRegistrations ?? []).toEqual([]);
    expect(f.store.getRun(f.run.id)?.waits ?? []).toEqual([]);
  });

  it('reports duplicate registration and refuses deadline changes without cancelling the original', async () => {
    const f = waitRegistryFixture(); const { store, run } = f;
    const tools = f.tools();
    const signal = new AbortController().signal;
    const request = { kind: WAIT_KIND.pr, pr, timeout_seconds: 30 };
    const first = await tools.registerWait(request, 'squawk_wait', signal);
    expect(first.answer).toMatchObject({ ok: true, effect: 'applied', deduplicated: false });
    const repeat = await tools.registerWait(request, 'squawk_wait', signal);
    expect(repeat.answer).toMatchObject({ ok: true, effect: 'unchanged', deduplicated: true, wait_id: first.answer.ok && first.answer.wait_id });
    const changed = await tools.registerWait({ ...request, timeout_seconds: 60 }, 'squawk_wait', signal);
    expect(changed.answer).toMatchObject({ ok: false, effect: 'refused', code: 'duplicate_deadline', retained_wait: { wait_id: first.answer.ok && first.answer.wait_id } });
    expect(store.getRun(run.id)?.waits?.filter(wait => wait.kind === WAIT_KIND.pr)).toMatchObject([{ id: first.answer.ok && first.answer.wait_id, phase: WAIT_PHASE.open }]);
  });

  it('recovers a durable registration when the socket closes after commit but before the answer', async () => {
    const f = waitRegistryFixture(); const { store, run } = f;
    const tools = f.tools();
    const directory = await mkdtemp(join(tmpdir(), 'cez-effect-'));
    const address = process.platform === 'win32' ? `\\\\.\\pipe\\cez-effect-${randomUUID()}` : join(directory, 'ipc');
    const ids: string[] = [];
    const server = createServer(async (request, response) => {
      const chunks = []; for await (const chunk of request) chunks.push(chunk);
      const args = JSON.parse(Buffer.concat(chunks).toString()); ids.push(args.operation_id);
      const result = await tools.registerWait(args, 'squawk_wait', new AbortController().signal);
      if (ids.length === 1) request.socket.destroy();
      else { response.setHeader('content-type', 'application/json'); response.end(JSON.stringify(result.answer)); }
    });
    onTestFinished(async () => { server.closeAllConnections(); await new Promise<void>(done => server.close(() => done())); await rm(directory, { recursive: true, force: true }); });
    await new Promise<void>(done => server.listen(address, done));
    const answer = await callSquawkWait({ kind: WAIT_KIND.pr, pr, timeout_seconds: 30 }, { CEZ_TOOL_SOCKET: address, CEZ_TOOL_TOKEN: 'test-only' });
    expect(answer).toMatchObject({ ok: true, effect: 'unchanged', replayed: true });
    expect(ids).toHaveLength(2); expect(ids[0]).toBe(ids[1]);
    expect(store.getRun(run.id)?.waitRegistrations).toHaveLength(1);
    expect(store.getRun(run.id)?.waits?.filter(wait => wait.kind === WAIT_KIND.pr)).toHaveLength(1);
  });

  it('commits one receipt for concurrent retries of the same operation', async () => {
    const f = waitRegistryFixture(); const { store, run } = f;
    const tools = f.tools();
    const request = { kind: WAIT_KIND.pr, pr, timeout_seconds: 30, operation_id: randomUUID() };
    const answers = await Promise.all([tools.registerWait(request, 'squawk_wait', new AbortController().signal),
      tools.registerWait(request, 'squawk_wait', new AbortController().signal)]);
    expect(answers.map(row => row.answer.effect)).toEqual(['applied', 'unchanged']);
    expect(answers.map(row => row.answer.ok && row.answer.wait_id)).toEqual([expect.any(String), answers[0]!.answer.ok && answers[0]!.answer.wait_id]);
    expect(store.getRun(run.id)?.waitRegistrations).toHaveLength(1);
    expect(store.getRun(run.id)?.waits?.filter(wait => wait.kind === WAIT_KIND.pr)).toHaveLength(1);
  });

  it('refuses a failed commit without persisting a receipt or wait', async () => {
    const f = waitRegistryFixture(); const { store, run } = f;
    const spy = vi.spyOn(store, 'commitWait').mockImplementation(() => { throw new Error('before commit'); });
    try {
      const result = await f.tools().registerWait(
        { kind: WAIT_KIND.pr, pr, timeout_seconds: 30 }, 'squawk_wait', new AbortController().signal);
      expect(result.answer).toMatchObject({ ok: false, effect: 'refused', code: 'persistence' });
      expect(store.getRun(run.id)?.waitRegistrations ?? []).toHaveLength(0);
      expect(store.getRun(run.id)?.waits?.filter(wait => wait.kind === WAIT_KIND.pr) ?? []).toHaveLength(0);
    } finally { spy.mockRestore(); }
  });

  it('returns the durable receipt when registration throws after its commit', async () => {
    const f = waitRegistryFixture(); const { store, run } = f;
    const commit = store.commitWait.bind(store);
    const spy = vi.spyOn(store, 'commitWait').mockImplementation((...args) => { commit(...args); throw new Error('after commit'); });
    try {
      const answer = await f.tools().registerWait(
        { kind: WAIT_KIND.pr, pr, timeout_seconds: 30 }, 'squawk_wait', new AbortController().signal);
      expect(answer.answer).toMatchObject({ ok: true, effect: 'applied' });
      expect(store.getRun(run.id)?.waitRegistrations).toHaveLength(1);
      expect(store.getRun(run.id)?.waits?.filter(wait => wait.kind === WAIT_KIND.pr)).toHaveLength(1);
    } finally { spy.mockRestore(); }
  });

  it('replays committed registration after cancellation and restart without a session or a new wait', async () => {
    const f = waitRegistryFixture(); const { run } = f;
    const request = { kind: WAIT_KIND.pr, pr, timeout_seconds: 30, operation_id: randomUUID() };
    const first = await f.registry.registerWait(run.id, request, 'squawk_wait', GENERATION);
    f.registry.cancelWait(run.id, first.id, GENERATION);
    // The store reopens from disk, and no session is active.
    f.restart();
    const replay = await f.tools(run.id, 'no-session').registerWait(request, 'squawk_wait', new AbortController().signal);
    expect(replay.answer).toMatchObject({ ok: true, effect: 'unchanged', replayed: true, wait_id: first.id, wait_phase: WAIT_PHASE.cancelled });
    expect(f.store.getRun(run.id)?.waits?.filter(wait => wait.kind === WAIT_KIND.pr && wait.phase === WAIT_PHASE.open) ?? []).toEqual([]);
    const changed = await f.tools(run.id, 'no-session').registerWait({ ...request, timeout_seconds: 60 }, 'squawk_wait', new AbortController().signal);
    expect(changed.answer).toMatchObject({ ok: false, effect: 'refused', code: 'operation_conflict' });
  });
});
