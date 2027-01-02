import '../features/pull-requests/boot.testkit.ts';
import '../features/conversations/boot.testkit.ts';
import '../features/workers/task-spawn.testkit.ts';
import '../features/automations/agent-tools.testkit.ts';
import '../features/preview/agent-tools.testkit.ts';
import './tools.testkit.ts';
import '../built-in-wait-kinds.testkit.ts';
import { describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createCiMcpServer } from './mcp.ts';
import { squawkTools } from './tools.ts';

async function connect(env: NodeJS.ProcessEnv) {
  const server = await createCiMcpServer(env);
  const client = new Client({ name: 'instructions-test', version: '1' });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
  return { client, close: async () => { await client.close(); await server.close(); } };
}

// A trigger line names a situation, never the schema. Exceptions: research task 77dfb5c4 tested
// the squawk_ask trigger that names its context field (hearsay-tools/cezarion#1458), and squawk_wait's
// `for` parameter shares the ordinary English preposition ("waiting on CI for a PR"), as
// squawk_report's `next` shares the word of "next week" in the schedule tool's line, and the
// history tools' `after` the preposition of "after it answers" in the squawk_wait line.
function expectNoSchemaKeyIn(instructions: string, env: NodeJS.ProcessEnv) {
  for (const { definition } of squawkTools(env)) {
    const keys = Object.keys(definition.inputSchema.properties ?? {})
      .filter(key => !((definition.name === 'squawk_ask' || definition.name === 'squawk_action') && key === 'context') && !(definition.name === 'squawk_wait' && key === 'for')
        && !(definition.name === 'squawk_report' && key === 'next') && !(/_history_(?:search|read)$/.test(definition.name) && key === 'after'));
    for (const key of keys) expect(instructions).not.toMatch(new RegExp(`\\b${key}\\b`));
  }
}

