import './boot.testkit.ts';
import '../workers/boot.testkit.ts';
import '../../cli-boot.testkit.ts';
import { sealTestRunners } from '../../core/runner-registry.testkit.ts';
import { claudeRunner } from '../../runners/claude/definition.ts';
import { codexRunner } from '../../runners/codex/definition.ts';
import { productIdentity } from '../../home/identity.ts';
import { setRunStatus } from '../../runs/run-store.testkit.ts';
import { RUN_STATUS } from '@open-mercato/cezar-contract/test-factories.testkit';
import { WAIT_PHASE } from '@open-mercato/cezar-contract/wait-factories.testkit';
import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runSubcommand } from '../../subcommands.ts';
import { runMessageCommand } from './cli.ts';
import { runWorkerCommand } from '../workers/cli.ts';
import '../../core/created-runners.testkit.ts';
import { fixture } from './service.testkit.ts';
import type { CoreSessionController, SessionRunManager } from '../../core/session-controller.ts';
import { projectPaths } from '../../project-paths.ts';
import { startTaskSessionController } from '../../server/task-session-client.testkit.ts';
import { testHome } from '../../home/test-home.testkit.ts';
import { encodeConversationCursor } from '@open-mercato/cezar-contract/conversations';
import { conversationsInstructions } from './launch-part.ts';
import { workersInstructions } from '../workers/launch-part.ts';
import { launchRunSnapshot } from '../../workflows/run/launch-context.ts';

sealTestRunners(claudeRunner, codexRunner);

