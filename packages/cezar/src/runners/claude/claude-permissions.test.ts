import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { AUTO_END_DELAY_MS } from '@hearsay-tools/squawk/plugin/runtime';
import { agentEventLog } from '../../core/agent-event-log.testkit.ts';
import type { SessionOptions } from '../../core/agent-runner.ts';
import { sealTestRunners } from '../../core/runner-registry.testkit.ts';
import { UNSET_TOOL_GRANT } from '../../core/tool-grant.testkit.ts';
import type { UiEvent } from '../../core/ui-events.ts';
import { buildClaudeArgs, ClaudeCliRunner } from './claude-cli-runner.ts';
import { claudeRunner } from './definition.ts';
import { CLAUDE_MOCK } from './mock.ts';

sealTestRunners(claudeRunner);

const spawnHook = vi.hoisted(() => ({ override: null as null | (() => unknown) }));
vi.mock('node:child_process', async importOriginal => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual, spawn: (...args: Parameters<typeof actual.spawn>) => (spawnHook.override ? spawnHook.override() : actual.spawn(...args)) };
});

type Requested = Extract<UiEvent, { type: 'permission.requested' }>;
type Frame = Record<string, unknown> & { type?: string };

/** A live runner session on in-memory pipes. Frame shapes come from Claude Code 2.1.355 (hearsay-tools/squawk#5656). */
function pipeSession(opts: SessionOptions = {}, ui = true) {
  const stdout = new PassThrough();
  const stdin = new PassThrough();
  const written: Frame[] = [];
  const uiEvents: UiEvent[] = [];
  const log = agentEventLog();
  let buffered = '';
  let ended = false;
  const child = Object.assign(new EventEmitter(), { stdin, stdout, stderr: new PassThrough(), exitCode: null as number | null,
    signalCode: null as NodeJS.Signals | null, killed: false, kill: () => { close(); return true; } }) as unknown as ChildProcessWithoutNullStreams;
  const close = () => {
    if (child.exitCode !== null) return;
    Object.assign(child, { exitCode: 0 });
    stdout.end();
    child.emit('exit', 0, null);
    child.emit('close', 0, null);
  };
  stdin.on('data', chunk => {
    buffered += String(chunk);
    for (let i = buffered.indexOf('\n'); i >= 0; i = buffered.indexOf('\n')) {
      written.push(JSON.parse(buffered.slice(0, i)) as Frame);
      buffered = buffered.slice(i + 1);
    }
    log.wake();
  });
  stdin.on('end', () => { ended = true; log.wake(); close(); });
  spawnHook.override = () => child;
  const session = new ClaudeCliRunner({ bin: 'unused-pipe-fixture' }).startSession(
    { toolGrant: UNSET_TOOL_GRANT, userPrompt: 'opening', cwd: '/tmp', timeoutMs: 0 },
    event => log.push(event),
    log.options({ ...opts, ...(ui ? { onUiEvent: (event: UiEvent) => { uiEvents.push(event); } } : {}) }),
  );
  session.result.then(log.settle, log.settle);
  onTestFinished(async () => { spawnHook.override = null; session.interrupt(); close(); await session.result; });
  const send = (...frames: Frame[]) => { for (const frame of frames) stdout.write(`${JSON.stringify(frame)}\n`); };
  send({ type: 'system', subtype: 'init', session_id: 'session-1', model: 'haiku' });
  const cards = () => uiEvents.filter((event): event is Requested => event.type === 'permission.requested');
  const resolved = () => uiEvents.filter(event => event.type === 'permission.resolved');
  const answers = () => written.filter(frame => frame.type === 'control_response').map(frame => frame.response as Frame);
  const count = (type: UiEvent['type']) => uiEvents.filter(event => event.type === type).length;
  const card = async (n = 1) => { await log.until(() => cards().length >= n); return cards()[n - 1]!; };
  /** Every frame sent before this one has been handled. */
  const drain = async () => {
    const marker = `drained ${log.events.length}`;
    send({ type: 'assistant', parent_tool_use_id: 'toolu_drain', message: { role: 'assistant', content: [{ type: 'tool_use', id: marker, name: 'Read', input: {} }] } });
    await log.until(() => log.events.some(event => event.type === 'tool-call' && event.id === marker));
  };
  return { session, uiEvents, written, log, send, cards, resolved, answers, count, card, drain, inputEnded: () => ended, breakInput: () => { stdin.destroy(); } };
}

