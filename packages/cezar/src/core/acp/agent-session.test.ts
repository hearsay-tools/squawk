import { access, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { agentEventLog } from '../agent-event-log.testkit.ts';
import type { AgentEvent, AgentRunSpec, SessionOptions } from '../agent-runner.ts';
import type { UiEvent } from '../ui-events.ts';
import { fileIncludes } from '../../file-text.testkit.ts';
import { createDeliveryControl } from '../../../scripts/mock-delivery-control.mjs';
import { AcpAgentSession, type AcpAgent, type AcpOpening } from './agent-session.ts';
import { acpToolPolicy } from './tool-policy.ts';

const dirs: string[] = [];
afterEach(async () => { await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true }))); });

/** An agent with only the required parts, as the smallest second runner describes itself. */
async function plainAgent(options: Partial<AcpAgent> & { executable?: string } = {}) {
  const cwd = await mkdtemp(join(tmpdir(), 'acp-agent-')); dirs.push(cwd);
  const temp = await mkdtemp(join(tmpdir(), 'acp-agent-temp-')); dirs.push(temp);
  const wire = join(cwd, 'wire');
  const openings: AcpOpening[] = [];
  const agent: AcpAgent = {
    backend: 'plain', label: 'Plain', mcpName: 'squawk',
    launch: { executable: options.executable ?? join(import.meta.dirname, '../../../scripts/mock-acp.mjs'), args: ['acp'], env: { ...process.env, HSQ_MOCK_STDIN_FILE: wire }, temp, missing: 'Plain is not installed.' },
    hooks: {},
    toolPolicy: acpToolPolicy({ nativeName: call => String(call.name), mcpTool: () => undefined, tool: () => ({}) }),
    openingSystemPrompt: opening => { openings.push(opening); return `prompt for ${opening}`; },
    ...options,
  };
  const log = agentEventLog();
  const ui: UiEvent[] = [];
  const timeline: Array<AgentEvent | UiEvent> = [];
  const run = (spec: Partial<AgentRunSpec> = {}, launch: Partial<AcpAgent['launch']> = {}, sessionOptions: Partial<SessionOptions> = {}) => {
    const session = new AcpAgentSession({ ...agent, launch: { ...agent.launch, ...launch } },
      { cwd, toolGrant: { kind: 'unset' }, userPrompt: 'inspect the tree', ...spec }, event => { timeline.push(event); log.push(event); },
      {
        autoEndAfterFirstTurn: true,
        ...sessionOptions,
        onAgentInputReady: () => { sessionOptions.onAgentInputReady?.(); log.wake(); },
        onUiEvent: event => { timeline.push(event); ui.push(event); sessionOptions.onUiEvent?.(event); log.wake(); },
      });
    void session.result.then(log.settle, log.settle);
    return session;
  };
  const frames = async (method: string) => (await readFile(wire, 'utf8')).trim().split('\n').map(line => JSON.parse(line)).filter(frame => frame.method === method).map(frame => frame.params);
  return { agent, cwd, temp, openings, events: log.events, ui, timeline, until: log.until, run, frames };
}

async function whileHeld(
  control: ReturnType<typeof createDeliveryControl>,
  session: AcpAgentSession,
  ready: () => Promise<void>,
  assertHeld: () => void,
): Promise<void> {
  const controller = new AbortController();
  const early = session.result.then(
    () => { throw new Error('ACP session settled before its held response was released'); },
    error => { throw error; },
  );
  early.catch(() => undefined);
  const held = fileIncludes(`${control.path}.held`, '', controller.signal).then(ready);
  held.catch(() => undefined);
  try {
    await Promise.race([early, held]);
    await new Promise(resolve => setImmediate(resolve));
    assertHeld();
  } catch (error) {
    control.release();
    await session.result.catch(() => undefined);
    throw error;
  } finally {
    controller.abort();
  }
  control.release();
}

