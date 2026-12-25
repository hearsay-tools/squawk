import { existsSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { doneErrorMessage } from '../../ci-wait/errors.ts';
import { formatDoneTool } from '../../ci-wait/tools.ts';
import { SquawkSubagentDone } from './opencode-subagent-done.mjs';
import { OPENCODE_SUBAGENT_DONE_PLUGIN, opencodeSubagentDoneEnv } from './opencode-subagent-done.ts';

const DONE = `squawk_${'0a'.repeat(16)}_squawk_done`;
type Lookup = { data?: { id: string; parentID?: string } | undefined };

async function call(answer: () => Lookup, tool = DONE) {
  const get = vi.fn(async (_options: { path: { id: string }; sessionID: string }) => answer());
  const hooks = await SquawkSubagentDone({ client: { session: { get } } });
  return { get, outcome: hooks['tool.execute.before']({ tool, sessionID: 'caller', callID: 'c1' }) };
}
const child = (): Lookup => ({ data: { id: 'caller', parentID: 'root' } });

describe('opencode-subagent-done plugin (hearsay-tools/squawk#5865)', () => {
  it('refuses a squawk_done from a session that has a parent, with the answer the other runners get', async () => {
    const { get, outcome } = await call(child);
    const answer = formatDoneTool({ ok: false, code: 'native_subagent', message: doneErrorMessage('native_subagent') });
    await expect(outcome).rejects.toThrow(new Error(answer.content[0]!.text));
    expect(get).toHaveBeenCalledWith({ path: { id: 'caller' }, sessionID: 'caller' });
  });

  it.each([
    ['the task\'s own session', () => ({ data: { id: 'caller' } })],
    ['an unknown session', () => ({ data: undefined })],
    ['a session it cannot look up', () => { throw new Error('offline'); }],
  ])('lets a squawk_done from %s through', async (_name, answer: () => Lookup) => {
    await expect((await call(answer)).outcome).resolves.toBeUndefined();
  });

  it.each([DONE.replace('squawk_done', 'squawk_wait'), 'other_squawk_done', 'bash'])('ignores the tool %s', async tool => {
    const { get, outcome } = await call(child, tool);
    await expect(outcome).resolves.toBeUndefined();
    expect(get).not.toHaveBeenCalled();
  });
});

describe('opencodeSubagentDoneEnv', () => {
  const squawkTools = { name: 'squawk_1', command: 'node', args: [] };
  afterEach(() => { vi.unstubAllEnvs(); });

  it('appends the shipped plugin after supplied plugins when the session has Squawk\'s tools', () => {
    expect(existsSync(OPENCODE_SUBAGENT_DONE_PLUGIN)).toBe(true);
    const env = opencodeSubagentDoneEnv({ A: '1', OPENCODE_CONFIG_CONTENT: '{"plugin":["user-plugin"]}' }, { squawkTools })!;
    expect(env.A).toBe('1');
    expect(JSON.parse(env.OPENCODE_CONFIG_CONTENT!)).toEqual({ plugin: ['user-plugin', pathToFileURL(OPENCODE_SUBAGENT_DONE_PLUGIN).href] });
  });

  it('leaves a session without Squawk\'s tools untouched', () => {
    const env = { A: '1' };
    expect(opencodeSubagentDoneEnv(env, {})).toBe(env);
  });
});
