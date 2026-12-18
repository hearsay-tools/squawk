import { sealTestRunners } from '../../core/runner-registry.testkit.ts';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import type { SessionOptions } from '../../core/agent-runner.ts';
import { agentEventLog } from '../../core/agent-event-log.testkit.ts';
import { CodexAppServerRunner } from './codex-app-server-runner.ts';
import { UNSET_TOOL_GRANT } from '../../core/tool-grant.testkit.ts';
import { codexRunner } from './definition.ts';

// The runner builds its child env through the registry; every case drives Codex.

sealTestRunners(codexRunner);

const mockBin = fileURLToPath(new URL('../../../scripts/mock-codex-app-server.mjs', import.meta.url));
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const start = (prompt: string, opts: SessionOptions = {}, env: Record<string, string> = {}) => {
  const dir = mkdtempSync(join(tmpdir(), 'cez-codex-steer-')); dirs.push(dir);
  const rpcLog = join(dir, 'rpc.ndjson');
  // Each wait resolves on the session's own events and callbacks, and fails once its result settles.
  const log = agentEventLog();
  const session = new CodexAppServerRunner({ bin: mockBin, timeoutMs: 0 }).startSession(
    { toolGrant: UNSET_TOOL_GRANT, userPrompt: prompt, cwd: dir, env: { HSQ_MOCK_ARGS_FILE: rpcLog, ...env } }, log.push, log.options(opts));
  void session.result.catch(() => undefined).finally(log.settle);
  const requests = () => readFileSync(rpcLog, 'utf8').trim().split('\n').map(line => JSON.parse(line) as { method?: string; params?: Record<string, unknown> });
  return { session, events: log.events, requests, until: log.until };
};

