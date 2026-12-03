import { describe, expect, it, vi } from 'vitest';
import type { ForgeDefinition, ForgeRemote } from './forge-registry.ts';

async function freshRegistry() {
  vi.resetModules();
  return import('./forge-registry.ts');
}

function forge(id: string, matchRemote: (remote: ForgeRemote) => boolean): ForgeDefinition {
  return {
    id,
    label: id.toUpperCase(),
    matchRemote,
    parsePullRequestUrl: () => null,
    pullRequestUrl: ({ host, owner, repo, number }) => `https://${host}/${owner}/${repo}/pulls/${number}`,
    readPullRequest: async () => ({ state: 'open', headSha: 'a'.repeat(40), headRef: 'feature', baseRef: 'main' }),
    mergedPullRequests: async () => [],
    open: () => ({
      detect: async () => ({ available: true }),
      webUrl: () => null,
      createPullRequest: async () => ({ ok: false, error: 'not in this test' }),
      pullRequestComments: async () => ({ available: true, comments: [] }),
    }),
  };
}

describe('forge registry (hearsay-tools/squawk#4471)', () => {
  it('throws on a read before the seal and on a registration after it', async () => {
    const reg = await freshRegistry();
    reg.registerForge(forge('github', ({ host }) => host === 'github.com'));
    expect(reg.forgesSealed()).toBe(false);
    expect(() => reg.registeredForges()).toThrow(/Forges is unsealed: .*boot\.ts/);
    expect(() => reg.forgeForRemote('https://github.com/o/r')).toThrow(/unsealed/);
    reg.sealForges();
    expect(reg.registeredForges().map(entry => entry.id)).toEqual(['github']);
    expect(() => reg.registerForge(forge('late', () => true))).toThrow(/sealed/);
  });

  it('refuses a duplicate id and a definition without a required member', async () => {
    const reg = await freshRegistry();
    reg.registerForge(forge('github', () => true));
    expect(() => reg.checkForgeRegistration(forge('github', () => false))).toThrow(/conflicting registration for 'github'/);
    expect(() => reg.checkForgeRegistration({ ...forge('', () => true) })).toThrow(/invalid id/);
    expect(() => reg.checkForgeRegistration({ ...forge('nolabel', () => true), label: '' })).toThrow(/needs a label/);
    for (const member of ['matchRemote', 'parsePullRequestUrl', 'pullRequestUrl', 'readPullRequest', 'mergedPullRequests', 'open'] as const) {
      const broken = { ...forge('broken', () => true), [member]: undefined } as unknown as ForgeDefinition;
      expect(() => reg.checkForgeRegistration(broken), member).toThrow(new RegExp(`'broken' ${member} must be a function`));
    }
    expect(() => reg.checkForgeRegistration(null as unknown as ForgeDefinition)).toThrow(/must be an object/);
    // hearsay-tools/squawk#4474: an optional PR wait member is a function when set.
    for (const member of ['resolvePullRequest', 'readMergeState', 'readChecks', 'watchChecks', 'workflowRuns', 'mergeProgress', 'requiredContexts'] as const) {
      const broken = { ...forge('optional', () => true), [member]: 'yes' } as unknown as ForgeDefinition;
      expect(() => reg.checkForgeRegistration(broken), member).toThrow(new RegExp(`'optional' ${member} must be a function when set`));
    }
    const asyncMatcher = (async () => true) as unknown as () => boolean;
    expect(() => reg.checkForgeRegistration(forge('async', asyncMatcher))).toThrow(/'async' matchRemote must be synchronous/);
  });

  it('resolves a remote to the first matching forge in load order, or to none', async () => {
    const reg = await freshRegistry();
    const first = forge('first', ({ host }) => host === 'git.example.com:3000');
    const second = forge('second', ({ host }) => host.startsWith('git.example.com'));
    reg.registerForge(first);
    reg.registerForge(second);
    reg.sealForges();
    expect(reg.forgeForRemote('https://git.example.com:3000/o/r.git')).toEqual({
      forge: first, remote: { host: 'git.example.com:3000', owner: 'o', repo: 'r' },
    });
    expect(reg.forgeForRemote('git@git.example.com:o/r.git')?.forge).toBe(second);
    expect(reg.forgeForRemote('https://gitlab.com/o/r')).toBeNull();
    expect(reg.forgeForRemote('/srv/git/r.git')).toBeNull();
    expect(reg.forgeForRemote(undefined)).toBeNull();
    expect(reg.forgeKindOfRemote('https://git.example.com:3000/o/r')).toBe('first');
    expect(reg.forgeKindOfRemote('https://gitlab.com/o/r')).toBeNull();
    expect(reg.forgeWebRoot('https://user:token@git.example.com:3000/o/r.git')).toBe('https://git.example.com:3000/o/r');
    expect(reg.forgeWebRoot('https://gitlab.com/o/r')).toBeNull();
  });

  it('treats a throwing matcher as no match, warns once naming the forge, and asks the next forge', async () => {
    const reg = await freshRegistry();
    reg.registerForge(forge('broken', () => { throw new Error('boom'); }));
    const next = forge('next', () => true);
    reg.registerForge(next);
    reg.sealForges();
    const warn = vi.fn();
    expect(reg.forgeForRemote('https://github.com/o/r', warn)?.forge).toBe(next);
    expect(reg.forgeForRemote('https://github.com/o/r', warn)?.forge).toBe(next);
    expect(warn).toHaveBeenCalledOnce();
    expect(warn.mock.calls[0]?.[0]).toMatch(/forge 'broken' matchRemote threw \(boom\)/);
  });
});

