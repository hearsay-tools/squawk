import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
const execFileMock = vi.hoisted(() => vi.fn());
vi.mock('node:child_process', async original => ({
  ...await original<typeof import('node:child_process')>(),
  execFile: (...args: unknown[]) => execFileMock(...args),
}));
/** These roots are not checkouts, so the project remote names their repository. */
vi.mock('./project-remote.ts', async (original) => ({
  ...await original<typeof import('./project-remote.ts')>(),
  projectRemote: () => ({ host: 'github.com', owner: 'acme', repo: 'cezarion' }),
}));
import { githubRequestGate } from '../../core/github-request-gate.ts';
import { __clearRepoHandleCacheForTests, createGithubProjectClient, evictGithubProjectCaches } from './github.ts';
import { canonicalRepoRef, forgetRepoHandle, forgettingNameOnMiss, resolveRepoHandle } from './github-repo-handle.ts';
import { hostProject } from './github-project.testkit.ts';
import { githubContext } from './github-cli.ts';

const root = '/renamed-repo';
let clock = Date.parse('2026-12-18T12:00:00Z');
let current = 'acme/squawk';
let calls: string[][];

beforeEach(() => {
  clock += 30 * 60_000;
  vi.useFakeTimers({ now: clock, toFake: ['Date'] });
  vi.stubEnv('HSQ_DRY_RUN', '0');
  __clearRepoHandleCacheForTests();
  evictGithubProjectCaches(hostProject(root));
  githubRequestGate.record(false);
  current = 'acme/squawk';
  calls = [];
  execFileMock.mockReset().mockImplementation((_file, args: string[], _opts, reply) => {
    calls.push(args);
    // `gh repo view <origin>` follows a rename: origin still says acme/cezarion, GitHub answers the
    // new name. Unqualified, gh picks its default repository, here a fork's upstream.
    if (args[0] === 'repo') return reply(null, { stdout: `${args[2] === 'github.com/acme/cezarion' ? current : 'cli/cli'}\n`, stderr: '' });
    if (args[0] === 'pr') {
      return reply(null, { stdout: JSON.stringify({
        number: 42, title: 'Fix', url: 'https://github.com/acme/squawk/pull/42', state: 'OPEN', isDraft: false,
        headRefName: 'fix/x', baseRefName: 'main', headRefOid: 'a'.repeat(40), mergeable: 'MERGEABLE',
        mergeStateStatus: 'CLEAN', reviewDecision: '', statusCheckRollup: [], mergedAt: null,
      }), stderr: '' });
    }
    const path = args[1] ?? '';
    if (path === 'repos/acme/squawk') return reply(null, { stdout: JSON.stringify({ allow_squash_merge: true }), stderr: '' });
    if (path.includes('/rules/branches/')) return reply(null, { stdout: '[[]]', stderr: '' });
    if (path.includes('/branches/')) return reply(null, { stdout: JSON.stringify({ protected: false }), stderr: '' });
    return reply(Object.assign(new Error(`unexpected gh ${args.join(' ')}`), { stderr: 'gh: Not Found (HTTP 404)' }), { stdout: '', stderr: '' });
  });
});
afterEach(() => {
  clock += 30 * 60_000;
  vi.setSystemTime(clock);
  githubRequestGate.record(false);
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe('canonicalRepoRef', () => {
  it('answers the name GitHub reports, the remote without one, and null without a remote', async () => {
    expect(await canonicalRepoRef(hostProject(root), { owner: 'acme', repo: 'cezarion' })).toEqual({ owner: 'acme', repo: 'squawk' });
    expect(await canonicalRepoRef(hostProject(root), null)).toBeNull();
    __clearRepoHandleCacheForTests();
    current = 'not a slug';
    expect(await canonicalRepoRef(hostProject(root), { owner: 'acme', repo: 'cezarion' })).toEqual({ owner: 'acme', repo: 'cezarion' });
  });

  it('asks GitHub about the remote itself, not gh\'s default repository', async () => {
    expect(await canonicalRepoRef(hostProject(root), { owner: 'acme', repo: 'cezarion' })).toEqual({ owner: 'acme', repo: 'squawk' });
    expect(calls).toEqual([['repo', 'view', 'github.com/acme/cezarion', '--json', 'nameWithOwner', '--jq', '.nameWithOwner']]);
    expect(await canonicalRepoRef(hostProject(root), { owner: 'acme', repo: 'other' })).toEqual({ owner: 'cli', repo: 'cli' });
  });

  it('keeps the remote name in dry-run mode without asking gh', async () => {
    vi.stubEnv('HSQ_DRY_RUN', '1');
    expect(await canonicalRepoRef(hostProject(root), { owner: 'acme', repo: 'cezarion' })).toEqual({ owner: 'acme', repo: 'cezarion' });
    expect(calls).toEqual([]);
  });

  it('asks GitHub again after the cached name is forgotten', async () => {
    current = 'acme/cezarion';
    expect(await resolveRepoHandle(hostProject(root))).toEqual({ owner: 'acme', name: 'cezarion' });
    current = 'acme/squawk';
    expect(await resolveRepoHandle(hostProject(root))).toEqual({ owner: 'acme', name: 'cezarion' });
    forgetRepoHandle(hostProject(root));
    expect(await resolveRepoHandle(hostProject(root))).toEqual({ owner: 'acme', name: 'squawk' });
  });

  it('forgets both cached names after a read GitHub refuses by name, and only then', async () => {
    current = 'acme/cezarion';
    const remote = { owner: 'acme', repo: 'cezarion' };
    await resolveRepoHandle(hostProject(root));
    await canonicalRepoRef(hostProject(root), remote);
    current = 'acme/squawk';
    await expect(forgettingNameOnMiss(githubContext(hostProject(root)), async () => { throw new Error('gh: socket hang up'); })).rejects.toThrow('socket hang up');
    expect(await resolveRepoHandle(hostProject(root))).toEqual({ owner: 'acme', name: 'cezarion' });
    const refused = Object.assign(new Error('Command failed: gh search issues'), { stderr: 'gh: Validation Failed (HTTP 422)' });
    await expect(forgettingNameOnMiss(githubContext(hostProject(root)), async () => { throw refused; })).rejects.toBe(refused);
    expect(await resolveRepoHandle(hostProject(root))).toEqual({ owner: 'acme', name: 'squawk' });
    expect(await canonicalRepoRef(hostProject(root), remote)).toEqual({ owner: 'acme', repo: 'squawk' });
  });
});

describe('the GitHub driver of a renamed repository', () => {
  it('reads merge state under the canonical name while origin keeps the old one', async () => {
    const client = createGithubProjectClient({ repoRoot: root, remote: { host: 'github.com', owner: 'acme', repo: 'cezarion' } });
    expect(await client.prMergeState(42)).toMatchObject({ available: true, mergeState: { number: 42 } });
    expect(calls.some((args) => args[0] !== 'repo' && args.join(' ').includes('cezarion'))).toBe(false);
  });

  it('forgets a stale cached name when GitHub returns the pull request under another name', async () => {
    current = 'acme/cezarion';
    const client = createGithubProjectClient({ repoRoot: root, remote: { host: 'github.com', owner: 'acme', repo: 'cezarion' } });
    expect(await client.prMergeState(42)).toEqual({ available: false, reason: 'GitHub returned a different pull request.' });
    current = 'acme/squawk';
    expect(await client.prMergeState(42, { refresh: true })).toMatchObject({ available: true });
  });

  it('exposes canonicalRepository and forgetRepository on the GitHub project client', async () => {
    current = 'acme/cezarion';
    const client = createGithubProjectClient({ repoRoot: root, remote: { host: 'github.com', owner: 'acme', repo: 'cezarion' } });
    expect(await client.canonicalRepository()).toEqual({ owner: 'acme', repo: 'cezarion' });
    current = 'acme/squawk';
    expect(await client.canonicalRepository()).toEqual({ owner: 'acme', repo: 'cezarion' });
    client.forgetRepository();
    expect(await client.canonicalRepository()).toEqual({ owner: 'acme', repo: 'squawk' });
    expect(await createGithubProjectClient({ repoRoot: root }).canonicalRepository()).toBeNull();
  });

  it('canonicalRepository falls back to the configured remote without memoizing on gate pause or gh failure', async () => {
    const client = createGithubProjectClient({ repoRoot: root, remote: { host: 'github.com', owner: 'acme', repo: 'cezarion' } });

    // Paused gate: falls back immediately with zero gh spawns and does not memoize the fallback.
    githubRequestGate.record(true);
    expect(await client.canonicalRepository()).toEqual({ owner: 'acme', repo: 'cezarion' });
    expect(calls).toEqual([]);

    // Unpaused (after pause expires) but gh fails: falls back without throwing and does not memoize the failure.
    clock += 30 * 60_000;
    vi.setSystemTime(clock);
    githubRequestGate.record(false);
    execFileMock.mockImplementationOnce((_file, args: string[], _opts, reply) => {
      calls.push(args);
      reply(new Error('network error'), { stdout: '', stderr: '' });
    });
    expect(await client.canonicalRepository()).toEqual({ owner: 'acme', repo: 'cezarion' });
    expect(calls).toHaveLength(1);

    // Next call succeeds and resolves the renamed repository.
    current = 'acme/squawk';
    expect(await client.canonicalRepository()).toEqual({ owner: 'acme', repo: 'squawk' });
    expect(calls).toHaveLength(2);
  });
});
