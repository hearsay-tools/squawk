import '../conversations/boot.testkit.ts';
import './boot.testkit.ts';
import { BUILT_IN_RUNNER_IDS } from '../../core/built-in-runner-ids.testkit.ts';
import { productIdentity } from '../../home/identity.ts';
import { setRunStatus } from '../../runs/run-store.testkit.ts';
import { requestOutcomeSchema } from '@open-mercato/cezar-contract/conversations';
import { SHARED_ATTACH_REFUSAL, SHARED_BASELINE_REFUSAL } from '@open-mercato/cezar-contract/delegation';
import { RUN_STATUS, STEP_KIND } from '@open-mercato/cezar-contract/test-factories.testkit';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { Writable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runWorkerCommand } from './cli.ts';
import { runMessageCommand } from '../conversations/cli.ts';
import '../../core/every-runner.testkit.ts';
import { fixture } from './service.testkit.ts';
import type { CoreSessionController, SessionRunManager } from '../../core/session-controller.ts';
import { projectPaths } from '../../project-paths.ts';
import { startTaskSessionController } from '../../server/task-session-client.testkit.ts';
import { testHome } from '../../home/test-home.testkit.ts';
import { workerCleanups } from '../../workspaces/task-cleanup.ts';
import { fixedSkillCatalog } from '../../core/runner-skill-fixture.testkit.ts';