it('treats a matcher that returns a rejecting promise as no match and consumes the rejection', async () => {
  const reg = await freshRegistry();
  // A plain-JS plugin can hide an async matcher behind a normal function.
  const rejected = vi.fn(() => Promise.reject(new Error('boom')) as unknown as boolean);
  reg.registerForge(forge('promised', rejected));
  reg.sealForges();
  const unhandled = vi.fn();
  process.on('unhandledRejection', unhandled);
  try {
    const warn = vi.fn();
    expect(reg.forgeForRemote('https://github.com/o/r', warn)).toBeNull();
    expect(warn.mock.calls[0]?.[0]).toMatch(/forge 'promised' matchRemote threw \(matchRemote must be synchronous\)/);
    // Two macrotask turns: long enough for Node to report an unhandled rejection.
    await new Promise(resolve => setImmediate(resolve));
    await new Promise(resolve => setImmediate(resolve));
    expect(unhandled).not.toHaveBeenCalled();
  } finally {
    process.off('unhandledRejection', unhandled);
  }
});

describe('parseRemote', () => {
  it.each([
    ['https://github.com/acme/demo.git', { host: 'github.com', owner: 'acme', repo: 'demo' }],
    ['https://github.com/acme/demo', { host: 'github.com', owner: 'acme', repo: 'demo' }],
    ['https://user:token@github.com/acme/demo.git', { host: 'github.com', owner: 'acme', repo: 'demo' }],
    ['https://github.com:443/acme/demo.git', { host: 'github.com', owner: 'acme', repo: 'demo' }],
    ['http://git.example.com:80/acme/demo.git', { host: 'git.example.com', owner: 'acme', repo: 'demo' }],
    ['https://git.example.com:3000/acme/demo', { host: 'git.example.com:3000', owner: 'acme', repo: 'demo' }],
    ['HTTPS://Git.Example.com:3000/acme/demo', { host: 'git.example.com:3000', owner: 'acme', repo: 'demo' }],
    ['git@github.com:acme/demo.git', { host: 'github.com', owner: 'acme', repo: 'demo' }],
    ['ssh://git@github.com/acme/demo.git', { host: 'github.com', owner: 'acme', repo: 'demo' }],
    ['ssh://git@github.com:2222/acme/demo.git', { host: 'github.com', owner: 'acme', repo: 'demo' }],
    ['git://github.com/acme/demo.git', { host: 'github.com', owner: 'acme', repo: 'demo' }],
    ['https://GitHub.com/acme/demo.git', { host: 'github.com', owner: 'acme', repo: 'demo' }],
    ['https://github.com/acme/demo/', { host: 'github.com', owner: 'acme', repo: 'demo' }],
    ['git@gitlab.com:group/sub/project.git', { host: 'gitlab.com', owner: 'sub', repo: 'project' }],
  ])('parses %s', async (remote, expected) => {
    const { parseRemote } = await import('./forge-registry.ts');
    expect(parseRemote(remote)).toEqual(expected);
  });

  it.each([
    ['/srv/git/demo.git'],
    ['../relative/path'],
    ['file:///srv/git/acme/demo.git'],
    ['file://localhost/srv/git/acme/demo.git'],
    ['C:\\repos\\acme\\demo.git'],
    ['C:/repos/acme/demo.git'],
    ['https://github.com/only-owner'],
    [''],
  ])('rejects %s', async (remote) => {
    const { parseRemote } = await import('./forge-registry.ts');
    expect(parseRemote(remote)).toBeNull();
  });
});