// #497: tools reach a deferred-tool harness as bare names, so the initialize
// instructions are the only text an agent sees before it spends a ToolSearch.
describe('squawk-session MCP server instructions', () => {
  it('returns an introduction and one trigger line per listed tool on initialize', async () => {
    const { client, close } = await connect({ HSQ_PREVIEW: '1' });
    try {
      expect(client.getServerVersion()?.name).toBe('squawk-session');
      const instructions = client.getInstructions();
      expect(instructions).toBeTypeOf('string');
      const [intro, ...lines] = instructions!.split('\n').filter(Boolean);
      expect(intro).toContain('Squawk');
      const { tools } = await client.listTools();
      expect(lines).toHaveLength(tools.length);
      for (const tool of tools) expect(lines.some(line => line.startsWith(`- ${tool.name}:`))).toBe(true);
      expect(lines.find(line => line.startsWith('- squawk_wait:'))).toMatch(/waiting on CI for a PR/);
      expect(lines.find(line => line.startsWith('- squawk_ask:'))).toMatch(/user decision or missing input; provide the full draft/);
      expectNoSchemaKeyIn(instructions!, { HSQ_PREVIEW: '1' });
    } finally { await close(); }
  });

  // #781, hearsay-tools/squawk#5312: the preview tools are listed unless the session's Preview is off.
  it.each([
    [{}, true], [{ HSQ_PREVIEW: '1' }, true], [{ HSQ_PREVIEW: '1' }, true],
    [{ HSQ_PREVIEW: '0' }, false], [{ HSQ_PREVIEW: '0' }, false], [{ HSQ_PREVIEW: '0' }, false],
    [{ HSQ_PREVIEW: '1' }, true], [{ HSQ_PREVIEW: '' }, false], [{ HSQ_PREVIEW: ' 1' }, false], [{ HSQ_PREVIEW: 'true' }, false],
  ] as const)('lists squawk_preview_serve with its trigger line for %j: %s', async (env, listed) => {
    const session = await connect({ ...env, HSQ_AUTOMATIONS: '0' });
    try {
      const preview = listed ? ['squawk_preview_serve', 'squawk_preview_stop'] : [];
      expect((await session.client.listTools()).tools.map(tool => tool.name)).toEqual(['squawk_wait', 'squawk_ask', 'squawk_cancel_wait', 'squawk_done', 'squawk_action', 'squawk_report', 'squawk_history_search', 'squawk_history_read', ...preview]);
      const instructions = session.client.getInstructions()!;
      expect(instructions).toContain('- squawk_wait: load when you are waiting on CI for a PR or on a background job you started, or want to re-check something later; end your turn after it answers.');
      if (listed) expect(instructions).toContain('- squawk_preview_serve: load when you have started, or are about to start, a web server the user should click through.');
      else expect(instructions).not.toContain('squawk_preview_serve');
    } finally { await session.close(); }
  });

  // hearsay-tools/squawk#5312: calls, not only lists. Off, the tools are unknown to the session; on,
  // the call goes to the session's controller (none here, so the typed unavailable answer).
  it.each([
    [{ HSQ_PREVIEW: '0' }, undefined], [{ HSQ_PREVIEW: '' }, undefined], [{}, 'unavailable'], [{ HSQ_PREVIEW: '1' }, 'unavailable'],
  ] as const)('calls squawk_preview_serve and squawk_preview_stop for %j: %s', async (env, code) => {
    const session = await connect({ ...env, HSQ_AUTOMATIONS: '0' });
    try {
      for (const [name, args] of [['squawk_preview_serve', { command: 'vite', port: 5173 }], ['squawk_preview_stop', { port: 5173 }]] as const) {
        const result = await session.client.callTool({ name, arguments: args });
        const text = (result.content as Array<{ text: string }>)[0]!.text;
        if (code === undefined) expect(result, name).toEqual({ isError: true, content: [{ type: 'text', text: 'Unknown tool' }] });
        else expect(JSON.parse(text.split('\n')[0]!), name).toMatchObject({ ok: false, code });
      }
    } finally { await session.close(); }
  });

  it('with no feature tool registered, lists only the core tools and calls a Preview tool as unknown', async () => {
    vi.resetModules();
    await import('../built-in-wait-kinds.testkit.ts');
    const { registerBuiltInTools, sealBuiltInTools } = await import('../built-in-tools.ts');
    registerBuiltInTools();
    sealBuiltInTools();
    const fresh = await import('./mcp.ts');
    const server = await fresh.createCiMcpServer({ HSQ_PREVIEW: '1' });
    const client = new Client({ name: 'empty-registry', version: '1' });
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
    try {
      expect((await client.listTools()).tools.map(tool => tool.name)).toEqual(['squawk_wait', 'squawk_ask', 'squawk_cancel_wait', 'squawk_done', 'squawk_action', 'squawk_report', 'squawk_history_search', 'squawk_history_read']);
      expect(await client.callTool({ name: 'squawk_preview_serve', arguments: { command: 'vite', port: 5173 } })).toEqual({ isError: true, content: [{ type: 'text', text: 'Unknown tool' }] });
    } finally { await client.close(); await server.close(); }
  });

  it('lists the optional report stage and explains its four values', async () => {
    const { client, close } = await connect({});
    try {
      const report = (await client.listTools()).tools.find(tool => tool.name === 'squawk_report')!;
      expect(report.inputSchema.required).not.toContain('stage');
      expect(report.inputSchema.properties?.stage).toMatchObject({
        enum: ['plan', 'build', 'verify', 'deliver'], description: expect.stringMatching(/Optional.*plan.*build.*verify.*deliver/),
      });
    } finally { await close(); }
  });

  // hearsay-tools/squawk#4808: kind "task" moved to task_wait; squawk_wait advertises request fields with their bounds.
  it('lists the request fields of squawk_wait with their bounds and omits task fields', async () => {
    const { client, close } = await connect({});
    try {
      const wait = (await client.listTools()).tools.find(tool => tool.name === 'squawk_wait')!;
      const properties = wait.inputSchema.properties as Record<string, any>;
      expect(properties.kind.enum).toEqual(['pr', 'request', 'timer', 'process']);
      expect(properties.worker_ids).toBeUndefined();
      expect(properties.peer_ids).toBeUndefined();
      expect(properties.ids).toBeUndefined();
      expect(properties.for).toBeUndefined();
      expect(properties.request_ids).toMatchObject({ type: 'array', minItems: 1, maxItems: 32 });
      expect(properties.request_ids.description).toMatch(/^kind "request":/);
      expect(properties.mode.enum).toEqual(['one', 'any', 'all']);
      expect(properties.timeout_seconds.description).toMatch(/kind "request": 1–7200, default 600/);
      expect(wait.description).not.toMatch(/kind "task"/);
      expect(wait.description).toMatch(/task_wait/);
      expect((await client.listTools()).tools.find(tool => tool.name === 'squawk_cancel_wait')!.description).toMatch(/task/);
    } finally { await close(); }
  });

  it.each([undefined, '', '1', 'true', 'false'])('lists schedule tools by default: %j', async (value) => {
    const on = await connect(value === undefined ? {} : { HSQ_AUTOMATIONS: value });
    try {
      expect((await on.client.listTools()).tools.map(tool => tool.name)).toEqual(['squawk_wait', 'squawk_ask', 'squawk_cancel_wait', 'squawk_done', 'squawk_action', 'squawk_report', 'squawk_history_search', 'squawk_history_read', 'squawk_preview_serve', 'squawk_preview_stop', 'squawk_schedule_task', 'squawk_automation', 'squawk_scheduled_tasks']);
    } finally { await on.close(); }
  });

  it('hides schedule tools only with HSQ_AUTOMATIONS=0', async () => {
    const off = await connect({ HSQ_AUTOMATIONS: '0' });
    try {
      expect((await off.client.listTools()).tools.map(tool => tool.name)).not.toContain('squawk_schedule_task');
      expect(off.client.getInstructions()).not.toContain('squawk_scheduled_tasks');
    } finally { await off.close(); }
  });

  it('server instructions carry one trigger line per schedule tool', async () => {
    const env = { HSQ_AUTOMATIONS: '1', HSQ_PREVIEW: '1' };
    const { client, close } = await connect(env);
    try {
      const instructions = client.getInstructions()!;
      expect(instructions).toContain('- squawk_schedule_task: load when work should start later as a new task (in an hour, tomorrow, next week) instead of keeping this session waiting.');
      expect(instructions).toContain('- squawk_scheduled_tasks: load when you need to list, change, pause, resume or cancel a one-time scheduled task.');
      expectNoSchemaKeyIn(instructions, env);
    } finally { await close(); }
  });

  it('tells the agent to pin the port and that Squawk starts the command', () => {
    const preview = squawkTools({ HSQ_PREVIEW: '1' }).find(tool => tool.definition.name === 'squawk_preview_serve')!;
    expect(preview.definition.description).toContain('pin the port (`vite --strictPort`, `next dev -p`)');
    expect(preview.definition.description).toContain(`Squawk starts the command itself when the user opens the preview`);
  });

  it('lists session task_* tools with project omitted only when task credentials are present', async () => {
    const credEnv = {
      HSQ_AUTOMATIONS: '0',
      HSQ_DELEGATION_URL: 'http://127.0.0.1:43210/api/v1/delegation',
      HSQ_DELEGATION_TOKEN: 'a'.repeat(43),
    };
    const on = await connect(credEnv);
    try {
      const { tools } = await on.client.listTools();
      const names = tools.map(tool => tool.name);
      expect(names).toEqual([
        'squawk_wait',
        'squawk_ask',
        'squawk_cancel_wait',
        'squawk_done',
        'squawk_action',
        'squawk_report',
        'squawk_history_search',
        'squawk_history_read',
        'squawk_preview_serve',
        'squawk_preview_stop',
        'task_wait',
        'task_status',
        'task_history_search',
        'task_history_read',
        'task_diff',
        'task_result',
        'task_send',
        'task_stop',
        'task_remove',
        'task_list',
        'task_start',
      ]);
      for (const name of ['project_list', 'task_finish', 'task_archive']) {
        expect(names).not.toContain(name);
      }
      for (const tool of tools.filter(entry => entry.name.startsWith('task_'))) {
        expect((tool.inputSchema.properties as Record<string, unknown>).project).toBeUndefined();
      }
      const instructions = on.client.getInstructions()!;
      for (const tool of tools.filter(entry => entry.name.startsWith('task_'))) {
        const line = instructions.split('\n').find(entry => entry.startsWith(`- ${tool.name}:`));
        expect(line, tool.name).toBeDefined();
        for (const key of Object.keys((tool.inputSchema.properties ?? {}) as Record<string, unknown>)) {
          if (key === 'task' || key === 'for') continue;
          expect(line, `${tool.name} trigger must not name schema key ${key}`).not.toMatch(new RegExp(`\\b${key}\\b`));
        }
      }
    } finally { await on.close(); }

    const off = await connect({ HSQ_AUTOMATIONS: '0' });
    try {
      const names = (await off.client.listTools()).tools.map(tool => tool.name);
      expect(names).toEqual(['squawk_wait', 'squawk_ask', 'squawk_cancel_wait', 'squawk_done', 'squawk_action', 'squawk_report', 'squawk_history_search', 'squawk_history_read', 'squawk_preview_serve', 'squawk_preview_stop']);
    } finally { await off.close(); }
  });

  it('returns Unknown tool with isError: true for every removed cezar_* tool name', async () => {
    const { client, close } = await connect({ HSQ_PREVIEW: '1', HSQ_AUTOMATIONS: '1' });
    try {
      for (const removed of [
        'cezar_wait', 'cezar_ask', 'cezar_cancel_wait', 'cezar_done',
        'cezar_preview_serve', 'cezar_preview_stop',
        'cezar_schedule_task', 'cezar_scheduled_tasks', 'cezar_automation',
      ]) {
        const result = await client.callTool({ name: removed, arguments: {} });
        expect(result, removed).toEqual({ isError: true, content: [{ type: 'text', text: 'Unknown tool' }] });
      }
    } finally { await close(); }
  });
});