// Every test spawns real worker worktrees through git. Alone at load 91 they take 0.25-1.2 s
// (the transport round trips, with `wait`'s ~1 s, are the slowest); the Node 24.15 floor shard
// runs them about 4x slower, where two of them passed 5 s (hearsay-tools/cezarion#974).
describe('bundled worker CLI', { timeout: 20_000 }, () => {
  let f: ReturnType<typeof fixture>, controller: CoreSessionController, url: string;
  let output: ReturnType<typeof vi.spyOn>, env: NodeJS.ProcessEnv;
  beforeEach(async () => {
    f = fixture(workerCleanups());
    controller = await startTaskSessionController({ cleanup: workerCleanups() });
    controller.attachProject({ home: testHome(), id: 'project', root: f.root, dataDir: projectPaths(f.root).write, store: f.store, manager: f.manager as unknown as SessionRunManager });
    url = controller.url!;
    const token = controller.credentials.issue('project', f.parent.id, randomUUID());
    env = { HSQ_DELEGATION_URL: url, HSQ_DELEGATION_TOKEN: token };
    output = vi.spyOn(console, 'log').mockImplementation(() => {});
  });
  afterEach(async () => { await controller?.close(); await f?.close(); vi.restoreAllMocks(); vi.unstubAllEnvs(); });
  const json = () => JSON.parse(String(output.mock.calls.at(-1)?.[0]));
  it('lists owned workers through the private transport and rejects extra arguments', async () => {
    expect(await runWorkerCommand(['list'], env)).toBe(0);
    expect(json()).toEqual({ workers: [] });
    expect(await runWorkerCommand(['list', 'extra'], env)).toBe(1);
    expect(json()).toMatchObject({ code: 'invalid_input' });
    expect(await runWorkerCommand(['list', '--help'], {})).toBe(0);
    expect(output.mock.calls.at(-1)?.[0]).toContain(("cez worker list").replace("cez", productIdentity().command));
  });
  it('lists owned workers from GET /runs?compact=1 even with 32 100k-char tasks', async () => {
    const first = await f.service.spawn(f.caller, { task: 'work 1', baseline: 'parent-head', requestId: randomUUID() });
    const bigTask = 'x'.repeat(100_000);
    const parent = f.store.getRun(f.parent.id)!;
    const receipts = parent.delegation?.role === 'root' ? [...parent.delegation.receipts] : [];
    for (let i = 0; i < 31; i++) {
      const w = f.store.createRun({ title: `w${i}`, task: bigTask, workflow: 'quick-task', steps: [] });
      setRunStatus(f.store, w.id, RUN_STATUS.done, { delegation: { role: 'worker', parentRunId: f.parent.id, permissions: [], workspace: { kind: 'shared', resourceId: randomUUID(), path: f.root, ownerRunId: w.id, hostRunId: f.parent.id, baselineSha: f.sha } } });
      receipts.push({ requestId: randomUUID(), requestHash: 'a'.repeat(64), workerId: w.id });
    }
    if (parent.delegation?.role === 'root') f.store.updateRun(f.parent.id, { delegation: { ...parent.delegation, receipts } });
    expect(await runWorkerCommand(['list'], env)).toBe(0);
    expect(json().workers).toHaveLength(32);
    expect(json().workers.some((w: { workerId: string }) => w.workerId === first.workerId)).toBe(true);
  });
  it('lists and addresses a spawned worker by its code without changing its UUID', async () => {
    expect(await runWorkerCommand(['spawn', '--baseline', 'parent-head', '--request-id', randomUUID(), 'work'], env)).toBe(0);
    const { workerId, squawkCode } = json();
    expect(squawkCode).toMatch(/^\d{4,}\.\d+$/);
    expect(await runWorkerCommand(['list'], env)).toBe(0);
    expect(json().workers).toEqual([expect.objectContaining({ workerId, squawkCode })]);
    expect(await runWorkerCommand(['inspect', `@${squawkCode}`], env)).toBe(0);
    expect(json()).toMatchObject({ workerId, squawkCode, id: workerId });
    const parent = f.store.getRun(f.parent.id)!;
    if (parent.delegation?.role !== 'root') throw new Error('Expected root');
    f.store.updateRun(parent.id, { delegation: { ...parent.delegation, permissions: ['steer'] } });
    expect(await runWorkerCommand(['inspect', squawkCode], env)).toBe(1);
    expect(json().code).toBe('denied_scope');
    expect(await runWorkerCommand(['steer', squawkCode, 'update'], env)).toBe(0);
    expect(json().workerId).toBe(workerId);
  });
  it('preserves JSON usage for no args', async () => {
    expect(await runWorkerCommand([], env)).toBe(1);
    const help = json();
    expect(help.code).toBe('invalid_input');
    expect(help.usage.operations).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: 'spawn', positionals: 1, required: ['--request-id'], optional: expect.arrayContaining(['--baseline', '--workspace']) }),
      expect.objectContaining({ name: 'inspect', positionals: 1 }),
      expect.objectContaining({ name: 'collect', positionals: 1 }),
      expect.objectContaining({ name: 'wait' }),
      expect.objectContaining({ name: 'destroy', positionals: 1 }),
    ]));

  });
  it.each(['-h', '--help'])('prints human family help for %s without a delegation session', async (flag) => {
    expect(await runWorkerCommand([flag], {})).toBe(0);
    const help = String(output.mock.calls.at(-1)?.[0]);
    expect(help).toContain('Usage:');
    expect(help).toContain(`${productIdentity().command} worker`);
    expect(help).toContain('spawn');
    expect(help).toContain('collect');
    expect(help).toContain('--baseline');
    expect(help).toContain('--request-id');
    expect(help).toContain('--attach');
    expect(help).not.toContain('invalid_input');
  });
  it.each(['spawn', 'inspect', 'steer', 'stop', 'destroy', 'diff', 'collect', 'summary', 'wait',
    'cancel-wait', 'resume'])(
    'prints human %s help before validating required arguments or accessing transport', async (operation) => {
      for (const flag of ['-h', '--help']) {
        expect(await runWorkerCommand([operation, flag], {})).toBe(0);
        const help = String(output.mock.calls.at(-1)?.[0]);
        expect(help).toContain(`${productIdentity().command} worker ${operation}`);
        expect(help).toContain('Usage:');
        expect(help).not.toContain('invalid_input');
      }
    },
  );
  it('documents required spawn flags and both wait forms', async () => {
    await runWorkerCommand(['spawn', '--help'], {});
    const spawnHelp = String(output.mock.calls.at(-1)?.[0]);
    expect(spawnHelp).toContain('--baseline');
    expect(spawnHelp).toContain('--request-id');
    expect(spawnHelp).toContain('--context-file');
    expect(spawnHelp).toContain('--attach');
    await runWorkerCommand(['wait', '--help'], {});
    const waitHelp = String(output.mock.calls.at(-1)?.[0]);
    expect(waitHelp).toContain('<worker-id>');
    expect(waitHelp).toContain('--mode');
    expect(waitHelp).toContain('--timeout-seconds');
  });
  // hearsay-tools/squawk#4556: a parent that reads a cut summary learns how to read all of it.
  it('documents how to read a truncated collect summary in full, by line ranges', async () => {
    await runWorkerCommand(['collect', '--help'], {});
    const collectHelp = String(output.mock.calls.at(-1)?.[0]);
    expect(collectHelp).toMatch(/When summary\.truncated is true, summary\.fullCommand names worker summary/);
    await runWorkerCommand(['summary', '--help'], {});
    const summaryHelp = String(output.mock.calls.at(-1)?.[0]);
    expect(summaryHelp).toContain('--offset');
    expect(summaryHelp).toContain('--limit');
    expect(summaryHelp).toMatch(/nextOffset/);
  });
  it('reads a line range of a worker final message and refuses a zero offset', async () => {
    const { workerId } = await f.service.spawn(f.caller, { task: 'review', workspace: 'shared', requestId: randomUUID() });
    f.store.eventLog.appendEvent(workerId, { type: 'text', text: 'one\ntwo\nthree' });
    setRunStatus(f.store, workerId, RUN_STATUS.done);
    expect(await runWorkerCommand(['summary', workerId, '--offset', '2', '--limit', '1'], env)).toBe(0);
    expect(json()).toMatchObject({ workerId, totalLines: 3, offset: 2, lineCount: 1, text: 'two', nextOffset: 3 });
    expect(await runWorkerCommand(['summary', workerId, '--offset', '0'], env)).toBe(1);
    expect(json()).toEqual({ code: 'invalid_input', error: 'summary has invalid --offset' });
  });
  // hearsay-tools/cezarion#1235: the help a parent reads says waits coexist and how to stop one.
  it('documents that several waits coexist, that messages close none, and how cancel-wait stops one', async () => {
    await runWorkerCommand(['wait', '--help'], {});
    const waitHelp = String(output.mock.calls.at(-1)?.[0]);
    expect(waitHelp).toMatch(/several waits can be open at once/i);
    expect(waitHelp).toMatch(/messages wake you and close no wait/i);
    await runWorkerCommand(['cancel-wait', '--help'], {});
    const cancelHelp = String(output.mock.calls.at(-1)?.[0]);
    expect(cancelHelp).toMatch(/stops one wait/i);
    expect(cancelHelp).toMatch(/never cancels requests or workers/i);
  });
  it('prints one inbox snapshot before ACK and rejects positional IDs', async () => {
    const listeners = process.stdout.listenerCount('error');
    const id = randomUUID(), receiptId = randomUUID();
    const batch = { messages: [{ id, senderRunId: randomUUID(), recipientRunId: f.parent.id, kind: 'progress', text: 'Ready', createdAt: new Date().toISOString(), requestHash: 'a'.repeat(64), state: 'accepted' }], outcomes: [], receiptId, expiresAt: new Date(Date.now() + 120_000).toISOString() };
    const calls: string[] = [];
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
      const path = String(url).split('/').at(-1)!; calls.push(path);
      if (path === 'inbox') return new Response(JSON.stringify(batch));
      expect(JSON.parse(String(init?.body))).toEqual({ receiptId });
      return new Response(JSON.stringify({ receiptId, status: 'acknowledged' }));
    });
    const write = vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: string, callback?: (error?: Error | null) => void) => {
      calls.push(`stdout:${String(chunk).includes(id)}`); callback?.(); return true;
    }) as typeof process.stdout.write);
    expect(await runMessageCommand(['inbox'], env)).toBe(0);
    expect(calls).toEqual(['inbox', 'stdout:true', 'ack']);
    expect(process.stdout.listenerCount('error')).toBe(listeners);
    expect(await runMessageCommand(['inbox', f.parent.id], env)).toBe(1);
    expect(json().code).toBe('invalid_input');
    expect(fetchMock).toHaveBeenCalledTimes(2);
    write.mockRestore();
  });
  it('releases a receipt when stdout completion fails and never ACKs it', async () => {
    const stderr = vi.spyOn(console, 'error').mockImplementation(() => {});
    const receiptId = randomUUID(), paths: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async url => {
      const path = String(url).split('/').at(-1)!; paths.push(path);
      return new Response(JSON.stringify(path === 'inbox' ? { messages: [{ id: randomUUID(), senderRunId: randomUUID(), recipientRunId: f.parent.id, kind: 'progress', text: 'Ready', createdAt: new Date().toISOString(), requestHash: 'a'.repeat(64), state: 'accepted' }], outcomes: [], receiptId, expiresAt: new Date(Date.now() + 120_000).toISOString() } : { receiptId, status: 'released' }));
    });
    vi.spyOn(process.stdout, 'write').mockImplementation(((_chunk: string, callback?: (error?: Error | null) => void) => { callback?.(Error('pipe closed')); return false; }) as typeof process.stdout.write);
    expect(await runMessageCommand(['inbox'], env)).toBe(1);
    expect(paths).toEqual(['inbox', 'release']);
    expect(JSON.parse(String(stderr.mock.calls.at(-1)?.[0])).code).toBe('unavailable_transport');
  });
  it.each(['callback', 'destroy'] as const)('releases an inbox receipt on a real stdout %s error and reports via stderr', async failure => {
    const receiptId = randomUUID(), paths: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async url => {
      const path = String(url).split('/').at(-1)!; paths.push(path);
      return new Response(JSON.stringify(path === 'inbox' ? { messages: [{ id: randomUUID(), senderRunId: randomUUID(), recipientRunId: f.parent.id, kind: 'progress', text: 'Ready', createdAt: new Date().toISOString(), requestHash: 'a'.repeat(64), state: 'accepted' }], outcomes: [], receiptId, expiresAt: new Date(Date.now() + 120_000).toISOString() } : { receiptId, status: 'released' }));
    });
    const stream = new Writable({ write(_chunk, _encoding, callback) {
      if (failure === 'callback') callback(Error('pipe closed'));
      else this.destroy(Error('pipe closed'));
    } });
    // Observe the actual emitted error without letting a regression kill Vitest itself.
    const errors: Error[] = [];
    const handlersAtError: number[] = [];
    stream.on('error', error => { errors.push(error); handlersAtError.push(stream.listenerCount('error')); });
    const listeners = stream.listenerCount('error');
    const stderr = vi.spyOn(console, 'error').mockImplementation(() => {});
    const stdout = vi.spyOn(process, 'stdout', 'get').mockReturnValue(stream as typeof process.stdout);
    let timeout: NodeJS.Timeout | undefined;
    try {
      const result = await Promise.race([
        runMessageCommand(['inbox'], env),
        new Promise(resolve => { timeout = setTimeout(() => resolve('output error was not handled'), 1_000); }),
      ]);
      expect(result).toBe(1);
      expect(errors.map(error => error.message)).toEqual(['pipe closed']);
      expect(handlersAtError[0]).toBeGreaterThan(listeners);
      expect(paths).toEqual(['inbox', 'release']);
      expect(output).not.toHaveBeenCalled();
      expect(JSON.parse(String(stderr.mock.calls.at(-1)?.[0]))).toMatchObject({ code: 'unavailable_transport', error: expect.stringContaining('Inbox output failed') });
      expect(stream.listenerCount('error')).toBe(listeners);
    } finally { clearTimeout(timeout); stdout.mockRestore(); stream.destroy(); }
  });
  it('prints stable IDs but reports ACK failure as nonzero without claiming success', async () => {
    const id = randomUUID(), receiptId = randomUUID(), paths: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async url => {
      const path = String(url).split('/').at(-1)!; paths.push(path);
      return path === 'inbox' ? new Response(JSON.stringify({ messages: [{ id, senderRunId: randomUUID(), recipientRunId: f.parent.id, kind: 'progress', text: 'Ready', createdAt: new Date().toISOString(), requestHash: 'a'.repeat(64), state: 'accepted' }], outcomes: [], receiptId, expiresAt: new Date(Date.now() + 120_000).toISOString() }))
        : new Response(JSON.stringify({ code: 'incompatible_state', error: 'disk unavailable' }), { status: 409 });
    });
    const written: string[] = [];
    vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: string, callback?: (error?: Error | null) => void) => { written.push(String(chunk)); callback?.(); return true; }) as typeof process.stdout.write);
    expect(await runMessageCommand(['inbox'], env)).toBe(1);
    expect(written.join('')).toContain(id);
    expect(paths[0]).toBe('inbox'); expect(paths.slice(1)).toEqual(['ack', 'ack']);
    expect(json()).toMatchObject({ code: 'unavailable_transport' });
    expect(json().error).toContain(receiptId);
    expect(json().error).toContain('messages may reappear after expiry');
  });
  it('does not retry a denied ACK with a revoked session', async () => {
    const receiptId = randomUUID(), paths: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async url => {
      const path = String(url).split('/').at(-1)!; paths.push(path);
      return path === 'inbox' ? new Response(JSON.stringify({ messages: [{ id: randomUUID(), senderRunId: randomUUID(), recipientRunId: f.parent.id, kind: 'progress', text: 'Ready', createdAt: new Date().toISOString(), requestHash: 'a'.repeat(64), state: 'accepted' }], outcomes: [], receiptId, expiresAt: new Date(Date.now() + 120_000).toISOString() }))
        : new Response(JSON.stringify({ code: 'denied_scope', error: 'Worker scope denied' }), { status: 403 });
    });
    vi.spyOn(process.stdout, 'write').mockImplementation(((_chunk: string, callback?: (error?: Error | null) => void) => { callback?.(); return true; }) as typeof process.stdout.write);
    expect(await runMessageCommand(['inbox'], env)).toBe(1);
    expect(paths).toEqual(['inbox', 'ack']);
    expect(json().code).toBe('unavailable_transport');
  });
  it('can replay the same stable message after an unacknowledged receipt expires', async () => {
    const { workerId } = await f.service.spawn(f.caller, { task: 'work', baseline: 'parent-head', requestId: randomUUID() });
    setRunStatus(f.store, workerId, RUN_STATUS.running);
    const worker = f.credentials.authenticate(f.credentials.issue('project', workerId, randomUUID()))!;
    const id = randomUUID();
    await f.service.send(worker, { id, recipientRunId: f.parent.id, kind: 'progress', text: 'Replay me', timeoutSeconds: 600 });
    const write = vi.spyOn(process.stdout, 'write').mockImplementation(((_chunk: string, callback?: (error?: Error | null) => void) => { callback?.(); return true; }) as typeof process.stdout.write);
    const realFetch = globalThis.fetch;
    const failedAck = vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
      if (String(input).endsWith('/inbox/ack')) return Promise.reject(Error('disk unavailable'));
      return realFetch(input, init);
    });
    expect(await runMessageCommand(['inbox'], env)).toBe(1);
    expect(f.store.getRun(f.parent.id)?.agentInputs?.find(input => input.id === id)?.deliveredAt).toBeUndefined();
    failedAck.mockRestore();
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date(Date.now() + 121_000));
      expect(await runMessageCommand(['inbox'], env)).toBe(0);
      expect(f.store.getRun(f.parent.id)?.agentInputs?.find(input => input.id === id)?.deliveredAt).toBeTruthy();
    } finally { vi.useRealTimers(); write.mockRestore(); }
  });
  it('does not interpret literal help text as a help request', async () => {
    for (const args of [
      ['spawn', '--baseline', 'parent-head', '--request-id', randomUUID(), '--', '--help'],
      ['spawn', '--baseline', 'parent-head', '--request-id', randomUUID(), '--context=--help', 'task'],
    ]) {
      expect(await runWorkerCommand(args, {})).toBe(1);
      expect(json().code).toBe('unavailable_transport');
    }
    expect(await runWorkerCommand(['unknown', '--help'], {})).toBe(1);
    expect(json().code).toBe('invalid_input');
  });
  it('names a missing spawn --request-id instead of a generic parse error', async () => {
    expect(await runWorkerCommand(['spawn', '--baseline', 'parent-head', 'work'], env)).toBe(1);
    expect(json()).toMatchObject({ code: 'invalid_input' });
    expect(json().error).toMatch(/spawn/);
    expect(json().error).toMatch(/--request-id/);
  });
  it('names an unknown extra flag instead of a generic parse error', async () => {
    expect(await runWorkerCommand(['inspect', randomUUID(), '--origin', 'http://evil'], env)).toBe(1);
    expect(json()).toMatchObject({ code: 'invalid_input' });
    expect(json().error).toMatch(/inspect/);
    expect(json().error).toMatch(/--origin/);
  });
  it('uses only provisioned transport, emits JSON, and reports incomplete operations as nonzero', async () => {
    expect(await runWorkerCommand(['spawn', '--baseline', 'parent-head', '--request-id', randomUUID(), 'work'], env)).toBe(0);
    const { workerId } = json(); expect(workerId).toBeTypeOf('string');
    expect(await runWorkerCommand(['collect', workerId], env)).toBe(0); expect(json()).toMatchObject({ workerId, partial: true });
    expect(await runWorkerCommand(['inspect', workerId], env)).toBe(0); expect(json().status).toBe('queued');
    expect(await runWorkerCommand(['steer', workerId, 'next step'], env)).toBe(0); expect(json().state).toBe('queued');
    expect(await runWorkerCommand(['wait', workerId, '--timeout-seconds', '2'], env)).toBe(1); expect(json().code).toBe('incompatible_state');
    expect(await runWorkerCommand(['diff', workerId], env)).toBe(1); expect(json().code).toBe('unavailable_diff');
    expect(await runWorkerCommand(['stop', workerId], env)).toBe(0); expect(json().state).toBe('terminated');
    expect(await runWorkerCommand(['destroy', workerId], env)).toBe(0); expect(json().state).toBe('complete');
    expect(await runWorkerCommand(['spawn', '--baseline', 'HEAD', '--request-id', randomUUID(), 'retry cleanup'], env)).toBe(0);
    const incompleteId = json().workerId;
    f.store.taskExecutions.commitTaskExecutionStart(incompleteId, { subject: 'worker' });
    vi.spyOn(f.manager, 'awaitRunTermination').mockResolvedValue(false);
    expect(await runWorkerCommand(['destroy', incompleteId], env)).toBe(1);
    expect(json()).toMatchObject({ state: 'incomplete', remaining: ['process', 'worktree', 'branch'] });
    expect(JSON.stringify(output.mock.calls)).not.toContain(f.token);
  });
  it('sends destroy --discard-work as discardWork=1, and a plain destroy without it (hearsay-tools/squawk#3553)', async () => {
    const real = globalThis.fetch;
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation((url, init) => real(url, init));
    const workerId = randomUUID();
    const destroyCall = () => fetchMock.mock.calls.filter(([reqUrl, init]) => init?.method === 'DELETE' && String(reqUrl).includes(`/runs/${workerId}`)).at(-1)?.[0];
    await runWorkerCommand(['destroy', workerId], env);
    expect(String(destroyCall())).toBe(`${url}/runs/${workerId}`);
    await runWorkerCommand(['destroy', workerId, '--discard-work'], env);
    expect(String(destroyCall())).toBe(`${url}/runs/${workerId}?discardWork=1`);
    expect(await runWorkerCommand(['stop', workerId, '--discard-work'], env)).toBe(1);
    expect(json().error).toMatch(/--discard-work/);
  });
  it('reads an explicit context document as UTF-8 text and rejects competing or oversize sources', async () => {
    const file = join(f.root, 'context.txt'); writeFileSync(file, 'Selected context: café');
    const args = ['spawn', '--baseline', 'parent-head', '--request-id', randomUUID(), '--backend', 'claude', '--model', 'sonnet', '--context-file', file, 'work'];
    expect(await runWorkerCommand(args, env)).toBe(0);
    expect(f.store.getRun(json().workerId)).toMatchObject({ model: 'sonnet', task: expect.stringContaining('Selected context: café') });
    expect(f.store.getRun(json().workerId)?.task).not.toContain(file);
    expect(await runWorkerCommand([...args, '--context', 'other'], env)).toBe(1); expect(json().code).toBe('invalid_input');
    writeFileSync(file, 'x'.repeat(100_001));
    expect(await runWorkerCommand(args, env)).toBe(1); expect(json().code).toBe('invalid_input');
  });
  it('pins spawn --effort and refuses unknown values', async () => {
    expect(await runWorkerCommand(['spawn', '--baseline', 'parent-head', '--request-id', randomUUID(), '--effort', 'low', 'work'], env)).toBe(0);
    expect(f.store.getRun(json().workerId)).toMatchObject({ effort: 'low' });
    expect(await runWorkerCommand(['spawn', '--baseline', 'parent-head', '--request-id', randomUUID(), '--effort', 'auto', 'work'], env)).toBe(0);
    expect(f.store.getRun(json().workerId)).toMatchObject({ effort: 'high' });
    expect(await runWorkerCommand(['spawn', '--baseline', 'parent-head', '--request-id', randomUUID(), '--effort', 'nope', 'work'], env)).toBe(1);
    expect(json().code).toBe('invalid_input');
  });
  it('spawns a catalog workflow with --workflow and names the flag on an invalid value (#451)', async () => {
    const dir = join(f.root, '.ai/squawk/workflows'); mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'review.yaml'), 'name: review\nsteps:\n  - id: inspect\n    prompt: "{{task}}"\n  - id: verify\n    command: "true"\n');
    expect(await runWorkerCommand(['spawn', '--baseline', 'parent-head', '--request-id', randomUUID(), '--workflow', 'review', 'work'], env)).toBe(0);
    expect(f.store.getRun(json().workerId)).toMatchObject({ workflow: 'review', steps: [{ id: 'inspect', kind: STEP_KIND.agent }, { id: 'verify', kind: STEP_KIND.check }] });
    expect(await runWorkerCommand(['spawn', '--baseline', 'parent-head', '--request-id', randomUUID(), '--workflow', '', 'work'], env)).toBe(1);
    expect(json()).toMatchObject({ code: 'invalid_input', error: 'spawn has invalid --workflow' });
    expect(await runWorkerCommand(['spawn', '--baseline', 'parent-head', '--request-id', randomUUID(), '--workflow', 'missing', 'work'], env)).toBe(1);
    expect(json()).toMatchObject({ code: 'invalid_input', error: expect.stringContaining('missing') });
    await runWorkerCommand(['spawn', '--help'], {});
    expect(String(output.mock.calls.at(-1)?.[0])).toContain('--workflow');
  });
  it('spawns into a shared workspace with --workspace shared, and refuses --baseline or --attach with it (hearsay-tools/squawk#3819)', async () => {
    const real = globalThis.fetch;
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation((reqUrl, init) => real(reqUrl, init));
    expect(await runWorkerCommand(['spawn', '--workspace', 'shared', '--request-id', randomUUID(), 'review'], env)).toBe(0);
    const firstBody = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body));
    expect(firstBody).toMatchObject({ workspace: 'shared', task: 'review' });
    expect(firstBody.baseline).toBeUndefined();
    expect(f.store.getRun(json().workerId)?.delegation).toMatchObject({ workspace: { kind: 'shared' } });
    expect(await runWorkerCommand(['spawn', '--workspace', 'shared', '--baseline', 'main', '--request-id', randomUUID(), 'review'], env)).toBe(1);
    expect(json()).toEqual({ code: 'invalid_input', error: `spawn refused: ${SHARED_BASELINE_REFUSAL}` });
    expect(await runWorkerCommand(['spawn', '--workspace', 'shared', '--attach', 'no-such-file', '--request-id', randomUUID(), 'review'], env)).toBe(1);
    expect(json()).toEqual({ code: 'invalid_input', error: `spawn refused: ${SHARED_ATTACH_REFUSAL}` });
    expect(await runWorkerCommand(['spawn', '--request-id', randomUUID(), 'work'], env)).toBe(0);
    // POST /runs defaults an isolated worker's baseline to parent-head when omitted.
    expect(f.store.getRun(json().workerId)?.delegation).toMatchObject({ workspace: { kind: 'owned-isolated' } });
    expect(await runWorkerCommand(['spawn', '--workspace', 'nope', '--baseline', 'parent-head', '--request-id', randomUUID(), 'work'], env)).toBe(1);
    expect(json()).toEqual({ code: 'invalid_input', error: 'spawn has invalid --workspace' });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await runWorkerCommand(['spawn', '--help'], {});
    const help = String(output.mock.calls.at(-1)?.[0]);
    expect(help).toContain('[--baseline <ref> | --workspace shared]');
    expect(help).toContain('A worker may start one shared worker at a time, and no flag is needed');
    expect(help).toContain('--workspace <isolated|shared>');
  });
  it('sends an explicit skill through the spawn transport', async () => {
    f.manager.setSkillCatalog(fixedSkillCatalog([{ id: 'worker-skill', name: 'Worker skill', scope: 'repo', path: join(f.root, '.agents/skills/worker-skill/SKILL.md') }]));
    const real = globalThis.fetch;
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation((reqUrl, init) => real(reqUrl, init));
    expect(await runWorkerCommand(['spawn', '--baseline', 'parent-head', '--request-id', randomUUID(), '--skill', 'worker-skill', 'work'], env)).toBe(0);
    expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body)).steps).toEqual([expect.objectContaining({ skill: 'worker-skill' })]);
    expect(f.store.getRun(json().workerId)?.workflowDef?.steps[0]?.skill).toBe('worker-skill');
    await runWorkerCommand(['spawn', '--help'], {});
    expect(String(output.mock.calls.at(-1)?.[0])).toContain('--skill');
  });
  describe('--attach (hearsay-tools/cezarion#1149)', () => {
    let repo: string, outside: string, cwd: ReturnType<typeof vi.spyOn>, fetchMock: ReturnType<typeof vi.spyOn>;
    const spawnArgs = (...flags: string[]) => ['spawn', '--baseline', 'parent-head', '--request-id', randomUUID(), ...flags, 'work'];
    const body = () => JSON.parse(String(fetchMock.mock.calls.at(-1)?.[1]?.body));
    beforeEach(() => {
      repo = realpathSync(mkdtempSync(join(tmpdir(), 'cez-attach-repo-')));
      outside = realpathSync(mkdtempSync(join(tmpdir(), 'cez-attach-outside-')));
      execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repo });
      mkdirSync(join(repo, 'qa')); mkdirSync(join(repo, 'sub'));
      writeFileSync(join(repo, 'qa/a.md'), 'a'); writeFileSync(join(repo, 'qa/b.md'), 'b');
      writeFileSync(join(outside, 'secret.md'), 'x');
      symlinkSync(join(repo, 'qa/a.md'), join(repo, 'qa/link.md'));
      cwd = vi.spyOn(process, 'cwd').mockReturnValue(repo);
      // A refusal answer: these tests read the request body, not the spawn result.
      fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(JSON.stringify({ code: 'invalid_input', error: 'stub' }), { status: 400 }));
    });
    afterEach(() => { cwd.mockRestore(); rmSync(repo, { recursive: true, force: true }); rmSync(outside, { recursive: true, force: true }); });
    it('sends repeated --attach values as parent-file references, alongside --context', async () => {
      await runWorkerCommand(spawnArgs('--attach', 'qa/a.md', '--attach', 'qa/b.md'), env);
      expect(body().context).toEqual({ artifacts: [{ kind: 'parent-file', path: 'qa/a.md' }, { kind: 'parent-file', path: 'qa/b.md' }] });
      await runWorkerCommand(spawnArgs('--attach', 'qa/a.md', '--attach', 'qa/b.md', '--context', 'notes'), env);
      expect(body().context).toEqual({ text: 'notes', artifacts: [{ kind: 'parent-file', path: 'qa/a.md' }, { kind: 'parent-file', path: 'qa/b.md' }] });
    });
    it('resolves from a subdirectory to a root-relative path', async () => {
      cwd.mockReturnValue(join(repo, 'sub'));
      await runWorkerCommand(spawnArgs('--attach', '../qa/a.md'), env);
      expect(body().context.artifacts).toEqual([{ kind: 'parent-file', path: 'qa/a.md' }]);
    });
    it('fails a missing path before any request, naming it', async () => {
      expect(await runWorkerCommand(spawnArgs('--attach', 'qa/missing.md'), env)).toBe(1);
      expect(json()).toEqual({ code: 'invalid_input', error: 'spawn --attach path not found: qa/missing.md' });
      expect(fetchMock).not.toHaveBeenCalled();
    });
    it.each([
      ['outside the worktree', () => join(outside, 'secret.md'), 'is outside your worktree'],
      ['outside via ..', () => '../' + outside.split('/').at(-1) + '/secret.md', 'is outside your worktree'],
      ['a directory', () => 'qa', 'is not a regular file'],
      ['a symlink', () => 'qa/link.md', 'is not a regular file'],
    ])('refuses %s, naming the path as typed', async (_name, value, reason) => {
      const typed = value();
      expect(await runWorkerCommand(spawnArgs('--attach', typed), env)).toBe(1);
      expect(json()).toEqual({ code: 'invalid_input', error: `spawn --attach path ${reason}: ${typed}` });
      expect(fetchMock).not.toHaveBeenCalled();
    });
    it('names --attach and the path for a duplicate or a .gitignore, which the schema refuses', async () => {
      writeFileSync(join(repo, 'qa/.gitignore'), '*');
      expect(await runWorkerCommand(spawnArgs('--attach', 'qa/a.md', '--attach', 'qa/../qa/a.md'), env)).toBe(1);
      expect(json()).toEqual({ code: 'invalid_input', error: 'duplicate --attach path: qa/a.md' });
      expect(await runWorkerCommand(spawnArgs('--attach', 'qa/.gitignore'), env)).toBe(1);
      expect(json()).toEqual({ code: 'invalid_input', error: '--attach cannot attach a .gitignore: qa/.gitignore; ignore rules must come from the baseline' });
      expect(fetchMock).not.toHaveBeenCalled();
    });
    it('names the rejected --attach value for a path the schema refuses without a custom message', async () => {
      mkdirSync(join(repo, '.git/x'), { recursive: true }); writeFileSync(join(repo, '.git/x/f'), 'x');
      expect(await runWorkerCommand(spawnArgs('--attach', '.git/x/f'), env)).toBe(1);
      expect(json()).toEqual({ code: 'invalid_input', error: 'spawn has invalid --attach: .git/x/f' });
      // With several attachments, the index in the schema issue picks the bad one, as the parent typed it.
      expect(await runWorkerCommand(spawnArgs('--attach', 'qa/a.md', '--attach=./.git/x/f', '--attach', 'qa/b.md'), env)).toBe(1);
      expect(json()).toEqual({ code: 'invalid_input', error: 'spawn has invalid --attach: ./.git/x/f' });
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });
  describe('runner flag (hearsay-tools/cezarion#632)', () => {
    const spawnArgs = (flags: string[]) => ['spawn', '--baseline', 'parent-head', '--request-id', randomUUID(), ...flags, 'work'];
    it.each(BUILT_IN_RUNNER_IDS.flatMap(runner => [
      { runner, flags: ['--runner', runner] },
      { runner, flags: ['--backend', runner] },
      { runner, flags: ['--runner', runner, '--backend', runner] },
    ]))('$flags fills the spawn request runner with $runner', async ({ runner, flags }) => {
      const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response(JSON.stringify({ code: 'invalid_input', error: 'stub' }), { status: 400 }));
      await runWorkerCommand(spawnArgs(flags), env);
      const sent = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body));
      expect(sent).toMatchObject({ runner });
      expect(sent).not.toHaveProperty('backend');
    });
    it.each([
      { flags: ['--runner', 'bogus'], error: 'spawn has invalid --runner' },
      { flags: ['--runner=bogus'], error: 'spawn has invalid --runner' },
      { flags: ['--backend', 'bogus'], error: 'spawn has invalid --backend' },
      { flags: ['--backend=bogus'], error: 'spawn has invalid --backend' },
      { flags: ['--runner', 'bogus', '--backend', 'bogus'], error: 'spawn has invalid --runner' },
    ])('names the flag the caller typed for an unknown runner: $flags', async ({ flags, error }) => {
      expect(await runWorkerCommand(spawnArgs(flags), env)).toBe(1);
      expect(json()).toEqual({ code: 'invalid_input', error });
    });
    it('rejects conflicting --runner and --backend with exit 1 like every worker usage error', async () => {
      const spawn = vi.spyOn(f.service, 'spawn');
      expect(await runWorkerCommand(spawnArgs(['--runner', 'codex', '--backend', 'claude']), env)).toBe(1);
      expect(json()).toEqual({ code: 'invalid_input', error: '--runner codex and --backend claude name different runners; pass one --runner' });
      expect(spawn).not.toHaveBeenCalled();
    });
    it('shows --runner in spawn help and --backend only on its alias line', async () => {
      for (const argv of [['spawn', '--help'], ['--help']]) {
        expect(await runWorkerCommand(argv, {})).toBe(0);
        const lines = String(output.mock.calls.at(-1)?.[0]).split('\n');
        const runnerLine = lines.findIndex(line => line.startsWith('  --runner '));
        expect(runnerLine).toBeGreaterThan(-1);
        expect(lines.flatMap((line, index) => line.includes('--backend') ? [index] : [])).toEqual([runnerLine + 1]);
        expect(lines[runnerLine + 1]).toMatch(/^ {2}--backend .*Alias of --runner\.$/);
      }
      expect(await runWorkerCommand([], env)).toBe(1);
      const spawnUsage = json().usage.operations.find((op: { name: string }) => op.name === 'spawn');
      expect(spawnUsage.optional.indexOf('--runner')).toBe(spawnUsage.optional.indexOf('--backend') - 1);
    });
    // Guard: passes with or without #632. The flag says runner; the persisted output field keeps
    // its historical name `backend`.
    // The fixture binds a claude account only; another runner would need that runner's host login.
    it('returns the runner field in inspect and collect output', async () => {
      const code = await runWorkerCommand(['spawn', '--baseline', 'parent-head', '--request-id', randomUUID(), '--backend', 'claude', 'work'], env);
      expect(code, JSON.stringify(json())).toBe(0);
      const { workerId } = json();
      expect(await runWorkerCommand(['inspect', workerId], env)).toBe(0);
      expect(json()).toMatchObject({ runner: 'claude' });
      expect(await runWorkerCommand(['collect', workerId], env)).toBe(0);
      expect(json()).toMatchObject({ runner: 'claude' });
    });
  });
  it.each([
    { flags: ['--skill', ''], error: '--skill must name a skill' },
    { flags: ['--skill', '   '], error: '--skill must name a skill' },
    { flags: ['--skill', 'x', '--workflow', 'review'], error: '--skill and --workflow cannot be used together' },
  ])('rejects invalid skill flags $flags', async ({ flags, error }) => {
    expect(await runWorkerCommand(['spawn', '--baseline', 'parent-head', '--request-id', randomUUID(), ...flags, 'work'], env)).toBe(1);
    expect(json()).toMatchObject({ code: 'invalid_input', error });
    expect(f.store.queries.listRuns()).toHaveLength(1);
  });
  it('parses conversation commands and validates their returned contract', async () => {
    const recipientRunId = randomUUID(), id = randomUUID(), requestId = randomUUID();
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      const body = JSON.parse(String(init?.body));
      return new Response(JSON.stringify({ message: { ...body, senderRunId: f.parent.id, createdAt: new Date().toISOString(), requestHash: 'a'.repeat(64), state: 'accepted', timeoutSeconds: undefined }, delivery: 'queued' }));
    });
    for (const [command, kind, extra] of [['request', 'request', []], ['progress', 'progress', []], ['reply', 'reply', ['--request-id', requestId]], ['follow-up', 'follow-up', ['--request-id', requestId]]] as const) {
      expect(await runMessageCommand([command, recipientRunId, 'message', '--id', id, ...extra], env), JSON.stringify(json())).toBe(0);
      expect(JSON.parse(String(fetchMock.mock.calls.at(-1)?.[1]?.body))).toMatchObject({ id, recipientRunId, kind, text: 'message', timeoutSeconds: 600 });
    }
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ messages: [], outcomes: [] })));
    expect(await runMessageCommand(['conversation', recipientRunId], env)).toBe(0);
    expect(fetchMock.mock.calls.at(-1)?.[0]).toBe(`${url}/conversations/conversation`);
    expect(JSON.parse(String(fetchMock.mock.calls.at(-1)?.[1]?.body))).toEqual({ recipientRunId });
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ requestId, status: requestOutcomeSchema.shape.status.enum.cancelled, observedAt: new Date().toISOString() })));
    expect(await runMessageCommand(['cancel-request', requestId], env)).toBe(0);
    expect(fetchMock.mock.calls.at(-1)?.[0]).toBe(`${url}/conversations/cancel-request`);
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ secret: 'unrecognized' })));
    expect(await runMessageCommand(['conversation', recipientRunId], env)).toBe(1);
    expect(json().code).toBe('unavailable_transport');
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ code: 'incompatible_state', error: 'test' }), { status: 409 }));
    await runMessageCommand(['wait', '--request', requestId, '--mode', 'one'], env);
    expect(fetchMock.mock.calls.at(-1)?.[0]).toBe(`${url}/conversations/wait`);
    expect(JSON.parse(String(fetchMock.mock.calls.at(-1)?.[1]?.body))).toMatchObject({ requestIds: [requestId], mode: 'one' });
    for (const args of [['request', recipientRunId, 'text'], ['reply', recipientRunId, 'text', '--id', id], ['request', recipientRunId, 'text', '--id', id, '--request-id', requestId], ['wait', recipientRunId, '--request', requestId]]) {
      expect(await runMessageCommand(args, env)).toBe(1); expect(json().code).toBe('invalid_input');
    }
  });

  it('routes worker resume through POST /runs/:id/continue, rejects unsupported --id/--timeout-seconds flags, and returns refusal as nonzero', async () => {
    const recipientRunId = randomUUID(), id = randomUUID();
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response(
      JSON.stringify({ code: 'incompatible_state', error: 'Worker is still running' }),
      { status: 409 },
    ));
    for (const bad of [
      ['resume', recipientRunId, 'Fix the result', '--id', id],
      ['resume', recipientRunId, 'Fix the result', '--timeout-seconds', '600'],
    ]) {
      expect(await runWorkerCommand(bad, env)).toBe(1);
      expect(json().code).toBe('invalid_input');
    }
    expect(fetchMock).not.toHaveBeenCalled();
    expect(await runWorkerCommand(['resume', recipientRunId, 'Fix the result'], env)).toBe(1);
    expect(fetchMock.mock.calls[0]?.[0]).toBe(`${url}/runs/${recipientRunId}/continue`);
    expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body))).toEqual({ text: 'Fix the result' });
    expect(json()).toMatchObject({ code: 'incompatible_state' });
  });
  it('surfaces a foreign-ownership 409 refusal on worker destroy instead of unavailable_transport', async () => {
    const workerId = randomUUID();
    const fetchMock = vi.spyOn(globalThis, 'fetch');
    fetchMock.mockResolvedValueOnce(new Response(
      JSON.stringify({ code: 'incompatible_state', error: 'Run is owned by another Squawk process' }),
      { status: 409, headers: { 'content-type': 'application/json' } },
    ));
    expect(await runWorkerCommand(['destroy', workerId], env)).toBe(1);
    expect(json()).toEqual({ code: 'incompatible_state', error: 'Run is owned by another Squawk process' });
    fetchMock.mockResolvedValueOnce(new Response(
      JSON.stringify({ id: workerId, state: 'incomplete', removedWorktree: false, removedHistory: false, remaining: ['worktree'], error: 'busy' }),
      { status: 409, headers: { 'content-type': 'application/json' } },
    ));
    expect(await runWorkerCommand(['destroy', workerId], env)).toBe(1);
    expect(json()).toMatchObject({ id: workerId, state: 'incomplete', remaining: ['worktree'] });
  });
  it('routes both request wait forms through the real private wait endpoint', async () => {
    const requestId = randomUUID();
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(JSON.stringify({
      wait: { id: randomUUID(), workerIds: [], requestIds: [requestId], phase: 'registered', deadline: new Date(Date.now() + 600_000).toISOString(), outcomes: [] },
      instruction: 'End your turn',
    })));
    for (const args of [['wait', '--request', requestId], ['wait', '--request='+requestId]]) {
      expect(await runMessageCommand(args, env)).toBe(0);
      expect(json()).toMatchObject({ wait: { requestIds: [requestId] } });
    }
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
  it.each([
    ['worker', ['wait', randomUUID()]],
    ['request', ['wait', '--request', randomUUID()]],
    ['peer', ['wait', '--peer', randomUUID()]],
  ])('names the accepted range for an invalid %s wait timeout', async (kind, args) => {
    for (const value of ['0', '7201', '1e2']) {
      const command = kind === 'worker' ? runWorkerCommand : runMessageCommand;
      expect(await command([...args, '--timeout-seconds', value], env)).toBe(1);
      expect(json()).toMatchObject({ code: 'invalid_input', error: expect.stringContaining('integer between 1 and 7200') });
    }
  });
  it.each([['spawn', 'task'], ['inspect', 'bad-id'], ['wait', randomUUID(), '--timeout-seconds', '0'], ['wait', randomUUID(), '--timeout-seconds', '7201'], ['wait', randomUUID(), '--timeout-seconds', '1e2'], ['inspect', randomUUID(), '--origin', 'http://evil'], ['inspect', randomUUID(), '--token', 'override'], ['inspect', randomUUID(), '--url', 'http://evil'], ['stop', randomUUID(), 'extra'], ['stop', randomUUID(), '--baseline', 'HEAD']])('rejects invalid arguments %j', async (...argv) => {
    expect(await runWorkerCommand(argv, env)).toBe(1); expect(json().code).toBe('invalid_input');
  });
  it.each(['https://127.0.0.1:123/api/v1/delegation', 'http://example.com:123/api/v1/delegation', 'http://127.evil.example:123/api/v1/delegation', 'http://127.0.0.1:123/api/v1/delegation?token=x', 'http://user:pass@127.0.0.1:123/api/v1/delegation', 'http://127.0.0.1:123/api/v1/runs'])('rejects unprovisionable endpoint %s', async url => {
    expect(await runWorkerCommand(['inspect', randomUUID()], { ...env, HSQ_DELEGATION_URL: url })).toBe(1); expect(json().code).toBe('unavailable_transport');
  });
  it('rejects missing credentials without printing inherited secrets', async () => {
    expect(await runWorkerCommand(['inspect', randomUUID()], {})).toBe(1); expect(json().code).toBe('unavailable_transport');
  });
  it('rejects redirects and malformed/oversize responses before printing them', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch');
    fetchMock.mockImplementation(async (_url, init) => {
      expect(init?.redirect).toBe('error'); expect(init?.signal).toBeInstanceOf(AbortSignal);
      throw Error(`redirect ${f.token}`);
    });
    expect(await runWorkerCommand(['inspect', randomUUID()], env)).toBe(1); expect(json().code).toBe('unavailable_transport');
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ token: f.token }), { headers: { 'content-type': 'application/json' } }));
    expect(await runWorkerCommand(['inspect', randomUUID()], env)).toBe(1); expect(json().code).toBe('unavailable_transport');
    fetchMock.mockResolvedValue(new Response('x'.repeat(3_145_729)));
    expect(await runWorkerCommand(['inspect', randomUUID()], env)).toBe(1); expect(json().code).toBe('unavailable_transport');
    expect(JSON.stringify(output.mock.calls)).not.toContain(f.token);
  });
});