describe('codex agent input steering (#505)', () => {
  it('holdsHumanInput is true while a human prompt RPC is in flight and false after its response (#486)', async () => {
    const { session, events, requests, until } = start('mock:steer-tool');
    await until(() => events.some(e => e.type === 'tool-call'));
    expect(session.sendMessage([{ type: 'text', text: 'human-in-flight-1' }])).toBe(true);
    expect(session.sendMessage([{ type: 'text', text: 'human-in-flight-2' }])).toBe(true);
    expect(session.heldHumanInputCount?.()).toBe(2);
    expect(session.holdsHumanInput()).toBe(true);
    expect(session.holdsHumanInput()).toBe((session.heldHumanInputCount?.() ?? 0) > 0);
    // The mock records each request before it answers, so the released hold proves the steer was sent.
    await until(() => !session.holdsHumanInput());
    expect(requests().some(r => r.method === 'turn/steer')).toBe(true);
    expect(session.holdsHumanInput()).toBe(false);
    expect(session.heldHumanInputCount?.()).toBe(0);
    expect(session.holdsHumanInput()).toBe((session.heldHumanInputCount?.() ?? 0) > 0);
    session.end(); await session.result;
  });

  it('steers agent input into the active turn and correlates consumption', async () => {
    const consumed: string[][] = [];
    const { session, events, until } = start('mock:steer-tool', { onAgentInputConsumed: ids => consumed.push([...ids]) });
    await until(() => events.some(e => e.type === 'tool-call'));
    const ack = session.sendAgentMessage([{ type: 'text', text: 'mid-turn update' }], ['in-1']);
    expect(ack).not.toBe(false);
    await ack;
    expect(consumed).toEqual([]); // an RPC acknowledgement is not consumption
    await until(() => events.some(e => e.type === 'turn-end'));
    expect(consumed).toEqual([['in-1']]);
    expect(events.filter(e => e.type === 'turn-end')).toEqual([{ type: 'turn-end' }]);
    expect(events.some(e => e.type === 'text' && e.text.includes('saw: mid-turn update'))).toBe(true);
    session.end(); await session.result;
  });

  it('reports a steer the finished turn never consumed', async () => {
    const { session, events, until } = start('mock:steer-late');
    await until(() => events.some(e => e.type === 'text'));
    await session.sendAgentMessage([{ type: 'text', text: 'too late' }], ['in-late']);
    await until(() => events.some(e => e.type === 'turn-end'));
    expect(events.find(e => e.type === 'turn-end')).toEqual({ type: 'turn-end', unconsumedInputIds: ['in-late'] });
    session.end(); await session.result;
  });

  it('falls back to turn/start only when the steered turn ended first', async () => {
    const { session, events, requests, until } = start('mock:steer-race');
    await until(() => events.some(e => e.type === 'tool-call'));
    await session.sendAgentMessage([{ type: 'text', text: 'mock:agent-echo raced' }], ['in-race']);
    const sent = requests().filter(r => r.method === 'turn/steer' || r.method === 'turn/start').slice(1);
    expect(sent.map(r => r.method)).toEqual(['turn/steer', 'turn/start']);
    expect(sent[1]!.params!.clientUserMessageId).toBe(sent[0]!.params!.clientUserMessageId);
    await until(() => events.some(e => e.type === 'text' && e.text.includes('raced')));
    session.end(); await session.result;
  });

  it('human steer refused after turn completed restarts once as turn/start (#486)', async () => {
    const { session, events, requests, until } = start('mock:steer-race');
    await until(() => events.some(e => e.type === 'tool-call'));
    expect(session.sendMessage([{ type: 'text', text: 'mock:agent-echo raced-human' }])).toBe(true);
    expect(session.holdsHumanInput()).toBe(true);
    // The restarted turn's own reply proves its turn/start went out.
    await until(() => events.some(e => e.type === 'text' && e.text.includes('raced-human')));
    const sent = requests().filter(r => r.method === 'turn/steer' || r.method === 'turn/start').slice(1);
    expect(sent.map(r => r.method)).toEqual(['turn/steer', 'turn/start']);
    expect(sent.filter(r => r.method === 'turn/start'
      && JSON.stringify(r.params ?? {}).includes('raced-human'))).toHaveLength(1);
    await until(() => !session.holdsHumanInput());
    session.end(); await session.result;
  });

  it('starts a turn with a steer the server acknowledged after its turn completed', async () => {
    const consumed: string[][] = [];
    const { session, events, requests, until } = start('mock:steer-strand', { onAgentInputConsumed: ids => consumed.push([...ids]) });
    await until(() => events.some(e => e.type === 'tool-call'));
    await session.sendAgentMessage([{ type: 'text', text: 'mock:agent-echo stranded' }], ['in-strand']);
    const sent = requests().filter(r => r.method === 'turn/steer' || r.method === 'turn/start').slice(1);
    expect(sent.map(r => r.method)).toEqual(['turn/steer', 'turn/start']);
    await until(() => consumed.length > 0);
    expect(consumed).toEqual([['in-strand']]);
    session.end(); await session.result;
  });

  it('counts a turn/start submission as read when its turn completes without a userMessage item', async () => {
    const consumed: string[][] = [];
    const { session, events, until } = start('inspect the working tree', { onAgentInputConsumed: ids => consumed.push([...ids]) }, { HSQ_MOCK_CODEX_NO_USER_ITEM: '1' });
    await until(() => events.some(e => e.type === 'turn-end'));
    await session.sendAgentMessage([{ type: 'text', text: 'mock:agent-echo idle start' }], ['in-idle']);
    await until(() => events.filter(e => e.type === 'turn-end').length === 2);
    expect(consumed).toEqual([['in-idle']]);
    expect(events.filter(e => e.type === 'turn-end')[1]).toEqual({ type: 'turn-end' });
    session.end(); await session.result;
  });

  it('reports a turn/start submission unread when its turn fails (#505 review)', async () => {
    const consumed: string[][] = [];
    const { session, events, until } = start('inspect the working tree', { onAgentInputConsumed: ids => consumed.push([...ids]) }, { HSQ_MOCK_CODEX_NO_USER_ITEM: '1' });
    await until(() => events.some(e => e.type === 'turn-end'));
    await session.sendAgentMessage([{ type: 'text', text: 'mock:provider-error after guidance' }], ['in-failed']);
    await until(() => events.filter(e => e.type === 'turn-end').length === 2);
    expect(consumed).toEqual([]);
    expect(events.filter(e => e.type === 'turn-end')[1]).toEqual({ type: 'turn-end', unconsumedInputIds: ['in-failed'] });
    session.end(); await session.result.catch(() => undefined);
  });

  it('rejects a steer whose transport closed unanswered, without retrying it as turn/start (#505 review)', async () => {
    const { session, events, requests, until } = start('mock:steer-tool', {}, { HSQ_MOCK_CODEX_EXIT_ON_STEER: '1' });
    await until(() => events.some(e => e.type === 'tool-call'));
    const ack = session.sendAgentMessage([{ type: 'text', text: 'ambiguous' }], ['in-ambiguous']);
    expect(ack).not.toBe(false);
    await expect(ack).rejects.toThrow();
    const methods = requests().map(r => r.method).filter(m => m === 'turn/steer' || m === 'turn/start');
    expect(methods).toEqual(['turn/start', 'turn/steer']); // the opening turn, then the unanswered steer only
    await session.result.catch(() => undefined);
  });

  it('keeps a human prompt ahead of agent input submitted right behind it (#505 local review)', async () => {
    let hints = 0;
    const { session, events, requests, until } = start('inspect the working tree', { onAgentInputReady: () => { hints += 1; } });
    await until(() => events.some(e => e.type === 'turn-end'));
    const before = hints;
    expect(session.sendMessage([{ type: 'text', text: 'mock:agent-echo human answer' }])).toBe(true);
    // The human prompt is not on the wire yet: agent input must wait for it.
    expect(session.sendAgentMessage([{ type: 'text', text: 'mock:agent-echo agent batch' }], ['batch-2'])).toBe(false);
    await until(() => hints > before);
    const ack = session.sendAgentMessage([{ type: 'text', text: 'mock:agent-echo agent batch' }], ['batch-2']);
    expect(ack).not.toBe(false);
    await ack;
    const texts = requests().filter(r => r.method === 'turn/start' || r.method === 'turn/steer')
      .map(r => JSON.stringify(r.params?.input ?? '')).slice(1);
    expect(texts.findIndex(t => t.includes('human answer'))).toBeLessThan(texts.findIndex(t => t.includes('agent batch')));
    session.end(); await session.result;
  });

  it('credits a turn/start submission whose response arrives after its turn completed (#505 review)', async () => {
    const consumed: string[][] = [];
    const { session, events, until } = start('inspect the working tree', { onAgentInputConsumed: ids => consumed.push([...ids]) },
      { HSQ_MOCK_CODEX_NO_USER_ITEM: '1', HSQ_MOCK_CODEX_LATE_START_ACK: '1' });
    await until(() => events.some(e => e.type === 'turn-end'));
    await session.sendAgentMessage([{ type: 'text', text: 'mock:agent-echo idle start' }], ['late-ack']);
    await until(() => events.filter(e => e.type === 'turn-end').length === 2);
    await until(() => consumed.length > 0);
    expect(consumed).toEqual([['late-ack']]);
    expect(events.some(e => e.type === 'input-unconsumed' || (e.type === 'turn-end' && !!e.unconsumedInputIds))).toBe(false);
    session.end(); await session.result;
  });
});

