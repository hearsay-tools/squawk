import { beforeEach, expect, it, vi } from 'vitest';
import { ScriptedGithubCiClient } from './github-client.testkit.ts';

const child = vi.hoisted(() => ({ spawn: vi.fn() }));
vi.mock('node:child_process', async original => ({ ...await original<typeof import('node:child_process')>(), spawn: child.spawn }));

const pr = { prUrl: 'https://github.com/org/repo/pull/12', repository: 'org/repo', prNumber: 12, headSha: 'a'.repeat(40) };
const signal = () => new AbortController().signal;

beforeEach(() => { child.spawn.mockReset(); });

it('fails an unscripted read with the gh arguments and spawns no process', async () => {
  await expect(new ScriptedGithubCiClient().requiredContexts(pr, signal())).rejects.toThrow(/^unscripted gh call: api graphql .*RequiredStatusChecksParameters/s);
  expect(child.spawn).not.toHaveBeenCalled();
});

it('hands the gh arguments to reply and returns its answer through the client parsing', async () => {
  const reply = vi.fn(() => ({ code: 0, stdout: JSON.stringify({ total_count: 0, workflow_runs: [] }), stderr: '' }));
  const runs = await new ScriptedGithubCiClient({ reply }).workflowRuns(pr, signal());
  expect(runs).toMatchObject({ active: false });
  expect(reply).toHaveBeenCalledTimes(1);
  expect(reply.mock.calls[0]).toEqual([expect.arrayContaining(['api']), expect.any(AbortSignal)]);
  expect(child.spawn).not.toHaveBeenCalled();
});

it('fails an unscripted checks watch and spawns no process', async () => {
  await expect(new ScriptedGithubCiClient().watchChecks(pr, signal())).rejects.toThrow(/^unscripted gh call: pr checks 12 .*--watch/);
  expect(child.spawn).not.toHaveBeenCalled();
});

it('hands the watch arguments to reply', async () => {
  const reply = vi.fn((_args: string[]) => ({ code: 0, stdout: '', stderr: '' }));
  await new ScriptedGithubCiClient({ reply }).watchChecks(pr, signal());
  expect(reply.mock.calls[0]?.[0]).toEqual(expect.arrayContaining(['pr', 'checks', '12', '--watch']));
  expect(child.spawn).not.toHaveBeenCalled();
});