describe('task message command family', () => {
  let f: ReturnType<typeof fixture>;
  let controller: CoreSessionController;
  let url: string;
  let env: NodeJS.ProcessEnv;
  let output: ReturnType<typeof vi.spyOn>;
  beforeEach(async () => {
    f = fixture();
    controller = await startTaskSessionController();
    controller.attachProject({ home: testHome(), id: 'project', root: f.root, dataDir: projectPaths(f.root).write, store: f.store, manager: f.manager as unknown as SessionRunManager });
    url = controller.url!;
    const token = controller.credentials.issue('project', f.parent.id, randomUUID());
    env = { HSQ_DELEGATION_URL: url, HSQ_DELEGATION_TOKEN: token };
    output = vi.spyOn(console, 'log').mockImplementation(() => {});
  });
  afterEach(async () => { await controller.close(); await f.close(); vi.restoreAllMocks(); vi.unstubAllEnvs(); });
  const json = () => JSON.parse(String(output.mock.calls.at(-1)?.[0]));
  const message = (args: string[], session = env) => runSubcommand(['message', ...args], session);
  const peer = () => f.store.createRun({ title: 'peer', task: 'peer', workflow: 'quick-task', runner: 'codex', steps: [] });

  it.each(['request', 'progress', 'follow-up', 'reply', 'conversation', 'inbox', 'cancel-request', 'wait', 'cancel-wait', 'tasks'])(
    'provides %s help without transport', async verb => {
      expect(await message([verb, '--help'], {})).toBe(0);
      expect(output.mock.calls.at(-1)?.[0]).toContain(`${productIdentity().command} message ${verb}`);
    },
  );
  it.each(['request', 'progress'] as const)('delivers %s with a fixed kind and prints the receipt', async kind => {
    const target = peer();
    const id = randomUUID();
    expect(await message([kind, target.id, 'hello', '--id', id])).toBe(0);
    expect(json()).toMatchObject({ message: { id, kind, recipientRunId: target.id }, delivery: 'queued' });
  });
  it('addresses peers by code, stores canonical IDs and treats a UUID retry as the same send', async () => {
    const target = peer();
    expect(await message(['tasks'])).toBe(0);
    const { squawkCode } = json().tasks[0];
    expect(squawkCode).toMatch(/^\d{4,}$/);
    const id = randomUUID();
    expect(await message(['progress', `@${squawkCode}`, 'hello', '--id', id])).toBe(0);
    const attribution = { recipientRunId: target.id, senderRunId: f.parent.id,
      recipientSquawkCode: squawkCode, senderSquawkCode: expect.any(String) };
    expect(json().message).toMatchObject(attribution);
    expect(f.store.getRun(target.id)?.agentInputs?.[0]?.conversation).toMatchObject(attribution);
    expect(await message(['progress', target.id, 'hello', '--id', id])).toBe(0);
    expect(json().effect).toBe('unchanged');
    expect(await message(['conversation', squawkCode])).toBe(0);
    expect(json().messages).toEqual([expect.objectContaining({ id, ...attribution })]);
    expect(await message(['progress', target.id, 'hello', '--id', squawkCode])).toBe(1);
    expect(json().code).toBe('invalid_input');
  });
  it('gives a worker the same refusal for an unrelated peer code and an unknown code', async () => {
    const { workerId } = await f.service.spawn(f.caller, { task: 'worker', baseline: 'parent-head', requestId: randomUUID() });
    const token = controller.credentials.issue('project', workerId, randomUUID());
    const target = peer();
    for (const address of [target.squawkCode!, '9999999999']) {
      expect(await message(['progress', address, 'hello', '--id', randomUUID()], { ...env, HSQ_DELEGATION_TOKEN: token })).toBe(1);
      expect(json()).toEqual({ code: 'denied_scope', error: 'Worker scope denied' });
    }
  });
  it('keeps text after -- literal and never treats it as help', async () => {
    const target = peer();
    expect(await message(['request', '--id', randomUUID(), '--', target.id, '--help'])).toBe(0);
    // oxlint-disable-next-line cez/test-enum-literal -- conversation message kind, not WaitKind
    expect(json().message).toMatchObject({ text: '--help', kind: 'request' });
  });
  // hearsay-tools/cezarion#1995: `cez message wait --peer` and the peer wait's cancel answer.
  it('sends wait --peer through the HTTP boundary and prints the peer wait', async () => {
    const [b, c] = [peer(), peer()];
    const view = { id: randomUUID(), peerIds: [b.id, c.id], deadline: new Date(Date.now() + 900_000).toISOString(), phase: WAIT_PHASE.open };
    const fetchMock = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(JSON.stringify({ wait: view, instruction: 'End your turn now.' })))
      .mockResolvedValueOnce(new Response(JSON.stringify({ wait: { ...view, phase: WAIT_PHASE.cancelled } })));
    expect(await message(['wait', '--peer', b.id, '--peer', c.id, '--timeout-seconds', '900'])).toBe(0);
    expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body))).toEqual({ peerIds: [b.id, c.id], timeoutSeconds: 900 });
    expect(json()).toEqual({ wait: view, instruction: 'End your turn now.' });
    expect(await message(['cancel-wait', view.id])).toBe(0);
    expect(json().wait).toMatchObject({ id: view.id, phase: WAIT_PHASE.cancelled });
  });
  it('refuses wait --peer with --request, --mode or a positional, and a worker wait --peer', async () => {
    const fetch = vi.spyOn(globalThis, 'fetch');
    for (const extra of [['--request', randomUUID()], ['--mode', 'all'], [randomUUID()]]) {
      expect(await message(['wait', '--peer', randomUUID(), ...extra])).toBe(1);
      expect(json().code).toBe('invalid_input');
    }
    expect(await message(['wait'])).toBe(64);
    expect(json().error).toContain(`${productIdentity().command} message wait --peer <task-id>`);
    expect(await runWorkerCommand(['wait', '--peer', randomUUID()], {})).toBe(64);
    expect(json().error).toBe(`Use ${productIdentity().command} message wait --peer <task-id>.`);
    expect(fetch).not.toHaveBeenCalled();
  });
  it('passes conversation before cursors through the HTTP boundary', async () => {
    const target = peer();
    const before = encodeConversationCursor({ createdAt: new Date().toISOString(), id: randomUUID() });
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response(JSON.stringify({ messages: [], outcomes: [] })));
    expect(await message(['conversation', target.id, '--before', before])).toBe(0);
    expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body))).toEqual({ recipientRunId: target.id, before });
    fetchMock.mockRestore();
    expect(await message(['conversation', target.id, '--before', 'bad-cursor'])).toBe(1);
    expect(json().code).toBe('invalid_input');
  });
  it('pages peer discovery, hides caller, workers and archives, and reports shared attention', async () => {
    const workers = await f.service.spawn(f.caller, { task: 'worker', baseline: 'parent-head', requestId: randomUUID() });
    const archived = peer(); f.store.updateRun(archived.id, { archived: true });
    const review = peer(); setRunStatus(f.store, review.id, RUN_STATUS.review);
    // Discovery lists newest first and breaks a createdAt tie oldest first: the 32 later peers need a later millisecond.
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 1 });
    try { for (let index = 0; index < 32; index++) peer(); } finally { vi.useRealTimers(); }
    expect(await message(['tasks'])).toBe(0);
    expect(json().tasks).toHaveLength(32); expect(json().nextOffset).toBe(32);
    expect(json().tasks.map((task: { id: string }) => task.id)).not.toContain(f.parent.id);
    expect(json().tasks.map((task: { id: string }) => task.id)).not.toContain(workers.workerId);
    expect(await message(['tasks', '--offset', '32'])).toBe(0);
    expect(json().tasks).toEqual([expect.objectContaining({ id: review.id, status: RUN_STATUS.review, attention: 'waiting', attentionLabel: 'needs review', accepts: false, reason: 'review: only its human can continue it' })]);
    expect(await message(['tasks', '--all', '--offset', '32'])).toBe(0);
    expect(json().tasks.map((task: { id: string }) => task.id)).toContain(archived.id);
    expect(await message(['tasks', '--offset', '-1'])).toBe(1);
    expect(await message(['tasks', '--offset', '9007199254740992'])).toBe(1);
  });
  it('denies discovery to a worker', async () => {
    const { workerId } = await f.service.spawn(f.caller, { task: 'worker', baseline: 'parent-head', requestId: randomUUID() });
    const token = controller.credentials.issue('project', workerId, randomUUID());
    expect(await message(['tasks'], { ...env, HSQ_DELEGATION_TOKEN: token })).toBe(1);
    expect(json().code).toBe('denied_scope');
  });
  it('teaches messages only through the message family and worker resume separately', () => {
    const snap = launchRunSnapshot(f.store, f.parent.id)!;
    const instructions = `${workersInstructions(snap, undefined, true)}\n${conversationsInstructions(snap, undefined, true)}`;
    expect(instructions).toContain('message request');
    expect(instructions).toContain('message tasks');
    expect(instructions).toContain('worker resume');
    expect(instructions).toContain('--model');
  });
  it.each(['request', 'progress', 'follow-up', 'reply'])('documents --text-file in %s help', async verb => {
    expect(await message([verb, '--help'], {})).toBe(0);
    expect(output.mock.calls.at(-1)?.[0]).toContain('--text-file');
  });
  it('delivers --text-file verbatim across all four send verbs, preserving backticks, quotes and newlines', async () => {
    const target = peer();
    setRunStatus(f.store, target.id, RUN_STATUS.running);
    const targetToken = controller.credentials.issue('project', target.id, randomUUID());
    const verbatim = '\uFEFFRun `git status` with "double" and \'single\' quotes, $(whoami), and\nmultiline text.\n';
    const filePath = join(f.root, 'msg.txt');
    writeFileSync(filePath, verbatim, 'utf8');

    const reqId = randomUUID();
    expect(await message(['request', target.id, '--text-file', filePath, '--id', reqId])).toBe(0);
    expect(json().message).toMatchObject({ id: reqId, text: verbatim });

    const progId = randomUUID();
    expect(await message(['progress', target.id, '--text-file', filePath, '--id', progId])).toBe(0);
    expect(json().message).toMatchObject({ id: progId, text: verbatim });

    const followId = randomUUID();
    expect(await message(['follow-up', target.id, '--text-file', filePath, '--id', followId, '--request-id', reqId])).toBe(0);
    expect(json().message).toMatchObject({ id: followId, text: verbatim, requestId: reqId });

    const replyId = randomUUID();
    expect(await message(['reply', f.parent.id, '--text-file', filePath, '--id', replyId, '--request-id', reqId],
      { ...env, HSQ_DELEGATION_TOKEN: targetToken })).toBe(0);
    expect(json().message).toMatchObject({ id: replyId, text: verbatim, requestId: reqId });
  });
  it('reads --text-file - from stdin verbatim across multibyte chunk boundaries and accepts 100000 multibyte chars', async () => {
    const target = peer();
    const verbatim = '\uFEFFCode: `echo "hi" \'there\'` — żółć\nline 2';
    const raw = Buffer.from(verbatim, 'utf8');
    // Split mid-UTF-8 sequence to prove bytes are decoded after reassembly.
    const splitAt = raw.indexOf(Buffer.from('ż', 'utf8')) + 1;
    const id = randomUUID();
    expect(await runMessageCommand(['progress', target.id, '--text-file', '-', '--id', id], env, {
      stdin: Readable.from([raw.subarray(0, splitAt), raw.subarray(splitAt)]),
    })).toBe(0);
    expect(json().message).toMatchObject({ id, text: verbatim });

    const maxFile = join(f.root, 'max-utf8.txt');
    writeFileSync(maxFile, 'ę'.repeat(100_000), 'utf8');
    const maxId = randomUUID();
    expect(await message(['progress', target.id, '--text-file', maxFile, '--id', maxId])).toBe(0);
    expect(json().message.text).toHaveLength(100_000);
  });
  it('rejects invalid --text-file combinations, missing/non-regular/invalid-UTF-8/empty/oversized inputs before transport', async () => {
    const target = peer();
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const validFile = join(f.root, 'valid.txt');
    writeFileSync(validFile, 'ok', 'utf8');
    const dirPath = join(f.root, 'subdir');
    mkdirSync(dirPath);
    const badUtf8 = join(f.root, 'bad.bin');
    writeFileSync(badUtf8, Buffer.from([0xff, 0xfe]));
    const emptyFile = join(f.root, 'empty.txt');
    writeFileSync(emptyFile, '   \n\t', 'utf8');
    const overChars = join(f.root, 'over-chars.txt');
    writeFileSync(overChars, 'a'.repeat(100_001), 'utf8');
    const overBytes = join(f.root, 'over-bytes.txt');
    writeFileSync(overBytes, Buffer.alloc(400_001, 0x61));

    const cases: Array<[string[], RegExp]> = [
      [['request', target.id, 'positional', '--text-file', validFile, '--id', randomUUID()], /cannot combine positional text with --text-file/],
      [['request', target.id, 'positional', '--text-file', '-', '--id', randomUUID()], /cannot combine positional text with --text-file/],
      [['request', '--text-file', validFile, '--id', randomUUID()], /missing a positional/],
      [['request', target.id, '--text-file', '', '--id', randomUUID()], /requires a file path or -/],
      [['request', target.id, '--text-file', join(f.root, 'missing.txt'), '--id', randomUUID()], /not found/],
      [['request', target.id, '--text-file', dirPath, '--id', randomUUID()], /not a regular file/],
      [['request', target.id, '--text-file', badUtf8, '--id', randomUUID()], /valid UTF-8/],
      [['request', target.id, '--text-file', emptyFile, '--id', randomUUID()], /must not be empty/],
      [['request', target.id, '--text-file', overChars, '--id', randomUUID()], /100000 characters/],
      [['request', target.id, '--text-file', overBytes, '--id', randomUUID()], /100000 characters/],
    ];
    for (const [args, pattern] of cases) {
      expect(await message(args)).toBe(1);
      expect(json()).toMatchObject({ code: 'invalid_input', error: expect.stringMatching(pattern) });
    }
    expect(await runMessageCommand(['progress', target.id, '--text-file', '-', '--id', randomUUID()], env, {
      stdin: Readable.from([Buffer.alloc(250_000, 0x61), Buffer.alloc(200_000, 0x61)]),
    })).toBe(1);
    expect(json()).toMatchObject({ code: 'invalid_input', error: expect.stringMatching(/100000 characters/) });
    expect(await runMessageCommand(['progress', target.id, '--text-file', '-', '--id', randomUUID()], env, {
      stdin: Readable.from([Buffer.from([0xff, 0xfe])]),
    })).toBe(1);
    expect(json()).toMatchObject({ code: 'invalid_input', error: expect.stringMatching(/valid UTF-8/) });
    expect(await runMessageCommand(['progress', target.id, '--text-file', '-', '--id', randomUUID()], env, {
      stdin: Readable.from([]),
    })).toBe(1);
    expect(json()).toMatchObject({ code: 'invalid_input', error: expect.stringMatching(/must not be empty/) });
    expect(fetchSpy).not.toHaveBeenCalled();
  });
  it('forwards --model and --effort on worker resume and refuses them on message commands', async () => {
    expect(await runWorkerCommand(['resume', '--help'], {})).toBe(0);
    expect(output.mock.calls.at(-1)?.[0]).toContain('--model');
    expect(output.mock.calls.at(-1)?.[0]).toContain('--effort');
    const workerId = randomUUID();
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response(JSON.stringify({ continued: true })));
    expect(await runWorkerCommand(['resume', workerId, 'Retry on sonnet', '--model', 'sonnet', '--effort', 'medium'], env)).toBe(0);
    expect(fetchMock.mock.calls[0]?.[0]).toBe(`${url}/runs/${workerId}/continue`);
    expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body))).toEqual({
      text: 'Retry on sonnet', model: 'sonnet', effort: 'medium',
    });
    expect(json()).toEqual({ workerId, continued: true });
    fetchMock.mockRestore();
    expect(await message(['request', workerId, 'hi', '--id', randomUUID(), '--model', 'sonnet'])).toBe(64);
    expect(json().error).toContain('worker resume');
  });
});
