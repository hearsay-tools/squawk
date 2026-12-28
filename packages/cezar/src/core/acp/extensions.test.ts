import { readFileSync } from 'node:fs';
import { PassThrough } from 'node:stream';
import { expect, it } from 'vitest';
import type { UiEvent } from '../ui-events.ts';
import type { AcpHooks } from './protocol.ts';
import { AcpSession } from './session.ts';
import { acpToolPolicy } from './tool-policy.ts';

function recorded(name: string) {
  const file = new URL(`../../../../../docs/runners/devin-fixtures/${name}.ndjson`, import.meta.url);
  return readFileSync(file, 'utf8').trim().split('\n').map(line => JSON.parse(line).frame);
}

async function wire(hooks: AcpHooks, sessionId = 's') {
  const input = new PassThrough();
  const output = new PassThrough();
  const ui: UiEvent[] = [];
  const frames: Record<string, unknown>[] = [];
  const send = (frame: object) => output.write(`${JSON.stringify({ jsonrpc: '2.0', ...frame })}\n`);
  input.on('data', chunk => {
    const frame = JSON.parse(String(chunk));
    frames.push(frame);
    if (frame.method === 'initialize') send({ id: frame.id, result: { protocolVersion: 1 } });
    if (frame.method === 'session/new') send({ id: frame.id, result: { sessionId } });
    if (frame.method === 'session/set_mode' || frame.method === 'sync') send({ id: frame.id, result: {} });
  });
  const session = new AcpSession({ input, output }, { backend: 'test', clientInfo: { name: 'test', version: '1' }, hooks, uiEvent: e => ui.push(e) });
  await session.initialize(); await session.open({ cwd: '/work' });
  const prompt = session.prompt([]);
  const done = async () => {
    send({ id: frames.find(frame => frame.method === 'session/prompt')?.id, result: { stopReason: 'end_turn' } });
    await prompt;
    output.end(); await session.transport.completion;
  };
  // The sync response follows every frame the peer sent before it.
  const sync = () => session.transport.request('sync', {});
  return { session, frames, send, ui, done, output, prompt, sync };
}

const form: AcpHooks = {
  clientCapabilities: { _meta: { nested: true }, fs: { writeTextFile: true } },
  elicitationAsk: params => ({
    questions: [{ header: 'Color', question: String(params.message) }],
    answer(value) {
      if (value !== 'Red') throw new Error('Unsupported choice');
      return { action: 'accept', content: { q0: value } };
    },
  }),
};

it('answers the recorded form, cancels unsupported answers and releases concurrent questions on Stop', async () => {
  const ask = recorded('question').find(frame => frame.method === 'elicitation/create');
  const { session, frames, send, ui, done, sync } = await wire(form, ask.params.sessionId);
  expect(frames[0]?.params).toMatchObject({ clientCapabilities: { _meta: { nested: true }, elicitation: { form: {} }, fs: { readTextFile: false, writeTextFile: false } } });
  for (const id of ['first', 'second', 'third']) send({ ...ask, id });
  const questions = () => ui.filter(e => e.type === 'ask.requested');
  await sync();
  expect(questions()).toHaveLength(3);
  const ids = questions().map(e => e.requestId);
  expect(session.respondPermission(ids[0]!, 'allow')).toBe(false);
  expect(session.respondAsk(ids[0]!, 'Red')).toBe(true);
  session.respondAsk(ids[1]!, 'invalid');
  session.cancel();
  expect(session.respondAsk(ids[2]!, 'Red')).toBe(false);
  await done();
  expect(frames.find(f => f.id === 'first')?.result).toEqual({ action: 'accept', content: { q0: 'Red' } });
  for (const id of ['second', 'third']) expect(frames.find(f => f.id === id)?.result).toEqual({ action: 'cancel' });
});

it('checks session and form support and sends mode changes to the open session', async () => {
  const { session, frames, send, done } = await wire(form);
  send({ method: 'elicitation/create', id: 'foreign', params: { sessionId: 'other', mode: 'form', message: 'Color?', requestedSchema: {} } });
  send({ method: 'elicitation/create', id: 'invalid', params: null });
  await session.setMode('ask');
  await done();
  for (const id of ['foreign', 'invalid']) expect(frames.find(f => f.id === id)?.error).toMatchObject({ code: -32602 });
  expect(frames.find(f => f.method === 'session/set_mode')?.params).toEqual({ sessionId: 's', modeId: 'ask' });
});

it('rejects unsolicited forms without opt-in and clears pending forms on disconnect', async () => {
  const ask = recorded('question').find(frame => frame.method === 'elicitation/create');
  const peer = await wire({});
  peer.send(ask); await peer.done();
  expect(peer.frames.find(f => f.id === ask.id)?.error).toMatchObject({ code: -32601 });
  const { session, send, prompt, output, sync } = await wire(form, ask.params.sessionId);
  send(ask);
  await sync();
  expect(session.hasPendingPermission).toBe(true);
  output.end(); await expect(prompt).rejects.toThrow();
  await session.transport.completion;
  expect(session.hasPendingPermission).toBe(false);
});

