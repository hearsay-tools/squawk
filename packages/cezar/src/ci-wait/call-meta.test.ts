import './tools.testkit.ts';
import '../built-in-wait-kinds.testkit.ts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { SquawkDoneAnswer } from '@open-mercato/cezar-contract/wait-tools';
import type { AgentToolCallMeta } from '../core/agent-runner.ts';
import { decodeCallMeta, encodeCallMeta } from './call-meta.ts';
import { registerRemoteSquawkTools } from './client.ts';
import { CiToolController, type SquawkToolHandlers } from './controller.ts';
import { createCiMcpServer } from './mcp.ts';

const roundTrip = (meta: unknown) => decodeCallMeta(encodeCallMeta(meta));

describe('call metadata header', () => {
  it('keeps the scalars of the metadata and of the objects in it, in header-safe text', () => {
    const header = encodeCallMeta({ text: 'zażółć\r\n', list: [1], nothing: null, inner: { depth: 1, on: true, deeper: { gone: 1 } }, empty: {} });
    expect(header).toMatch(/^[\x21-\x7e]+$/);
    expect(decodeCallMeta(header)).toEqual({ text: 'zażółć\r\n', inner: { depth: 1, on: true } });
  });

  it('drops a long string and keeps the rest', () => {
    expect(roundTrip({ long: 'x'.repeat(257), inner: { long: 'x'.repeat(257), id: 'a' } })).toEqual({ inner: { id: 'a' } });
  });

  it.each([undefined, null, 'text', [], {}, { list: [] }, { agent: undefined }, Object.fromEntries(Array.from({ length: 64 }, (_, index) => [`key${index}`, 'x'.repeat(256)]))])(
    'sends no header for metadata %# that has no usable data or is too large', meta => {
      expect(encodeCallMeta(meta)).toBeUndefined();
    });

  it.each([undefined, '', '%', 'not json', '%5B1%5D', 'null'])('reads %j as no metadata', header => {
    expect(decodeCallMeta(header)).toBeUndefined();
  });
});

// hearsay-tools/squawk#5865: the real adapters and the private socket carry who called to the session.
describe('squawk_done from a native subagent', () => {
  const closers: Array<() => Promise<unknown>> = [];
  afterEach(async () => { vi.unstubAllEnvs(); for (const close of closers.splice(0).reverse()) await close(); });

  const accepted: SquawkDoneAnswer = { ok: true, finishes: 'at_turn_end', completes: 'task', open_waits: [] };
  const refused: SquawkDoneAnswer = { ok: false, code: 'native_subagent', message: 'refused' };

  async function session() {
    const unexpected = async () => { throw new Error('unexpected call'); };
    const finishTurn = vi.fn<SquawkToolHandlers['finishTurn']>(async () => accepted);
    const refuseSubagentDone = vi.fn((meta: AgentToolCallMeta) => meta.child ? refused : undefined);
    const owner = await CiToolController.start();
    closers.push(() => owner.close());
    const { env } = owner.provision({ registerWait: unexpected, ask: unexpected, cancelWait: unexpected, finishTurn, refuseSubagentDone });
    return { env, finishTurn, refuseSubagentDone };
  }

  it('is refused over MCP before the session handler, and its hint does not ask for another call', async () => {
    const { env, finishTurn, refuseSubagentDone } = await session();
    const server = await createCiMcpServer(env);
    const client = new Client({ name: 'subagent-test', version: '1' });
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
    closers.push(() => server.close(), () => client.close());
    const call = async (_meta?: Record<string, unknown>) => {
      const answer = await client.callTool({ name: 'squawk_done', arguments: {}, ...(_meta ? { _meta } : {}) });
      const [json, hint] = (answer.content as { text: string }[])[0]!.text.split('\n');
      return { answer: JSON.parse(json!) as unknown, hint, isError: answer.isError };
    };
    for (let attempt = 0; attempt < 2; attempt++) {
      expect(await call({ child: 'yes' })).toEqual({ answer: refused, isError: true, hint: 'Not finished. Do not call squawk_done again; end with your result as your final message.' });
    }
    expect(finishTurn).not.toHaveBeenCalled();
    expect((await call({ thread: { id: 'own' } })).answer).toEqual(accepted);
    expect(refuseSubagentDone).toHaveBeenLastCalledWith({ thread: { id: 'own' } });
    expect((await call()).answer).toEqual(accepted);
    expect(finishTurn).toHaveBeenCalledTimes(2);
  });

  it('gets the calling agent from an extension context, and nothing from a context without one', async () => {
    const { env, finishTurn, refuseSubagentDone } = await session();
    for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
    const tools: Parameters<Parameters<typeof registerRemoteSquawkTools>[0]['registerTool']>[0][] = [];
    await registerRemoteSquawkTools({ registerTool: tool => { tools.push(tool); } });
    const done = tools.find(tool => tool.name === 'squawk_done')!;
    await done.execute('call-1', {}, undefined, undefined, { agent: { kind: 'sub', depth: 1, parentId: 'Main' } });
    expect(refuseSubagentDone.mock.calls).toEqual([[{ agent: { kind: 'sub', depth: 1, parentId: 'Main' } }]]);
    finishTurn.mockClear();
    await done.execute('call-2', {}, undefined, undefined, {});
    expect(finishTurn).toHaveBeenCalledOnce();
    await done.execute('call-3', {});
    expect(finishTurn).toHaveBeenCalledTimes(2);
    expect(refuseSubagentDone).toHaveBeenCalledOnce();
  });
});
