import { access, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { AgentEvent, AgentRunSpec } from '../agent-runner.ts';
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
  const events: AgentEvent[] = [];
  const run = (spec: Partial<AgentRunSpec> = {}, launch: Partial<AcpAgent['launch']> = {}) => new AcpAgentSession({ ...agent, launch: { ...agent.launch, ...launch } },
    { cwd, toolGrant: { kind: 'unset' }, userPrompt: 'inspect the tree', ...spec }, event => events.push(event), { autoEndAfterFirstTurn: true });
  const frames = async (method: string) => (await readFile(wire, 'utf8')).trim().split('\n').map(line => JSON.parse(line)).filter(frame => frame.method === method).map(frame => frame.params);
  return { agent, cwd, temp, openings, events, run, frames };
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
});