describe('AcpAgentSession with an agent that has only the required parts', () => {
  it('runs one turn to its result and removes the private folder', async () => {
    const { run, events, temp } = await plainAgent();
    const session = run();
    const result = await session.result;
    expect(result).toMatchObject({ text: expect.stringContaining('inspect the tree'), tokensUsed: 0, sessionId: expect.stringMatching(/^mock-acp-/) });
    expect(events.at(-1)).toEqual({ type: 'done' });
    expect(session.open).toBe(false);
    await expect(access(temp)).rejects.toThrow();
  });

  it.each([
    ['new', {}], ['resumed', { resume: true, sessionId: 'saved' }], ['replaced', { resume: true, sessionId: 'registry-session' }],
  ] as const)('asks once for the system prompt of a %s session', async (opening, spec) => {
    const { run, openings, frames } = await plainAgent();
    await run(spec).result;
    expect(openings).toEqual([opening]);
    expect(await frames('session/prompt')).toMatchObject([{ prompt: [{ type: 'text', text: expect.stringMatching(new RegExp(`^prompt for ${opening}\\b`)) }] }]);
  });

  it('sets the start options before the model', async () => {
    const { run, frames } = await plainAgent({ startOptions: () => ({ mode: 'ask' }) });
    await run({ model: 'some-model' }).result;
    expect((await frames('session/set_config_option')).map(params => [params.configId, params.value])).toEqual([['mode', 'ask'], ['model', 'some-model']]);
  });

  it('starts without an effort setting when the agent offers no session options', async () => {
    const { run, events, cwd } = await plainAgent();
    const executable = join(cwd, 'bare-agent.mjs');
    await writeFile(executable, `#!/usr/bin/env node
      import { createInterface } from 'node:readline';
      const results = { initialize: { protocolVersion: 1, agentCapabilities: {} }, 'session/new': { sessionId: 'bare' }, 'session/prompt': { stopReason: 'end_turn' } };
      for await (const line of createInterface({ input: process.stdin })) {
        const { id, method } = JSON.parse(line);
        if (id !== undefined) process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result: results[method] ?? {} }) + '\\n');
      }`, { mode: 0o755 });
    expect(await run({ effort: 'high' }, { executable }).result).toMatchObject({ sessionId: 'bare' });
    expect(events).toContainEqual({ type: 'note', message: 'Plain model (default) has no effort setting; ignoring requested effort high.' });
  });

  it('stops the process and cleans up when the input gate cannot be made', async () => {
    const { run, temp } = await plainAgent({ inputGate: () => { throw new Error('no gate'); } });
    const session = run();
    await expect(session.result).rejects.toThrow('no gate');
    expect(() => process.kill(session.pid!, 0)).toThrow('ESRCH');
    await expect(access(temp)).rejects.toThrow();
  });

  it('cleans up and reports the error when the exit hook rejects', async () => {
    const { run, temp } = await plainAgent({ exited: async () => { throw new Error('transcript unreadable'); } });
    await expect(run().result).rejects.toThrow('transcript unreadable');
    await expect(access(temp)).rejects.toThrow();
  });

  it('cleans up and keeps the session\'s own error when the failure hook rejects', async () => {
    const { run, events, temp } = await plainAgent({ executable: '/nonexistent/plain', failed: async () => { throw new Error('disk full'); } });
    await expect(run().result).rejects.toThrow('Plain is not installed.');
    expect(events).toContainEqual({ type: 'note', message: 'Plain diagnostics were not kept: disk full' });
    await expect(access(temp)).rejects.toThrow();
  });

  it('answers a permission request from the tool grant', async () => {
    const { run } = await plainAgent();
    const { text } = await run({ userPrompt: 'mock:acp-permission', toolGrant: { kind: 'explicit', tools: ['Read'] } }).result;
    expect(JSON.parse(text)).toEqual({ outcome: { outcome: 'selected', optionId: 'reject-once' } });
  });

  it('fails with the agent\'s own text when the executable does not exist', async () => {
    const { run, temp } = await plainAgent({ executable: '/nonexistent/plain' });
    await expect(run().result).rejects.toThrow('Plain is not installed.');
    await expect(access(temp)).rejects.toThrow();
  });

  it('resolves openingReady at the first agent work of an opening turn, before that turn ends', async () => {
    const { agent, cwd, events, ui, until, run } = await plainAgent();
    const control = createDeliveryControl(cwd, { kind: 'hold-ack', match: 'opening-work' });
    const session = run({ userPrompt: 'opening-work' }, { env: { ...agent.launch.env, HSQ_MOCK_DELIVERY_CONTROL: control.path } });
    let openingResolved = false;
    void session.openingReady.then(() => { openingResolved = true; });
    await whileHeld(
      control,
      session,
      () => until(() => events.some(event => event.type === 'tool-call')),
      () => {
        expect(openingResolved).toBe(true);
        expect(ui.filter(event => event.type === 'turn.completed')).toEqual([]);
      },
    );
    await expect(session.result).resolves.toMatchObject({ text: expect.stringContaining('opening-work') });
    expect(ui.filter(event => event.type === 'turn.completed')).toHaveLength(1);
  });

  it('resolves openingReady at the response when the opening turn has no agent work', async () => {
    const { agent, cwd, ui, until, run } = await plainAgent({ openingSystemPrompt: () => undefined });
    const control = createDeliveryControl(cwd, { kind: 'hold-ack', match: 'mock:acp-runtime-workspace' });
    const session = run({ userPrompt: 'mock:acp-runtime-workspace' }, { env: { ...agent.launch.env, HSQ_MOCK_DELIVERY_CONTROL: control.path } });
    let completedAtOpening: number | undefined;
    void session.openingReady.then(() => { completedAtOpening = ui.filter(event => event.type === 'turn.completed').length; });
    await whileHeld(
      control,
      session,
      () => until(() => ui.some(event => event.type === 'usage.updated')),
      () => {
        expect(completedAtOpening).toBeUndefined();
        expect(ui.filter(event => event.type === 'turn.completed')).toEqual([]);
      },
    );
    await expect(session.openingReady).resolves.toBeUndefined();
    await expect(session.result).resolves.toMatchObject({ text: '' });
    expect(completedAtOpening).toBe(1);
  });

  it('fails the session and never resolves openingReady when the agent rejects the opening prompt', async () => {
    const { agent, cwd, run } = await plainAgent();
    const control = createDeliveryControl(cwd, { kind: 'reject', match: 'reject-opening' });
    const session = run({ userPrompt: 'reject-opening' }, { env: { ...agent.launch.env, HSQ_MOCK_DELIVERY_CONTROL: control.path } });
    let openingResolved = false;
    void session.openingReady.then(() => { openingResolved = true; });
    await expect(session.result).rejects.toThrow('owned turn rejected');
    await new Promise(resolve => setImmediate(resolve));
    expect(openingResolved).toBe(false);
  });

  it('reports the failed turn end for a rejected agent message and still emits turn-end for a later turn', async () => {
    const { agent, cwd, events, ui, until, run } = await plainAgent();
    const control = createDeliveryControl(cwd, { kind: 'reject', match: 'reject-agent' });
    const session = run(
      { userPrompt: 'opening turn' },
      { env: { ...agent.launch.env, HSQ_MOCK_DELIVERY_CONTROL: control.path } },
      { autoEndAfterFirstTurn: false },
    );
    try {
      await until(() => events.filter(event => event.type === 'turn-end').length === 1 && session.idle);
      const rejected = session.sendAgentMessage([{ type: 'text', text: 'reject-agent' }]);
      expect(rejected).not.toBe(false);
      await expect(rejected).rejects.toThrow('owned turn rejected');
      expect(ui.filter(event => event.type === 'turn.completed').map(event => event.stopReason)).toEqual(['end_turn', 'error']);
      expect(events.filter(event => event.type === 'turn-end')).toHaveLength(2);
      expect(events.filter(event => event.type === 'error')).toEqual([]);
      expect(session.open).toBe(true);

      const followUp = session.sendAgentMessage([{ type: 'text', text: 'later turn' }]);
      expect(followUp).not.toBe(false);
      await expect(followUp).resolves.toBeUndefined();
      await until(() => ui.filter(event => event.type === 'turn.completed').length === 3);
      expect(ui.filter(event => event.type === 'turn.completed').map(event => event.stopReason)).toEqual(['end_turn', 'error', 'end_turn']);
      expect(events.filter(event => event.type === 'turn-end')).toHaveLength(3);

      session.end();
      await expect(session.result).resolves.toMatchObject({ text: expect.stringContaining('later turn') });
    } finally {
      session.interrupt();
      await session.result.catch(() => undefined);
    }
  });

  it('does not report the failed agent turn a second time when interrupted after rejection', async () => {
    const { agent, cwd, events, ui, until, run } = await plainAgent();
    const control = createDeliveryControl(cwd, { kind: 'reject', match: 'reject-agent' });
    const session = run(
      { userPrompt: 'opening turn' },
      { env: { ...agent.launch.env, HSQ_MOCK_DELIVERY_CONTROL: control.path } },
      { autoEndAfterFirstTurn: false },
    );
    try {
      await until(() => events.filter(event => event.type === 'turn-end').length === 1 && session.idle);
      const rejected = session.sendAgentMessage([{ type: 'text', text: 'reject-agent' }]);
      expect(rejected).not.toBe(false);
      await expect(rejected).rejects.toThrow('owned turn rejected');
      expect(ui.filter(event => event.type === 'turn.completed').map(event => event.stopReason)).toEqual(['end_turn', 'error']);
      expect(events.filter(event => event.type === 'turn-end')).toHaveLength(2);

      session.interrupt();
      await session.result;
      expect(ui.filter(event => event.type === 'turn.completed').map(event => event.stopReason)).toEqual(['end_turn', 'error']);
      expect(events.filter(event => event.type === 'turn-end')).toHaveLength(2);
    } finally {
      session.interrupt();
      await session.result.catch(() => undefined);
    }
  });

  it('still reports the session error before the failed turn end when a human message is rejected', async () => {
    const { agent, cwd, events, timeline, until, run } = await plainAgent();
    const control = createDeliveryControl(cwd, { kind: 'reject', match: 'reject-human' });
    const session = run(
      { userPrompt: 'opening turn' },
      { env: { ...agent.launch.env, HSQ_MOCK_DELIVERY_CONTROL: control.path } },
      { autoEndAfterFirstTurn: false },
    );
    try {
      await until(() => events.filter(event => event.type === 'turn-end').length === 1 && session.idle);
      const before = timeline.length;
      expect(session.sendMessage([{ type: 'text', text: 'reject-human' }])).toBe(true);
      await expect(session.result).rejects.toThrow('owned turn rejected');
      const failureEvents = timeline
        .slice(before)
        .filter(event => event.type === 'error' || event.type === 'session.error' || event.type === 'turn.completed' || event.type === 'turn-end')
        .map(event => event.type === 'turn.completed' ? `${event.type}:${event.stopReason}` : event.type);
      expect(failureEvents).toEqual(['error', 'session.error', 'turn.completed:error', 'turn-end']);
    } finally {
      session.interrupt();
      await session.result.catch(() => undefined);
    }
  });
});