const input = { command: 'git push origin HEAD', description: 'Push the branch' };
const ask = (id: string, request: Frame = {}): Frame => ({ type: 'control_request', request_id: id, request: {
  subtype: 'can_use_tool', tool_name: 'Bash', display_name: 'Bash', input, decision_reason_type: 'rule',
  decision_reason_rule_source: 'projectSettings', tool_use_id: `toolu_${id}`, ...request } });
const result: Frame = { type: 'result', subtype: 'success', result: 'done', queued_turn_count: 0, usage: { input_tokens: 1, output_tokens: 1 } };
const option = (card: Requested, label: string) => card.options.find(entry => entry.label === label)!.id;

describe('Claude permission cards (hearsay-tools/squawk#5656)', () => {
  it('shows a can_use_tool request as a card with opaque ids and answers Allow once with the unchanged input', async () => {
    const s = pipeSession();
    s.send(ask('native-1'));
    const card = await s.card();
    expect(card.title).toBe('Claude requests permission: Bash');
    expect(card.itemId).toBe('toolu_native-1');
    expect(card.options.map(({ label, kind }) => [label, kind])).toEqual([['Allow once', 'allow_once'], ['Reject', 'reject_once']]);
    expect(JSON.parse(card.details!)).toEqual({ tool: 'Bash', input, reason: 'A permission rule in projectSettings asks first' });
    expect(JSON.stringify([card.requestId, card.options])).not.toContain('native-1');

    expect(s.session.respondPermission!(card.requestId, option(card, 'Allow once'))).toBe(true);
    await s.log.until(() => s.answers().length === 1);
    expect(s.answers()).toEqual([{ subtype: 'success', request_id: 'native-1', response: { behavior: 'allow', updatedInput: input } }]);
    expect(s.resolved()).toEqual([{ type: 'permission.resolved', requestId: card.requestId, optionId: option(card, 'Allow once') }]);
  });

  it('answers Reject with a denial that does not interrupt the turn', async () => {
    const s = pipeSession();
    s.send(ask('native-1'));
    const card = await s.card();
    expect(s.session.respondPermission!(card.requestId, option(card, 'Reject'))).toBe(true);
    await s.log.until(() => s.answers().length === 1);
    expect(s.answers()[0]).toEqual({ subtype: 'success', request_id: 'native-1', response: { behavior: 'deny', message: expect.any(String) } });
    expect(s.session.open).toBe(true);
  });

  it('limits Allow for this session to the session and drops a suggested mode change', async () => {
    const s = pipeSession();
    s.send(ask('native-1', { permission_suggestions: [
      { type: 'addRules', rules: [{ toolName: 'Bash', ruleContent: 'mkdir zz *' }], behavior: 'allow', destination: 'localSettings' },
      { type: 'addDirectories', directories: ['/work/zz'], destination: 'userSettings' },
      { type: 'setMode', mode: 'acceptEdits', destination: 'session' },
      { type: 'addRules', rules: [{ toolName: 'Bash' }], behavior: 'deny', destination: 'session' },
      { type: 'addRules', rules: 'not a list', behavior: 'allow', destination: 'session' },
    ] }));
    const card = await s.card();
    expect(card.options.map(entry => entry.label)).toEqual(['Allow once', 'Allow for this session', 'Reject']);
    expect(JSON.parse(card.details!)).toMatchObject({ allowForThisSession: ['Bash(mkdir zz *)', 'directory /work/zz'] });
    expect(s.session.respondPermission!(card.requestId, option(card, 'Allow for this session'))).toBe(true);
    await s.log.until(() => s.answers().length === 1);
    expect(s.answers()[0]!.response).toEqual({ behavior: 'allow', updatedInput: input, updatedPermissions: [
      { type: 'addRules', rules: [{ toolName: 'Bash', ruleContent: 'mkdir zz *' }], behavior: 'allow', destination: 'session' },
      { type: 'addDirectories', directories: ['/work/zz'], destination: 'session' },
    ] });
  });

  it('offers no session button when only a mode change is suggested', async () => {
    const s = pipeSession();
    s.send(ask('native-1', { permission_suggestions: [{ type: 'setMode', mode: 'acceptEdits', destination: 'session' }] }));
    expect((await s.card()).options.map(entry => entry.label)).toEqual(['Allow once', 'Reject']);
  });

  it('returns false and writes nothing for an unknown request, an option not offered, or a second answer', async () => {
    const s = pipeSession();
    s.send(ask('native-1'), ask('native-2'));
    const [first, second] = [await s.card(1), await s.card(2)];
    const respond = s.session.respondPermission!;
    expect(respond('unknown', option(first, 'Allow once'))).toBe(false);
    expect(respond('native-1', option(first, 'Allow once'))).toBe(false);
    expect(respond(first.requestId, option(second, 'Allow once'))).toBe(false);
    expect(respond(first.requestId, option(first, 'Allow once'))).toBe(true);
    expect(respond(first.requestId, option(first, 'Allow once'))).toBe(false);
    await s.log.until(() => s.answers().length >= 1);
    expect(s.answers()).toHaveLength(1);
    expect(s.resolved()).toHaveLength(1);
  });

  it('retires a card Claude withdraws and refuses its late answer', async () => {
    const s = pipeSession();
    s.send(ask('native-1'));
    const card = await s.card();
    s.send({ type: 'control_cancel_request', request_id: 'native-1' }, { type: 'control_cancel_request', request_id: 'unknown' });
    await s.log.until(() => s.resolved().length === 1);
    expect(s.resolved()).toEqual([{ type: 'permission.resolved', requestId: card.requestId, reason: expect.any(String) }]);
    expect(s.session.respondPermission!(card.requestId, option(card, 'Allow once'))).toBe(false);
    expect(s.answers()).toEqual([]);
  });

  it('shows one card for a repeated request id', async () => {
    const s = pipeSession();
    s.send(ask('native-1'), ask('native-1'));
    await s.drain();
    expect(s.cards()).toHaveLength(1);
  });

  it.each([
    ['no tool name', ask('native-1', { tool_name: undefined })],
    ['an input that is not an object', ask('native-1', { input: 'git push' })],
    ['no request', { type: 'control_request', request_id: 'native-1' }],
    ['an unsupported subtype', ask('native-1', { subtype: 'elicitation' })],
  ])('answers a request with %s with an error, so Claude does not wait', async (_name, frame) => {
    const s = pipeSession();
    s.send(frame);
    await s.log.until(() => s.answers().length === 1);
    expect(s.answers()[0]).toEqual({ subtype: 'error', request_id: 'native-1', error: expect.any(String) });
    expect(s.cards()).toEqual([]);
  });

  it('refuses a request whose card the cockpit failed to take, and the turn goes on', async () => {
    const events: UiEvent[] = [];
    const s = pipeSession({ onUiEvent: event => { events.push(event); if (event.type === 'permission.requested') throw new Error('store closed'); } }, false);
    s.send(ask('native-1'), result);
    await s.log.until(() => s.log.events.some(event => event.type === 'turn-end'));
    expect(s.answers()).toEqual([{ subtype: 'success', request_id: 'native-1', response: { behavior: 'deny', message: expect.any(String) } }]);
    expect(s.session.open).toBe(true);
    const permissionEvents = events.filter(event => event.type === 'permission.requested' || event.type === 'permission.resolved');
    expect(permissionEvents).toEqual([expect.objectContaining({ type: 'permission.requested' }),
      { type: 'permission.resolved', requestId: (permissionEvents[0] as Requested).requestId, reason: 'permission card unavailable' }]);
  });

  it('keeps the card when its answer cannot reach Claude, and retires it with the session', async () => {
    const s = pipeSession();
    s.send(ask('native-1'));
    const card = await s.card();
    s.breakInput();
    expect(s.session.respondPermission!(card.requestId, option(card, 'Allow once'))).toBe(false);
    expect(s.resolved()).toEqual([]);
    s.session.interrupt();
    expect(s.resolved()).toEqual([{ type: 'permission.resolved', requestId: card.requestId, reason: 'session ended' }]);
  });

  it('refuses a request when no cockpit is attached', async () => {
    const s = pipeSession({}, false);
    s.send(ask('native-1'));
    await s.log.until(() => s.answers().length === 1);
    expect(s.answers()[0]).toMatchObject({ response: { behavior: 'deny' } });
  });

  it('refuses human and agent input while a card is open and offers agent input again after the answer', async () => {
    const onAgentInputReady = vi.fn();
    const s = pipeSession({ onAgentInputReady });
    s.send(ask('native-1'), ask('native-2'));
    const [first, second] = [await s.card(1), await s.card(2)];
    expect(s.session.sendMessage([{ type: 'text', text: 'accept' }])).toBe(false);
    expect(s.session.sendAgentMessage([{ type: 'text', text: 'steer' }])).toBe(false);
    s.session.respondPermission!(first.requestId, option(first, 'Reject'));
    expect(onAgentInputReady).not.toHaveBeenCalled();
    s.session.respondPermission!(second.requestId, option(second, 'Reject'));
    expect(onAgentInputReady).toHaveBeenCalledOnce();
    expect(s.session.sendMessage([{ type: 'text', text: 'next' }])).toBe(true);
  });

  it.each(['end', 'interrupt'] as const)('shows no card for a request still in the pipe at %s()', async close => {
    const s = pipeSession();
    await s.drain();
    s.send(ask('native-1'));
    s.session[close]();
    await s.session.result;
    expect(s.cards()).toEqual([]);
  });

  it.each(['end', 'interrupt'] as const)('retires the card on %s() and refuses its late answer', async close => {
    const s = pipeSession();
    s.send(ask('native-1'));
    const card = await s.card();
    s.session[close]();
    expect(s.resolved()).toEqual([{ type: 'permission.resolved', requestId: card.requestId, reason: 'session ended' }]);
    expect(s.session.respondPermission!(card.requestId, option(card, 'Allow once'))).toBe(false);
    expect(s.answers()).toEqual([]);
  });

  describe('a background subagent', () => {
    const child = { agent_id: 'agent-1' };

    it('asks after the turn ended: the turn reopens before the card and one result closes it', async () => {
      const s = pipeSession();
      s.send(result);
      await s.log.until(() => s.count('turn.completed') === 1);
      s.send(ask('native-1', child));
      const card = await s.card();
      expect(card.title).toBe('Claude subagent requests permission: Bash');
      expect(s.count('turn.started')).toBe(2);
      expect(s.uiEvents.map(event => event.type).lastIndexOf('turn.started')).toBeLessThan(s.uiEvents.indexOf(card));
      expect(s.session.respondPermission!(card.requestId, option(card, 'Allow once'))).toBe(true);
      s.send({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'The subagent pushed.' }] } }, result);
      await s.log.until(() => s.count('turn.completed') === 2);
      expect(s.count('turn.started')).toBe(2);
    });

    it('keeps its card across the parent result, while the parent\'s own card retires', async () => {
      const s = pipeSession();
      s.send(ask('native-child', child), ask('native-parent'));
      const [childCard, parentCard] = [await s.card(1), await s.card(2)];
      s.send(result);
      await s.log.until(() => s.count('turn.completed') === 1);
      expect(s.resolved()).toEqual([{ type: 'permission.resolved', requestId: parentCard.requestId, reason: 'turn ended' }]);
      expect(s.session.respondPermission!(childCard.requestId, option(childCard, 'Allow once'))).toBe(true);
      // The answered child works on: the run is busy in a turn that Claude's next result ends.
      expect(s.count('turn.started')).toBe(2);
    });
  });

  describe('endWhenQuiet', () => {
    it('refuses input at once and closes the idle session after the late-request window', async () => {
      const s = pipeSession();
      s.send(result);
      await s.log.until(() => s.log.events.some(event => event.type === 'turn-end'));
      const start = performance.now();
      s.session.endWhenQuiet!();
      expect([s.session.open, s.session.closingQuietly]).toEqual([false, true]);
      expect(s.session.sendMessage([{ type: 'text', text: 'late' }])).toBe(false);
      expect(s.inputEnded()).toBe(false);
      await s.log.until(() => s.inputEnded());
      expect(performance.now() - start).toBeGreaterThanOrEqual(AUTO_END_DELAY_MS - 5);
      expect(s.session.closingQuietly).toBe(false);
    });

    it('stays up for a late request and closes after the turn it reopened', async () => {
      const s = pipeSession();
      s.send(result);
      await s.log.until(() => s.log.events.some(event => event.type === 'turn-end'));
      s.session.endWhenQuiet!();
      s.send(ask('native-1', { agent_id: 'agent-1' }));
      const card = await s.card();
      expect(s.session.respondPermission!(card.requestId, option(card, 'Allow once'))).toBe(true);
      s.send(result);
      await s.log.until(() => s.inputEnded());
      expect(s.count('turn.completed')).toBe(2);
      expect(s.answers()).toHaveLength(1);
    });

    // A background subagent that ends makes Claude start a parent turn. Its `init` comes first, and
    // Claude can think for seconds before the first assistant frame (Claude Code 2.1.355, live probe).
    const lateInit = { type: 'system', subtype: 'init', session_id: 'session-1', model: 'haiku' };
    const lateText = { type: 'assistant', parent_tool_use_id: null, message: { role: 'assistant', content: [{ type: 'text', text: 'The subagent finished.' }] } };
    it.each([
      ['init inside the close window', [], [lateInit]],
      ['assistant frame inside the close window', [], [lateText]],
      ['init before the close', [lateInit], []],
    ])('stays up for the parent turn Claude starts itself: %s', async (_name, before, inside) => {
      const s = pipeSession();
      s.send(result);
      await s.log.until(() => s.log.events.some(event => event.type === 'turn-end'));
      s.send(...before);
      await s.drain();
      s.session.endWhenQuiet!();
      s.send(...inside);
      // bound: the close timer must have had time to fire on a session that wrongly keeps it armed.
      await new Promise(resolve => setTimeout(resolve, AUTO_END_DELAY_MS * 2));
      expect(s.inputEnded()).toBe(false);
      s.send(ask('native-1'));
      const card = await s.card();
      expect(s.session.respondPermission!(card.requestId, option(card, 'Allow once'))).toBe(true);
      s.send(result);
      await s.log.until(() => s.inputEnded());
      expect(s.answers()).toHaveLength(1);
      expect([s.count('turn.started'), s.count('turn.completed')]).toEqual([2, 2]);
    });
  });
});

