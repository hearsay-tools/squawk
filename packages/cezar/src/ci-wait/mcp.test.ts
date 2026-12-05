import '../features/automations/agent-tools.testkit.ts';
import './tools.testkit.ts';
import '../built-in-wait-kinds.testkit.ts';
import { describe, expect, it } from 'vitest';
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
// `for` parameter shares the ordinary English preposition ("waiting on CI for a PR").
function expectNoSchemaKeyIn(instructions: string, env: NodeJS.ProcessEnv) {
  for (const { definition } of squawkTools(env)) {
    const keys = Object.keys(definition.inputSchema.properties ?? {})
      .filter(key => !(definition.name === 'squawk_ask' && key === 'context') && !(definition.name === 'squawk_wait' && key === 'for'));
    for (const key of keys) expect(instructions).not.toMatch(new RegExp(`\\b${key}\\b`));
  }
}

// #497: tools reach a deferred-tool harness as bare names, so the initialize
// instructions are the only text an agent sees before it spends a ToolSearch.
describe('squawk-session MCP server instructions', () => {
  it('returns an introduction and one trigger line per listed tool on initialize', async () => {
    const { client, close } = await connect({ CEZ_PREVIEW: '1' });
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
      expectNoSchemaKeyIn(instructions!, { CEZ_PREVIEW: '1' });
    } finally { await close(); }
  });

  // #781: the preview tool is listed only under the exact opt-in.
  it('lists squawk_preview_serve with its trigger line only when CEZ_PREVIEW=1', async () => {
    const on = await connect({ CEZ_PREVIEW: '1', CEZ_AUTOMATIONS: '0' });
    try {
      expect((await on.client.listTools()).tools.map(tool => tool.name)).toEqual(['squawk_wait', 'squawk_ask', 'squawk_cancel_wait', 'squawk_done', 'squawk_preview_serve', 'squawk_preview_stop']);
      const instructions = on.client.getInstructions()!;
      expect(instructions).toContain('- squawk_wait: load when you are waiting on CI for a PR or on a background job you started, or want to re-check something later; end your turn after it answers.');
      expect(instructions).toContain('- squawk_preview_serve: load when you have started, or are about to start, a web server the user should click through.');
    } finally { await on.close(); }
    for (const value of [undefined, '0', 'true']) {
      const off = await connect({ CEZ_PREVIEW: value, CEZ_AUTOMATIONS: '0' });
      try {
        expect((await off.client.listTools()).tools.map(tool => tool.name)).toEqual(['squawk_wait', 'squawk_ask', 'squawk_cancel_wait', 'squawk_done']);
        expect(off.client.getInstructions()).not.toContain('squawk_preview_serve');
      } finally { await off.close(); }
    }
  });

  // hearsay-tools/cezarion#1235: the worker kind is advertised through the MCP tool listing, with the contract's bounds.
  it('lists the task and request fields of squawk_wait with their bounds', async () => {
    const { client, close } = await connect({});
    try {
      const wait = (await client.listTools()).tools.find(tool => tool.name === 'squawk_wait')!;
      const properties = wait.inputSchema.properties as Record<string, any>;
      expect(properties.kind.enum).toEqual(['pr', 'task', 'request', 'timer', 'process']);
      expect(properties.worker_ids).toBeUndefined();
      expect(properties.peer_ids).toBeUndefined();
      for (const [key, kind] of [['ids', 'task'], ['request_ids', 'request']]) {
        expect(properties[key!]).toMatchObject({ type: 'array', minItems: 1, maxItems: 32 });
        expect(properties[key!].description).toMatch(new RegExp(`^kind "${kind}":`));
      }
      expect(properties.for).toMatchObject({ type: 'array', minItems: 1, maxItems: 3 });
      expect(properties.mode.enum).toEqual(['one', 'any', 'all']);
      expect(properties.timeout_seconds.description).toMatch(/kind "task" or "request": 1–7200, default 600/);
      expect(wait.description).toMatch(/kind "task"/);
      expect((await client.listTools()).tools.find(tool => tool.name === 'squawk_cancel_wait')!.description).toMatch(/task/);
    } finally { await close(); }
  });

  it.each([undefined, '', '1', 'true', 'false'])('lists schedule tools by default: %j', async (value) => {
    const on = await connect(value === undefined ? {} : { CEZ_AUTOMATIONS: value });
    try {
      expect((await on.client.listTools()).tools.map(tool => tool.name)).toEqual(['squawk_wait', 'squawk_ask', 'squawk_cancel_wait', 'squawk_done', 'squawk_schedule_task', 'squawk_automation', 'squawk_scheduled_tasks']);
    } finally { await on.close(); }
  });

  it('hides schedule tools only with CEZ_AUTOMATIONS=0', async () => {
    const off = await connect({ CEZ_AUTOMATIONS: '0' });
    try {
      expect((await off.client.listTools()).tools.map(tool => tool.name)).not.toContain('squawk_schedule_task');
      expect(off.client.getInstructions()).not.toContain('squawk_scheduled_tasks');
    } finally { await off.close(); }
  });

  it('server instructions carry one trigger line per schedule tool', async () => {
    const env = { CEZ_AUTOMATIONS: '1', CEZ_PREVIEW: '1' };
    const { client, close } = await connect(env);
    try {
      const instructions = client.getInstructions()!;
      expect(instructions).toContain('- squawk_schedule_task: load when work should start later as a new task (in an hour, tomorrow, next week) instead of keeping this session waiting.');
      expect(instructions).toContain('- squawk_scheduled_tasks: load when you need to list, change, pause, resume or cancel a one-time scheduled task.');
      expectNoSchemaKeyIn(instructions, env);
    } finally { await close(); }
  });

  it('tells the agent to pin the port and that Squawk starts the command', () => {
    const preview = squawkTools({ CEZ_PREVIEW: '1' }).find(tool => tool.definition.name === 'squawk_preview_serve')!;
    expect(preview.definition.description).toContain('pin the port (`vite --strictPort`, `next dev -p`)');
    expect(preview.definition.description).toContain(`Squawk starts the command itself when the user opens the preview`);
  });

  it('returns Unknown tool with isError: true for every removed cezar_* tool name', async () => {
    const { client, close } = await connect({ CEZ_PREVIEW: '1', CEZ_AUTOMATIONS: '1' });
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
