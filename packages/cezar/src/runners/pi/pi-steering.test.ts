import { sealTestRunners } from '../../core/runner-registry.testkit.ts';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import type { SessionOptions } from '../../core/agent-runner.ts';
import { agentEventLog } from '../../core/agent-event-log.testkit.ts';
import { PiRunner } from './pi-runner.ts';
import { UNSET_TOOL_GRANT } from '../../core/tool-grant.testkit.ts';
import { piRunner } from './definition.ts';

// The runner builds its child env through the registry; every case drives pi.

sealTestRunners(piRunner);

const mockBin = fileURLToPath(new URL('../../../scripts/mock-pi-rpc.mjs', import.meta.url));
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const start = (prompt: string, opts: SessionOptions = {}, extraEnv: Record<string, string> = {}) => {
  const dir = mkdtempSync(join(tmpdir(), 'cez-pi-steer-')); dirs.push(dir);
  const stdinLog = join(dir, 'stdin.ndjson');
  // Each wait resolves on the session's own events and callbacks, and fails once its result settles.
  const log = agentEventLog();
  const session = new PiRunner({ bin: mockBin, timeoutMs: 0 }).startSession(
    { toolGrant: UNSET_TOOL_GRANT, userPrompt: prompt, cwd: dir, env: { HSQ_MOCK_STDIN_FILE: stdinLog, ...extraEnv } }, log.push, log.options(opts));
  void session.result.catch(() => undefined).finally(log.settle);
  const { events, until } = log;
  const stdin = () => readFileSync(stdinLog, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line) as Record<string, unknown>);
  const prompts = () => stdin().filter(row => typeof row.userText === 'string') as Array<{ userText: string; streamingBehavior?: string }>;
  return { session, events, prompts, stdin, until };
};