describe('remoteRepositoryIdentity', () => {
  it.each([
    { key: 'https', remote: 'https://github.com/acme/demo', expected: 'github.com/acme/demo' },
    { key: 'https with .git suffix', remote: 'https://github.com/acme/demo.git', expected: 'github.com/acme/demo' },
    { key: 'ssh scheme with port', remote: 'ssh://git@gitlab.com:2222/acme/demo.git', expected: 'gitlab.com/acme/demo' },
    { key: 'scp-like', remote: 'git@codeberg.org:acme/demo.git', expected: 'codeberg.org/acme/demo' },
    { key: 'credentials stripped', remote: 'https://user:secret-token@github.com/acme/demo.git', expected: 'github.com/acme/demo' },
    { key: 'mixed case lowercased', remote: 'HTTPS://GitHub.COM/Acme/Demo.GIT', expected: 'github.com/acme/demo' },
    { key: 'non-default https port kept', remote: 'https://git.example.com:3000/Acme/Demo.git', expected: 'git.example.com:3000/acme/demo' },
    { key: 'default https port dropped', remote: 'https://git.example.com:443/Acme/Demo.git', expected: 'git.example.com/acme/demo' },
    { key: 'nested group A preserves full path', remote: 'https://gitlab.com/team-a/tools/api.git', expected: 'gitlab.com/team-a/tools/api' },
    { key: 'nested group B differs from group A', remote: 'https://gitlab.com/team-b/tools/api.git', expected: 'gitlab.com/team-b/tools/api' },
    { key: 'Azure DevOps org A preserves full path', remote: 'https://dev.azure.com/org-a/proj/_git/app', expected: 'dev.azure.com/org-a/proj/_git/app' },
    { key: 'Azure DevOps org B differs from org A', remote: 'https://dev.azure.com/org-b/proj/_git/app', expected: 'dev.azure.com/org-b/proj/_git/app' },
    { key: 'ssh host alias keeps alias host (limit 1)', remote: 'git@work-alias:owner/repo.git', expected: 'work-alias/owner/repo' },
    { key: 'ssh path url preserves server path (limit 2)', remote: 'ssh://git@host/srv/git/app.git', expected: 'host/srv/git/app' },
    { key: 'single-segment https remote preserved', remote: 'https://git.example.com/app.git', expected: 'git.example.com/app' },
    { key: 'single-segment scp remote preserved', remote: 'git@git.example.com:app.git', expected: 'git.example.com/app' },
    { key: 'local path rejected', remote: '/srv/git/acme/demo.git', expected: null },
    { key: 'windows forward-slash drive path rejected', remote: 'C:/repos/acme/demo.git', expected: null },
    { key: 'windows drive-relative path rejected', remote: 'c:repo', expected: null },
    { key: 'empty path rejected', remote: 'https://git.example.com/.git', expected: null },
    { key: 'file url rejected', remote: 'file:///srv/git/acme/demo.git', expected: null },
    { key: 'undefined rejected', remote: undefined, expected: null },
  ])('$key', async ({ remote, expected }) => {
    const { remoteRepositoryIdentity } = await import('./forge-registry.ts');
    expect(remoteRepositoryIdentity(remote)).toBe(expected);
  });
});