describe('codex native skill admission', () => {
  const trigger = [{ type: 'skill' as const, id: 'probe-project', path: '/probe/SKILL.md', args: 'skill argument' }];
  it('refuses a skill on an active turn without sending turn/steer or turn/start', async () => {
    const { session, events, requests, until } = start('mock:steer-tool');
    try {
      await until(() => events.some(event => event.type === 'tool-call'));
      expect(session.sendMessage(trigger)).toBe(false);
      expect(session.sendAgentMessage(trigger)).toBe(false);
      // The calls refuse synchronously; no async submission is scheduled.
      expect(requests().filter(row => row.method === 'turn/start')).toHaveLength(1);
      expect(requests().some(row => row.method === 'turn/steer')).toBe(false);
    } finally { session.end(); await session.result; }
  });
  it.each(['plain', 'skill'] as const)('refuses a second skill while an idle %s start is pending', async first => {
    const { session, events, requests, until } = start('inspect the tree');
    try {
      await until(() => events.some(event => event.type === 'turn-end'));
      expect(session.sendMessage(first === 'skill' ? trigger : [{ type: 'text', text: 'next prompt' }])).toBe(true);
      expect(session.sendMessage(trigger)).toBe(false);
      expect(session.sendAgentMessage(trigger)).toBe(false);
      await until(() => events.filter(event => event.type === 'turn-end').length === 2);
      expect(requests().filter(row => row.method === 'turn/start')).toHaveLength(2);
      expect(requests().some(row => row.method === 'turn/steer')).toBe(false);
    } finally { session.end(); await session.result; }
  });
});