describe('pi agent input steering (#505)', () => {
  it('holdsHumanInput tracks humanPromptAcks until the prompt response (#486)', async () => {
    const { session, events, until } = start('mock:steer-tool');
    await until(() => events.some(e => e.type === 'tool-call'));
    expect(session.sendMessage([{ type: 'text', text: 'human-ack-1' }])).toBe(true);
    expect(session.sendMessage([{ type: 'text', text: 'human-ack-2' }])).toBe(true);
    expect(session.heldHumanInputCount?.()).toBe(2);
    expect(session.holdsHumanInput()).toBe(true);
    expect(session.holdsHumanInput()).toBe((session.heldHumanInputCount?.() ?? 0) > 0);
    await until(() => !session.holdsHumanInput());
    expect(session.holdsHumanInput()).toBe(false);
    expect(session.heldHumanInputCount?.()).toBe(0);
    expect(session.holdsHumanInput()).toBe((session.heldHumanInputCount?.() ?? 0) > 0);
    session.end(); await session.result;
  });

  it('steers agent input into the running turn and reports consumption by text', async () => {
    const consumed: string[][] = [];
    const { session, events, prompts, until } = start('mock:steer-tool', { onAgentInputConsumed: ids => consumed.push([...ids]) });
    await until(() => events.some(e => e.type === 'tool-call'));
    const ack = session.sendAgentMessage([{ type: 'text', text: 'mid-turn update' }], ['in-1']);
    expect(ack).not.toBe(false);
    await ack;
    expect(consumed).toEqual([]); // the RPC response is not consumption
    await until(() => events.some(e => e.type === 'turn-end'));
    expect(consumed).toEqual([['in-1']]);
    expect(events.filter(e => e.type === 'turn-end')).toEqual([{ type: 'turn-end' }]);
    // Squawk's follow-up kind is never mapped to Pi's delayed followUp.
    expect(prompts().find(p => p.userText === 'mid-turn update')?.streamingBehavior).toBe('steer');
    session.end(); await session.result;
  });

  it('runs a steer acknowledged after the final model call as the next turn, never unconsumed', async () => {
    const consumed: string[][] = [];
    const { session, events, until } = start('mock:steer-late', { onAgentInputConsumed: ids => consumed.push([...ids]) });
    await until(() => events.some(e => e.type === 'text'));
    await session.sendAgentMessage([{ type: 'text', text: 'mock:agent-echo too late' }], ['in-late']);
    await until(() => events.filter(e => e.type === 'turn-end').length === 2);
    expect(events.filter(e => e.type === 'turn-end')).toEqual([{ type: 'turn-end' }, { type: 'turn-end' }]);
    expect(consumed).toEqual([['in-late']]);
    session.end(); await session.result;
  });

  it('counts a steer sent as the turn settles as read by the next turn', async () => {
    const consumed: string[][] = [];
    const { session, events, until } = start('inspect the working tree', { onAgentInputConsumed: ids => consumed.push([...ids]) });
    await until(() => events.some(e => e.type === 'turn-end'));
    const first = session.sendAgentMessage([{ type: 'text', text: 'mock:agent-echo next 0' }], ['n0']);
    await first;
    await session.sendAgentMessage([{ type: 'text', text: 'mock:agent-echo next 1' }], ['n1']);
    await until(() => events.filter(e => e.type === 'turn-end').length === 3);
    expect(events.filter(e => e.type === 'turn-end').every(e => !('unconsumedInputIds' in e))).toBe(true);
    expect(consumed).toEqual([['n0'], ['n1']]);
    session.end(); await session.result;
  });

  it('counts a prompt that opened a turn as read when that turn settles', async () => {
    const consumed: string[][] = [];
    const { session, events, until } = start('inspect the working tree', { onAgentInputConsumed: ids => consumed.push([...ids]) });
    await until(() => events.some(e => e.type === 'turn-end'));
    await session.sendAgentMessage([{ type: 'text', text: 'mock:agent-echo idle start' }], ['in-idle']);
    await until(() => events.filter(e => e.type === 'turn-end').length === 2);
    expect(consumed).toEqual([['in-idle']]);
    session.end(); await session.result;
  });

  it('never marks carried input read by a turn that failed on a provider error (#505 review)', async () => {
    const consumed: string[][] = [];
    const dir = mkdtempSync(join(tmpdir(), 'cez-pi-steer-fail-')); dirs.push(dir);
    const log = agentEventLog(); const { events, until } = log;
    const session = new PiRunner({ bin: mockBin, timeoutMs: 0 }).startSession({ toolGrant: UNSET_TOOL_GRANT, userPrompt: 'inspect the working tree', cwd: dir, env: { HSQ_MOCK_PI_NO_USER_START: '1' } },
      log.push, log.options({ onAgentInputConsumed: ids => consumed.push([...ids]) }));
    void session.result.catch(() => undefined).finally(log.settle);
    await until(() => events.some(e => e.type === 'turn-end'));
    await session.sendAgentMessage([{ type: 'text', text: 'mock:provider-error guidance' }], ['in-failed']);
    await until(() => events.filter(e => e.type === 'turn-end').length === 2);
    expect(consumed).toEqual([]);
    session.end(); await session.result.catch(() => undefined);
  });

  it('does not count a steer pi had not acknowledged when a turn started as carried by it (#505 CI race)', async () => {
    // The opening turn waits until the caller reserves the steer. Pi has not read or
    // acknowledged that steer when agent_start arrives; it runs in the next turn.
    const dir = mkdtempSync(join(tmpdir(), 'cez-pi-carried-')); dirs.push(dir);
    const script = join(dir, 'pi-scripted.mjs');
    writeFileSync(script, `#!/usr/bin/env node
import readline from 'node:readline';
import { existsSync, watch } from 'node:fs';
const send = v => process.stdout.write(JSON.stringify(v) + '\\n');
const openingGate = () => new Promise(resolve => {
  const watcher = watch(process.cwd(), () => {
    if (existsSync('opening.release')) { watcher.close(); resolve(); }
  });
  if (existsSync('opening.release')) { watcher.close(); resolve(); }
});
let n = 0;
for await (const line of readline.createInterface({ input: process.stdin })) {
  const c = JSON.parse(line);
  if (c.type === 'get_state') { send({ id: c.id, type: 'response', command: 'get_state', success: true, data: { sessionId: 's' } }); continue; }
  if (c.type !== 'prompt') continue;
  send({ ...(c.id ? { id: c.id } : {}), type: 'response', command: 'prompt', success: true });
  if (++n === 1) await openingGate();
  send({ type: 'agent_start' }); send({ type: 'turn_start' });
  if (n > 1) send({ type: 'message_start', message: { role: 'user', content: [{ type: 'text', text: c.message }] } });
  send({ type: 'message_update', message: {}, assistantMessageEvent: { type: 'text_end', contentIndex: 0, content: 'turn ' + n } });
  send({ type: 'message_end', message: { role: 'assistant', usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, cost: { total: 0 } } } });
  send({ type: 'agent_settled' });
}
`, { mode: 0o755 });
    const log = agentEventLog(); const order: string[] = [];
    const session = new PiRunner({ bin: script, timeoutMs: 0 }).startSession({ toolGrant: UNSET_TOOL_GRANT, userPrompt: 'opening', cwd: dir },
      event => { log.push(event); if (event.type === 'turn-end') order.push('turn-end'); },
      log.options({ onAgentInputConsumed: ids => order.push('read:' + ids.join(',')) }));
    void session.result.catch(() => undefined).finally(log.settle);
    const { until } = log;
    try {
      // A refused offer is retried on the session's next frame or readiness hint, as run.ts retries it.
      await until(() => session.sendAgentMessage([{ type: 'text', text: 'steer' }], ['late']) !== false, 'an accepted steer');
      writeFileSync(join(dir, 'opening.release'), '');
      await until(() => order.includes('read:late'));
      // Read by the second turn, never credited to the opening turn's settle.
      expect(order.indexOf('read:late')).toBeGreaterThan(order.indexOf('turn-end'));
    } finally {
      session.end(); await session.result.catch(() => undefined);
    }
  });

  it('sends set_steering_mode all at session start so a burst shares the next step (#551)', async () => {
    const consumed: string[][] = [];
    const { session, events, stdin, until } = start('mock:steer-tool', { onAgentInputConsumed: ids => consumed.push([...ids]) }, { HSQ_MOCK_STEER_MS: '2000' });
    await until(() => events.some(e => e.type === 'tool-call'));
    await session.sendAgentMessage([{ type: 'text', text: 'burst-one' }], ['b1']);
    await session.sendAgentMessage([{ type: 'text', text: 'burst-two' }], ['b2']);
    await session.sendAgentMessage([{ type: 'text', text: 'burst-three' }], ['b3']);
    await session.sendAgentMessage([{ type: 'text', text: 'burst-four' }], ['b4']);
    await until(() => events.some(e => e.type === 'turn-end'));
    expect(stdin().find(row => row.type === 'set_steering_mode')).toEqual({ type: 'set_steering_mode', mode: 'all' });
    expect(consumed.flat()).toEqual(['b1', 'b2', 'b3', 'b4']);
    expect(events.filter(e => e.type === 'turn-end')).toHaveLength(1);
    session.end(); await session.result;
  });
});
