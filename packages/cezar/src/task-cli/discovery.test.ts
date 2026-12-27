import { productIdentity } from '../home/identity.ts';
import { execFileSync } from 'node:child_process';
import { createServer, type RequestListener, type Server } from 'node:http';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { checkoutRoot, discoverCockpit, discoverCockpitOrigin, resolveCockpit, resolveUrlOverride, runningCockpitPorts } from './discovery.ts';
import { TaskCliError } from './http.ts';

/** `cez task` discovery (#504): find the cockpit whose registry holds THIS checkout. */
function project(id: string, root: string) {
  return { id, name: id, root, addedAt: '2026-01-01T00:00:00Z', lastOpenedAt: '2026-01-01T00:00:00Z', source: 'local', status: 'ok' };
}

describe('discoverCockpit', () => {
  const servers: Server[] = [];
  const dirs: string[] = [];
  const tmp = (prefix: string) => { const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix))); dirs.push(dir); return dir; };
  const gitRepo = () => {
    const dir = tmp('cez-discovery-repo-');
    execFileSync('git', ['init', '-q', '-b', 'main', dir]);
    execFileSync('git', ['-C', dir, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'init']);
    return dir;
  };
  const listen = async (handler: RequestListener) => {
    const server = createServer(handler);
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    return (server.address() as AddressInfo).port;
  };
  /** A fake cockpit serving the registry; resolves to its port. `hold` runs before each answer. */
  const cockpit = (
    projects: Array<ReturnType<typeof project>>,
    bootProject: string | null = projects[0]?.id ?? 'boot',
    hold: (url: string) => void | Promise<void> = () => {},
  ) => listen(async (req, res) => {
    await hold(req.url ?? '');
    res.setHeader('content-type', 'application/json');
    if (req.url === '/api/v1/health') res.end(JSON.stringify({
      version: '0.0.0-test', repoRoot: '/', repo: null, checks: [], defaultRunner: 'claude', forge: null,
      capabilities: { localHandoff: true, automations: false, preview: false, tokenMetrics: true, tokenUsageMetrics: true, costMetrics: true },
      projects: [], bootProject,
    }));
    else if (req.url === '/api/v1/projects') res.end(JSON.stringify({ projects, bootProject, projectsDir: '/tmp' }));
    else { res.statusCode = 404; res.end('{"error":"not found"}'); }
  });

  beforeEach(() => { servers.length = 0; dirs.length = 0; });
  afterEach(async () => {
    vi.useRealTimers();
    await Promise.all(servers.map((server) => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); })));
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  });

  it('picks the project whose root is this checkout', async () => {
    const repo = gitRepo();
    const port = await cockpit([project('other', '/nowhere'), project('mine', repo)]);
    const found = await discoverCockpit({ repoDir: repo, ports: [port] });
    expect(found).toEqual({ origin: `http://127.0.0.1:${port}`, projectId: 'mine', api: `http://127.0.0.1:${port}/api/v1/p/mine` });
  });

  it('skips a cockpit that serves a different repo', async () => {
    const repo = gitRepo();
    const elsewhere = await cockpit([project('stranger', tmp('cez-discovery-other-'))]);
    const mine = await cockpit([project('mine', repo)]);
    const found = await discoverCockpit({ repoDir: repo, ports: [elsewhere, mine] });
    expect(found.projectId).toBe('mine');
    expect(found.origin).toBe(`http://127.0.0.1:${mine}`);
  });

  it('resolves a task worktree to its parent project', async () => {
    const repo = gitRepo();
    const worktree = join(repo, '.ai/squawk/worktrees/abc');
    execFileSync('git', ['-C', repo, 'worktree', 'add', '-q', '-b', 'cez/abc', worktree]);
    expect(await checkoutRoot(worktree)).toBe(repo);
    const port = await cockpit([project('mine', repo)]);
    expect((await discoverCockpit({ repoDir: join(worktree), ports: [port] })).projectId).toBe('mine');
  });

  it('discovers the submodule project from its task worktree, not the superproject', async () => {
    const source = gitRepo();
    const superproject = gitRepo();
    execFileSync('git', ['-C', superproject, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', source, 'nested module']);
    const module = join(superproject, 'nested module');
    const worktree = join(module, '.ai/squawk/worktrees/abc');
    execFileSync('git', ['-C', module, 'worktree', 'add', '-q', '-b', 'cez/abc', worktree]);
    expect(await checkoutRoot(module)).toBe(module);
    expect(await checkoutRoot(worktree)).toBe(module);
    const port = await cockpit([project('superproject', superproject), project('module', module)]);
    expect((await discoverCockpit({ repoDir: worktree, ports: [port] })).projectId).toBe('module');
  });

  it('fails with no-cockpit (exit 2) when nothing serves this checkout', async () => {
    const repo = gitRepo();
    const port = await cockpit([project('stranger', '/nowhere')]);
    const error = await discoverCockpit({ repoDir: repo, ports: [port, 1] }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(TaskCliError);
    expect((error as TaskCliError).exitCode).toBe(2);
    expect((error as TaskCliError).body).toMatchObject({ code: 'no-cockpit', hint: `start the cockpit in ${repo} with: ${productIdentity().command}` });
  });

  it('with --url and no root match, uses the boot project', async () => {
    const repo = gitRepo();
    const port = await cockpit([project('remote-a', '/srv/a'), project('remote-b', '/srv/b')], 'remote-b');
    const found = await discoverCockpit({ url: `http://127.0.0.1:${port}/`, repoDir: repo });
    expect(found).toEqual({ origin: `http://127.0.0.1:${port}`, projectId: 'remote-b', api: `http://127.0.0.1:${port}/api/v1/p/remote-b` });
  });

  it('abandons a probe stuck on a silent port when its signal aborts (hearsay-tools/cezarion#1039)', async () => {
    const repo = gitRepo();
    const port = await listen(() => { /* accepts, never answers */ });
    const controller = new AbortController();
    const started = Date.now();
    const pending = discoverCockpit({ repoDir: repo, ports: [port], timeoutMs: 60_000, signal: controller.signal }).catch((e: unknown) => e);
    setTimeout(() => controller.abort(), 100);
    const error = await pending;
    expect((error as TaskCliError).body).toMatchObject({ code: 'no-cockpit' });
    expect(Date.now() - started).toBeLessThan(10_000);
  });

  describe('a server that is slow to answer (hearsay-tools/squawk#6000)', () => {
    const PAST_GRACE_MS = 1_501;
    const PAST_LIMIT_MS = 5_001;
    /** Discovery's clock moves only when a server moves it, once discovery waits for that server. */
    const holdClock = () => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] }); };
    const pass = (ms: number) => () => { vi.advanceTimersByTime(ms); };
    const silentPort = (onRequest: () => void = () => {}) => listen(() => { onRequest(); });
    /** Port 1 refuses, port 2 is a cockpit of no project, port 3 is silent until the limit passes. */
    const network: typeof fetch = (input, init) => {
      const { port, pathname } = new URL(String(input));
      if (port === '1') return Promise.reject(new TypeError('fetch failed'));
      if (port === '2') return Promise.resolve(Response.json(pathname.endsWith('/projects') ? { projects: [], bootProject: null, projectsDir: '/tmp' } : {}));
      setImmediate(pass(PAST_LIMIT_MS));
      return new Promise((_, reject) => { init?.signal?.addEventListener('abort', () => reject(new Error('aborted'))); });
    };
    const failure = async (found: Promise<unknown>) => {
      const error = await found.catch((e: unknown) => e);
      expect(error).toBeInstanceOf(TaskCliError);
      return error as TaskCliError;
    };

    it.each(['/api/v1/health', '/api/v1/projects'])('finds a cockpit that answers %s after 1.5 s', async (slow) => {
      const repo = gitRepo();
      const port = await cockpit([project('mine', repo)], 'mine', (url) => { if (url === slow) pass(PAST_GRACE_MS)(); });
      holdClock();
      expect((await discoverCockpit({ repoDir: repo, ports: [port] })).projectId).toBe('mine');
    });

    it('returns a match at once past a silent higher port, and after 1.5 s past a silent lower one', async () => {
      const repo = gitRepo();
      const mine = await cockpit([project('mine', repo)]);
      const silent = await silentPort();
      holdClock();
      expect((await discoverCockpit({ repoDir: repo, ports: [mine, silent] })).projectId).toBe('mine');
      const silentThenGrace = await silentPort(pass(PAST_GRACE_MS));
      expect((await discoverCockpit({ repoDir: repo, ports: [silentThenGrace, mine] })).projectId).toBe('mine');
    });

    it('lets the lower port win when it answers second', async () => {
      const repo = gitRepo();
      let answer = () => {};
      const answered = new Promise<void>((resolve) => { answer = resolve; });
      const higher = await listen((_req, res) => {
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ projects: [project('higher', repo)], bootProject: 'higher', projectsDir: '/tmp' }), () => answer());
      });
      const lower = await cockpit([project('lower', repo)], 'lower', () => answered);
      holdClock();
      expect((await discoverCockpit({ repoDir: repo, ports: [lower, higher] })).projectId).toBe('lower');
    });

    it('lists the port of a slow cockpit as running', async () => {
      const port = await cockpit([], null, pass(PAST_GRACE_MS));
      holdClock();
      expect(await runningCockpitPorts([1, port])).toEqual([port]);
    });

    it('names a port that never answers and does not say that no cockpit runs', async () => {
      const repo = gitRepo();
      holdClock();
      const error = await failure(discoverCockpit({ repoDir: repo, ports: [1, 2, 3], fetch: network }));
      expect(error.exitCode).toBe(2);
      expect(error.body).toEqual({
        code: 'unavailable',
        error: `cannot tell whether a cockpit serves ${repo}: http://127.0.0.1:3 did not answer within 5 s`,
      });
    });

    it('names an explicit URL that never answers', async () => {
      const origin = `http://127.0.0.1:${await silentPort(pass(PAST_LIMIT_MS))}`;
      holdClock();
      const expected = { code: 'unavailable', error: `cannot reach the cockpit (from --url): ${origin} did not answer within 5 s` };
      expect((await failure(discoverCockpit({ url: origin, urlSource: '--url', repoDir: gitRepo() }))).body).toEqual(expected);
      expect((await failure(discoverCockpitOrigin({ url: origin, urlSource: '--url' }))).body).toEqual(expected);
    });

    it('discoverCockpitOrigin waits for the slow cockpit of this checkout, not another one', async () => {
      const repo = gitRepo();
      const other = await cockpit([project('stranger', '/nowhere')]);
      const mine = await cockpit([project('mine', repo)], 'mine', pass(PAST_GRACE_MS));
      holdClock();
      expect(await discoverCockpitOrigin({ repoDir: repo, ports: [other, mine] })).toEqual({ origin: `http://127.0.0.1:${mine}` });
    });

    it('discoverCockpitOrigin falls back to the only cockpit that answers, but not for an explicit --repo', async () => {
      const repo = gitRepo();
      holdClock();
      expect(await discoverCockpitOrigin({ repoDir: repo, ports: [1, 2, 3], fetch: network })).toEqual({ origin: 'http://127.0.0.1:2' });
      const refused = await failure(discoverCockpitOrigin({ repoDir: repo, explicitRepo: true, ports: [1, 2, 3], fetch: network }));
      expect(refused.body).toMatchObject({ code: 'unavailable', error: expect.stringContaining(': http://127.0.0.1:3 did not answer') });
      const alone = await failure(discoverCockpitOrigin({ ports: [1, 3], fetch: network }));
      expect(alone.body).toMatchObject({ code: 'unavailable', error: expect.stringContaining('cannot tell whether a cockpit is running') });
    });
  });

  it('with --url pointing at nothing, reports the url as unreachable (exit 2)', async () => {
    const repo = gitRepo();
    const error = await discoverCockpit({ url: 'http://127.0.0.1:1', repoDir: repo }).catch((e: unknown) => e);
    expect((error as TaskCliError).exitCode).toBe(2);
    expect((error as TaskCliError).body).toMatchObject({ code: 'no-cockpit', error: 'no Squawk cockpit answered at http://127.0.0.1:1' });
  });

  it('names --url and hints to check or omit it when --url does not answer', async () => {
    const repo = gitRepo();
    const error = await discoverCockpit({ url: 'http://127.0.0.1:1', urlSource: '--url', repoDir: repo }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(TaskCliError);
    expect((error as TaskCliError).exitCode).toBe(2);
    expect((error as TaskCliError).body).toMatchObject({
      code: 'no-cockpit',
      error: 'no Squawk cockpit answered at http://127.0.0.1:1 (from --url)',
      hint: expect.stringContaining('check --url or omit it'),
    });
  });

  it('names HSQ_URL and hints to unset it when a stale HSQ_URL does not answer, without falling back to local ports', async () => {
    const repo = gitRepo();
    const livePort = await cockpit([project('mine', repo)]);
    const error = await discoverCockpit({ url: 'http://127.0.0.1:1', urlSource: 'HSQ_URL', repoDir: repo, ports: [livePort] }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(TaskCliError);
    expect((error as TaskCliError).exitCode).toBe(2);
    expect((error as TaskCliError).body).toMatchObject({
      code: 'no-cockpit',
      error: 'no Squawk cockpit answered at http://127.0.0.1:1 (from HSQ_URL)',
      hint: `unset HSQ_URL to discover the local cockpit for ${repo}, or start the cockpit at http://127.0.0.1:1`,
    });
  });

  it('names the override source when the explicit URL is malformed (exit 64)', async () => {
    const repo = gitRepo();
    const fromFlag = await discoverCockpit({ url: 'not-a-url', urlSource: '--url', repoDir: repo }).catch((e: unknown) => e);
    expect((fromFlag as TaskCliError).exitCode).toBe(64);
    expect((fromFlag as TaskCliError).body).toMatchObject({ code: 'invalid_input', error: 'invalid cockpit url (from --url): not-a-url' });

    const fromEnv = await discoverCockpit({ url: 'not-a-url', urlSource: 'HSQ_URL', repoDir: repo }).catch((e: unknown) => e);
    expect((fromEnv as TaskCliError).exitCode).toBe(64);
    expect((fromEnv as TaskCliError).body).toMatchObject({ code: 'invalid_input', error: 'invalid cockpit url (from HSQ_URL): not-a-url' });
  });

  it('with --url pointing at a no-boot-project cockpit that does not serve this repo, fails with no-cockpit (exit 2)', async () => {
    const repo = gitRepo();
    const port = await cockpit([], null);
    const error = await discoverCockpit({ url: `http://127.0.0.1:${port}`, urlSource: 'HSQ_URL', repoDir: repo }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(TaskCliError);
    expect((error as TaskCliError).exitCode).toBe(2);
    expect((error as TaskCliError).body).toMatchObject({
      code: 'no-cockpit',
      error: `cockpit at http://127.0.0.1:${port} (from HSQ_URL) has no boot project and does not serve ${repo}`,
      hint: `unset HSQ_URL to discover the local cockpit for ${repo}, or start the cockpit at http://127.0.0.1:${port}`,
    });
  });

  it('discoverCockpitOrigin names --url vs HSQ_URL when unreachable', async () => {
    const fromFlag = await discoverCockpitOrigin({ url: 'http://127.0.0.1:1', urlSource: '--url' }).catch((e: unknown) => e);
    expect((fromFlag as TaskCliError).body).toMatchObject({
      code: 'no-cockpit',
      error: 'no Squawk cockpit answered at http://127.0.0.1:1 (from --url)',
      hint: expect.stringContaining('check --url or omit it'),
    });

    const fromEnv = await discoverCockpitOrigin({ url: 'http://127.0.0.1:1', urlSource: 'HSQ_URL' }).catch((e: unknown) => e);
    expect((fromEnv as TaskCliError).body).toMatchObject({
      code: 'no-cockpit',
      error: 'no Squawk cockpit answered at http://127.0.0.1:1 (from HSQ_URL)',
      hint: 'unset HSQ_URL to discover a local cockpit, or start the cockpit at http://127.0.0.1:1',
    });
  });

  it('resolveUrlOverride prefers --url over HSQ_URL, trims whitespace, preserves empty --url for local discovery, and ignores HSQ_COCKPIT_URL', () => {
    expect(resolveUrlOverride(' http://127.0.0.1:5000 ', { HSQ_URL: 'http://127.0.0.1:4321' })).toEqual({ url: 'http://127.0.0.1:5000', urlSource: '--url' });
    expect(resolveUrlOverride(undefined, { HSQ_URL: '  http://127.0.0.1:4321  ' })).toEqual({ url: 'http://127.0.0.1:4321', urlSource: 'HSQ_URL' });
    expect(resolveUrlOverride(undefined, { HSQ_URL: '   ', HSQ_COCKPIT_URL: 'http://127.0.0.1:9999' })).toEqual({});
    expect(resolveUrlOverride('', { HSQ_URL: 'http://127.0.0.1:4321' })).toEqual({});
    expect(resolveUrlOverride('   ', { HSQ_URL: 'http://127.0.0.1:4321' })).toEqual({ url: '   ', urlSource: '--url' });
  });

  it('preserves local discovery when --url is an empty string in discoverCockpit, discoverCockpitOrigin, and resolveCockpit', async () => {
    const repo = gitRepo();
    const port = await cockpit([project('mine', repo)]);
    const found = await discoverCockpit({ url: '', repoDir: repo, ports: [port] });
    expect(found.projectId).toBe('mine');
    const origin = await discoverCockpitOrigin({ url: '', repoDir: repo, ports: [port] });
    expect(origin).toEqual({ origin: `http://127.0.0.1:${port}` });
    const resolved = await resolveCockpit(
      { HSQ_URL: 'http://127.0.0.1:1' },
      { url: '' },
      (options) => discoverCockpit({ ...options, repoDir: repo, ports: [port] }),
      'missing',
    );
    expect(resolved.projectId).toBe('mine');
  });

  it('resolveCockpit includes --repo . in the override hint when no --repo was given, and preserves (from HSQ_URL) when hint is removed', async () => {
    const repo = gitRepo();
    const withoutRepoEnv = await resolveCockpit({ HSQ_URL: 'http://127.0.0.1:1' }, {}, undefined, 'missing').catch((e: unknown) => e);
    expect((withoutRepoEnv as TaskCliError).body).toMatchObject({
      code: 'no-cockpit',
      error: 'no Squawk cockpit answered at http://127.0.0.1:1 (from HSQ_URL)',
      hint: expect.stringContaining('unset HSQ_URL and pass --repo . to discover'),
    });

    const withoutRepoFlag = await resolveCockpit({}, { url: 'http://127.0.0.1:1' }, undefined, 'missing').catch((e: unknown) => e);
    expect((withoutRepoFlag as TaskCliError).body).toMatchObject({
      code: 'no-cockpit',
      error: 'no Squawk cockpit answered at http://127.0.0.1:1 (from --url)',
      hint: expect.stringContaining('replace it with --repo . to discover'),
    });

    const withRepo = await resolveCockpit({ HSQ_URL: 'http://127.0.0.1:1' }, { repo }, undefined, 'missing').catch((e: unknown) => e);
    expect((withRepo as TaskCliError).body).toMatchObject({
      code: 'no-cockpit',
      error: 'no Squawk cockpit answered at http://127.0.0.1:1 (from HSQ_URL)',
      hint: `unset HSQ_URL to discover the local cockpit for ${repo}, or start the cockpit at http://127.0.0.1:1`,
    });

    const stripped = await resolveCockpit({ HSQ_URL: 'http://127.0.0.1:1' }, { repo }, undefined, 'missing', { removeDiscoveryHint: true }).catch((e: unknown) => e);
    expect(stripped).toBeInstanceOf(TaskCliError);
    expect((stripped as TaskCliError).exitCode).toBe(2);
    expect((stripped as TaskCliError).body).toEqual({
      code: 'no-cockpit',
      error: 'no Squawk cockpit answered at http://127.0.0.1:1 (from HSQ_URL)',
    });
  });
});