it('checks recorded caller metadata before trusting a tool, even when filtered out of the transcript', async () => {
  const frames = recorded('subagent-foreground');
  const permission = frames.filter(f => f.method === 'session/request_permission').at(-1);
  const id = permission.params.toolCall.toolCallId;
  const call = frames.find(f => f.params?.update?.toolCallId === id);
  const policy = acpToolPolicy({ nativeName: () => '', tool: () => ({}), mcpTool: () => ({ server: 'squawk', tool: 'probe_ping' }) });
  const peer = await wire({
    filterUpdate: () => false,
    allowToolCall: tool => !Object.hasOwn(tool._meta as object, 'cognition.ai/subagent_context'),
    permissionPolicy: request => policy({ kind: 'unset' }, request, false, ['squawk_probe_ping']),
  }, permission.params.sessionId);
  const root = { ...call.params.update, toolCallId: 'root', _meta: {} };
  const update = (item: object) => peer.send({ method: 'session/update', params: { sessionId: permission.params.sessionId, update: item } });
  const ask = (key: string, toolCallId: string) => peer.send({ ...permission, id: key, params: { ...permission.params, toolCall: { toolCallId } } });
  ask('missing', id);
  peer.send(call); ask('child', id);
  update(root); ask('parent', 'root');
  update({ ...root, toolCallId: 'duplicate' }); update({ ...root, toolCallId: 'duplicate' }); ask('ambiguous', 'duplicate');
  update({ ...root, toolCallId: 'ended' }); update({ sessionUpdate: 'tool_call_update', toolCallId: 'ended', status: 'completed' }); ask('late', 'ended');
  await peer.done();
  for (const key of ['missing', 'child', 'ambiguous', 'late']) expect(peer.frames.find(f => f.id === key)?.result).toEqual({ outcome: { outcome: 'cancelled' } });
  expect(peer.frames.find(f => f.id === 'parent')?.result).toMatchObject({ outcome: { optionId: 'allow_once' } });
});

it('checks shell prefixes on original arguments and cancels conflicting requests', async () => {
  const policy = acpToolPolicy({ nativeName: () => 'exec', tool: call => ({ name: 'Bash', input: call.rawInput }), mcpTool: () => undefined });
  const peer = await wire({
    allowToolCall: () => true,
    permissionPolicy: request => policy({ kind: 'explicit', tools: ['Bash'], bashAllowlist: ['git status'] }, request),
  });
  const permission = recorded('prompt-command').find(f => f.method === 'session/request_permission');
  for (const [id, command] of [['safe', 'git status -s'], ['unsafe', 'git statusx'], ['changed', 'git status'], ['progress', 'git status']] as const) {
    const update = { sessionUpdate: 'tool_call', toolCallId: id, rawInput: { command } };
    peer.send({ method: 'session/update', params: { sessionId: 's', update } });
    if (id === 'progress') peer.send({ method: 'session/update', params: { sessionId: 's', update: {
      ...update, sessionUpdate: 'tool_call_update', rawInput: { command: 'other' },
    } } });
    const toolCall = { toolCallId: id, ...(id === 'changed' ? { rawInput: { command: 'other' } } : {}) };
    peer.send({ ...permission, id, params: { ...permission.params, sessionId: 's', toolCall } });
  }
  await peer.done();
  const result = (id: string) => peer.frames.find(frame => frame.id === id)?.result;
  expect(result('safe')).toMatchObject({ outcome: { optionId: 'allow_once' } });
  expect(result('unsafe')).toMatchObject({ outcome: { optionId: 'reject_once' } });
  expect(result('progress')).toEqual({ outcome: { outcome: 'cancelled' } });
  expect(result('changed')).toEqual({ outcome: { outcome: 'cancelled' } });
});

it('only ends live background work on its own notification and releases pending questions', async () => {
  const { session, frames, send, prompt, output, ui, sync } = await wire({ ...form, notification: method => method === '_end' });
  send({ method: '_end', params: { sessionId: 's' } });
  send({ id: frames.find(frame => frame.method === 'session/prompt')?.id, result: { stopReason: 'end_turn' } });
  await prompt;
  send({ method: 'session/update', params: { sessionId: 's', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'background' } } } });
  const ask = recorded('question').find(frame => frame.method === 'elicitation/create');
  send({ ...ask, params: { ...ask.params, sessionId: 's' } });
  send({ method: '_end', params: { sessionId: 'other' } });
  await sync();
  expect(session.hasPendingPermission).toBe(true);
  send({ method: '_end', params: { sessionId: 's' } });
  await sync();
  expect(frames.find(frame => frame.id === ask.id)?.result).toEqual({ action: 'cancel' });
  expect(ui.filter(event => event.type === 'turn.completed')).toHaveLength(2);
  output.end(); await session.transport.completion;
});

it('closes a running background tool as cancelled when the stop notification arrives', async () => {
  const { session, frames, send, prompt, output, ui, sync } = await wire({ notification: method => method === '_end' });
  send({ id: frames.find(frame => frame.method === 'session/prompt')?.id, result: { stopReason: 'end_turn' } });
  await prompt;
  const update = { sessionUpdate: 'tool_call', toolCallId: 'bg', title: 'run', status: 'in_progress' };
  send({ method: 'session/update', params: { sessionId: 's', update } });
  await sync();
  session.cancel();
  send({ method: '_end', params: { sessionId: 's' } });
  await sync();
  output.end(); await session.transport.completion;
  expect(ui.slice(-2)).toMatchObject([
    // oxlint-disable-next-line cez/test-enum-literal -- UI tool status is independent of run status.
    { type: 'item.completed', item: { id: 'bg', status: 'failed', output: 'Cancelled' } },
    { type: 'turn.completed', stopReason: 'cancelled' },
  ]);
});