describe('Claude host permission prompts at launch (hearsay-tools/squawk#5656)', () => {
  const spec = { userPrompt: 'do it', cwd: '/tmp', toolGrant: UNSET_TOOL_GRANT };
  const features = { replayUserMessages: true, permissionPromptTool: true };
  const flags = (env: NodeJS.ProcessEnv, overrides: object = {}, supported: object = features) => {
    const args = buildClaudeArgs({ ...spec, ...overrides }, env, { replayUserMessages: true, ...supported });
    return ['--permission-prompt-tool', '--disallowedTools'].map(flag => args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined);
  };
  const HOST = ['stdio', 'AskUserQuestion,EnterPlanMode,ExitPlanMode'];
  const NONE = [undefined, undefined];

  it.each([
    [{ HSQ_CLAUDE_PERMISSION_MODE: 'bypass' }, HOST],
    [{ HSQ_CLAUDE_PERMISSION_MODE: 'acceptEdits' }, HOST],
    [{ HSQ_APPROVAL_GATE: '1' }, HOST],
    [{}, NONE],
    [{ HSQ_CLAUDE_PERMISSION_MODE: 'dontAsk' }, NONE],
    [{ HSQ_CLAUDE_PERMISSION_MODE: 'dontAsk', HSQ_APPROVAL_GATE: '1' }, NONE],
  ])('with %j passes %j', (env, expected) => { expect(flags(env)).toEqual(expected); });

  it.each(Object.entries(CLAUDE_MOCK.scenarioEnv))('asks in the mock scenario %s under an inherited dontAsk', (_scenario, env: NodeJS.ProcessEnv) => {
    expect(flags({ HSQ_CLAUDE_PERMISSION_MODE: 'dontAsk', ...env })).toEqual(HOST);
  });

  it('passes nothing to a CLI without the flag', () => {
    expect(flags({ HSQ_CLAUDE_PERMISSION_MODE: 'bypass' }, {}, { permissionPromptTool: false })).toEqual(NONE);
    expect(flags({ HSQ_CLAUDE_PERMISSION_MODE: 'bypass' }, {}, {})).toEqual(NONE);
  });

  it('passes nothing for a minimal session, which no person watches', () => {
    expect(flags({ HSQ_CLAUDE_PERMISSION_MODE: 'bypass' }, { minimal: true })).toEqual(NONE);
  });

  /** A CLI that lists `help` and rejects the host prompt flag unless it is listed, as Claude does. */
  async function launchedArgs(help: string, ui: boolean): Promise<string[]> {
    const dir = mkdtempSync(join(tmpdir(), 'cez-claude-permission-help-'));
    onTestFinished(() => { rmSync(dir, { recursive: true, force: true }); vi.unstubAllEnvs(); });
    vi.stubEnv('HSQ_CLAUDE_PERMISSION_MODE', 'bypass');
    const argsFile = join(dir, 'args.json');
    const bin = join(dir, 'claude.mjs');
    writeFileSync(bin, `#!/usr/bin/env node
import { writeFileSync } from 'node:fs';
const help = ${JSON.stringify(help)};
if (process.argv.includes('--help')) { console.log(help); process.exit(0); }
if (process.argv.includes('--permission-prompt-tool') && !help.includes('--permission-prompt-tool')) { console.error('unknown option'); process.exit(1); }
writeFileSync(${JSON.stringify(argsFile)}, JSON.stringify(process.argv.slice(2)));
console.log(JSON.stringify({ type: 'result', subtype: 'success', result: 'ok', usage: { input_tokens: 1, output_tokens: 1 } }));
`, { mode: 0o755 });
    const session = new ClaudeCliRunner({ bin, timeoutMs: 10_000 }).startSession(
      { ...spec, cwd: dir }, undefined, { autoEndAfterFirstTurn: true, ...(ui ? { onUiEvent: () => {} } : {}) });
    expect((await session.result).text).toBe('ok');
    return JSON.parse(readFileSync(argsFile, 'utf8')) as string[];
  }

  it('starts a CLI whose help lacks the flag without it', async () => {
    expect(await launchedArgs('Usage: claude [options]', true)).not.toContain('--permission-prompt-tool');
  });

  it('reads the flag from the help text and passes it only with a cockpit attached', async () => {
    // Claude Code 2.1.355 names the flag only inside the description of --permission-prompts.
    const help = '--permission-prompts <target>  "host" (the SDK host or\n   --permission-prompt-tool) or "none"';
    expect(await launchedArgs(help, true)).toContain('--permission-prompt-tool');
    expect(await launchedArgs(help, false)).not.toContain('--permission-prompt-tool');
  });
});
