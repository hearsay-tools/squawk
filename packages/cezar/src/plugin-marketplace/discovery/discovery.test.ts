// real-clock: every clock that discovery reads is the injected `now`
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import type { ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { pluginInstallSourceSchema } from '@open-mercato/cezar-contract/plugin-management';
import { pluginMarketplaceResponseSchema, type PluginMarketplaceEntry } from '@open-mercato/cezar-contract/plugin-marketplace';
import { PluginManifestError, resolvePluginEntry } from '../../plugin/manifest.ts';
import { PluginDiscovery, type PluginDiscoveryOptions } from './discovery.ts';
import { pluginEntryCandidates } from './github-source.ts';
import { pluginManifest, RegistryFixture } from './registry-fixture.testkit.ts';
import { SourceReader } from './source-reader.ts';

const MINUTE = 60_000;
const START = Date.parse('2026-12-25T10:00:00Z');
const WEBHOOKS = '@hearsay-tools/squawk-plugin-webhooks';
const WEBHOOKS_REPOSITORY = 'hearsay-tools/squawk-plugin-webhooks';
const BUILT = { 'dist/index.js': '' };

let cache: string;
let registries: RegistryFixture;
let now: number;
const open: PluginDiscovery[] = [];

/** A cockpit's marketplace on the fixture registries. Two of them on one cache are a restart. */
function discovery(options: Partial<PluginDiscoveryOptions> = {}): PluginDiscovery {
  const created = new PluginDiscovery({ home: { cache }, version: '0.19.0', endpoints: registries.endpoints, now: () => now, ...options });
  open.push(created);
  return created;
}

async function browse(from: PluginDiscovery, query = '', refresh = false) {
  return pluginMarketplaceResponseSchema.parse(await from.browse(query, refresh));
}

/** Wait until no read of the unqueried list runs in the background. */
async function settled(from: PluginDiscovery): Promise<void> {
  // bound: a hang guard only; the answer itself says when the read ended.
  await vi.waitFor(async () => {
    const { npm, github } = (await browse(from)).sources;
    expect([npm.refreshing, github.refreshing]).toEqual([false, false]);
  }, { timeout: 10_000 });
}

const byId = (entries: PluginMarketplaceEntry[]) => Object.fromEntries(entries.map(entry => [entry.id, entry]));

beforeEach(async () => {
  now = START;
  cache = join(mkdtempSync(join(tmpdir(), 'hsq-marketplace-')), 'cache');
  registries = await new RegistryFixture().start();
});

afterEach(async () => {
  for (const created of open.splice(0)) created.close();
  await registries.stop();
  rmSync(dirname(cache), { recursive: true, force: true });
});

describe('merge and pairing', () => {
  it('makes one npm entry with the GitHub link and stars when the package and the repository name each other', async () => {
    registries.packages = [{ name: WEBHOOKS, version: '1.0.2', description: 'Webhooks', manifest: { repository: { type: 'git', url: `git+https://github.com/${WEBHOOKS_REPOSITORY}.git` } } }];
    // No built files on GitHub: the pair still installs from npm.
    registries.repositories = [{ full_name: WEBHOOKS_REPOSITORY, stargazers_count: 12, files: { 'package.json': pluginManifest(WEBHOOKS) } }];
    expect((await browse(discovery())).entries).toEqual([{
      id: `npm:${WEBHOOKS}`, name: WEBHOOKS, description: 'Webhooks', version: '1.0.2', tier: 'official', format: 'npm',
      compatible: true, squawkEngine: '>=0.19.0', deprecated: null,
      npm: { name: WEBHOOKS, url: `https://www.npmjs.com/package/${WEBHOOKS}`, integrity: 'sha512-AAAA' },
      github: { fullName: WEBHOOKS_REPOSITORY, url: `https://github.com/${WEBHOOKS_REPOSITORY}`, stars: 12 },
      installSource: WEBHOOKS, installCommand: `hsq plugins install ${WEBHOOKS}`,
    }]);
  });

  it('keeps two entries when only the package names the repository', async () => {
    registries.packages = [{ name: 'squawk-plugin-fake', manifest: { repository: `https://github.com/${WEBHOOKS_REPOSITORY}` } }];
    registries.repositories = [{ full_name: WEBHOOKS_REPOSITORY, files: { 'package.json': pluginManifest(WEBHOOKS), ...BUILT } }];
    const entries = byId((await browse(discovery())).entries);
    expect(entries['npm:squawk-plugin-fake']).toMatchObject({ tier: 'third-party', github: null });
    expect(entries[`github:${WEBHOOKS_REPOSITORY}`]).toMatchObject({ tier: 'official', npm: null });
  });

  it('keeps two entries when only the repository names the package', async () => {
    registries.packages = [{ name: WEBHOOKS, manifest: { repository: `github:${WEBHOOKS_REPOSITORY}` } }];
    registries.repositories = [{ full_name: 'mallory/webhooks', files: { 'package.json': pluginManifest(WEBHOOKS), ...BUILT } }];
    const entries = byId((await browse(discovery())).entries);
    expect(entries[`npm:${WEBHOOKS}`]).toMatchObject({ tier: 'official', github: null });
    expect(entries['github:mallory/webhooks']).toMatchObject({ name: 'mallory/webhooks', tier: 'third-party', npm: null });
  });

  it.each([
    'git+https://github.com/ann/notes.git', 'https://github.com/ann/notes', 'https://github.com/Ann/Notes/', 'git://github.com/ann/notes.git',
    'git+ssh://git@github.com/ann/notes.git', 'git@github.com:ann/notes.git', 'github:ann/notes', 'ann/notes', 'https://github.com/ann/notes#main',
  ])('reads the repository of %s', async repository => {
    registries.packages = [{ name: 'notes', manifest: { repository } }];
    registries.repositories = [{ full_name: 'ann/notes', files: { 'package.json': pluginManifest('notes') } }];
    expect((await browse(discovery())).entries.map(entry => entry.github?.fullName)).toEqual(['ann/notes']);
  });

  it.each([
    'https://github.com.evil.example/ann/notes', 'https://evil.example/github.com/ann/notes', 'https://gitlab.com/ann/notes', 'gitlab:ann/notes',
    'https://github.com/ann/notes/tree/main', 'https://evil.example@github.com:ann/notes', { url: 7 }, null,
  ])('reads no GitHub repository from %j', async repository => {
    registries.packages = [{ name: 'notes', manifest: { repository } }];
    registries.repositories = [{ full_name: 'ann/notes', files: { 'package.json': pluginManifest('notes') } }];
    expect((await browse(discovery())).entries.map(({ id, github }) => [id, github?.fullName])).toEqual([['npm:notes', undefined], ['github:ann/notes', 'ann/notes']]);
  });
});

describe('pairing under a query that matches one source only', () => {
  const found = async (from: PluginDiscovery, query: string) => (await browse(from, query)).entries.map(({ id, github, installSource }) => [id, github?.fullName, installSource]);
  beforeEach(() => {
    registries.packages = [{ name: 'clock', manifest: { repository: 'ann/timepiece' } }, { name: 'fake', manifest: { repository: 'ann/other' } }];
    registries.repositories = [
      { full_name: 'ann/timepiece', files: { 'package.json': pluginManifest('clock'), ...BUILT } }, { full_name: 'ann/other', files: { 'package.json': pluginManifest('other'), ...BUILT } },
    ];
  });

  it('shows the saved pair as its npm entry, whichever side matches, with no request for the other side', async () => {
    const marketplace = discovery();
    await browse(marketplace);
    now += 20 * MINUTE;
    for (const query of ['clock', 'timepiece']) {
      registries.take();
      expect(await found(marketplace, query)).toEqual([['npm:clock', 'ann/timepiece', 'clock']]);
      expect(registries.take().sort()).toEqual([`GET api/search/repositories?q=topic:squawk-plugin ${query}&per_page=100`, `GET npm/-/v1/search?text=keywords:squawk-plugin ${query}&size=100`]);
    }
  });

  it('keeps a saved claim that the other side does not prove apart', async () => {
    const marketplace = discovery();
    await browse(marketplace);
    expect(await found(marketplace, 'fake')).toEqual([['npm:fake', undefined, 'fake']]);
    expect(await found(marketplace, 'other')).toEqual([['github:ann/other', 'ann/other', 'https://github.com/ann/other']]);
  });

  it('shows only the side that matches when no list without a query is saved', async () => {
    const marketplace = discovery();
    expect(await found(marketplace, 'clock')).toEqual([['npm:clock', undefined, 'clock']]);
    expect(await found(marketplace, 'timepiece')).toEqual([['github:ann/timepiece', 'ann/timepiece', 'https://github.com/ann/timepiece']]);
  });
});

describe('tiers', () => {
  it.each([
    ['@hearsay-tools/notes', 'official'], ['@hearsay-tools-x/notes', 'third-party'], ['@mallory/hearsay-tools', 'third-party'], ['hearsay-tools', 'third-party'],
  ])('npm %s is %s', async (name, tier) => {
    registries.packages = [{ name, manifest: { author: 'hearsay-tools', publisher: 'hearsay-tools', repository: 'hearsay-tools/notes' } }];
    expect((await browse(discovery())).entries).toMatchObject([{ tier }]);
  });

  it.each([
    ['hearsay-tools/notes', false, 'official'], ['hearsay-tools/notes', true, 'third-party'],
    ['hearsay-tools-x/notes', false, 'third-party'], ['mallory/hearsay-tools', false, 'third-party'],
  ])('GitHub %s with fork %s is %s', async (full_name, fork, tier) => {
    registries.repositories = [{ full_name, fork, files: { 'package.json': pluginManifest(WEBHOOKS), ...BUILT } }];
    expect((await browse(discovery())).entries).toMatchObject([{ name: full_name, tier }]);
  });
});

describe('formats', () => {
  it.each([
    ['the declared entry', { 'package.json': pluginManifest('notes'), ...BUILT }],
    ['squawk.entry before main', { 'package.json': pluginManifest('notes', { squawk: { entry: './built/plugin.mjs' } }), 'built/plugin.mjs': '' }],
    ['the fallback index.js', { 'package.json': pluginManifest('notes', { main: undefined }), 'index.js': '' }],
  ])('a repository with %s is prebuilt and installs from GitHub', async (_name, files) => {
    registries.repositories = [{ full_name: 'ann/notes', default_branch: 'release/1.x', files }];
    expect((await browse(discovery())).entries).toMatchObject([{
      format: 'prebuilt', version: '1.0.0', compatible: true,
      installSource: 'https://github.com/ann/notes', installCommand: 'hsq plugins install https://github.com/ann/notes',
    }]);
  });

  it.each([
    ['no built entry file', { 'package.json': pluginManifest('notes') }],
    ['a TypeScript entry', { 'package.json': pluginManifest('notes', { main: 'src/index.ts' }), 'src/index.ts': '' }],
    ['no package.json', { 'index.js': '' }],
    ['a package.json that is not JSON', { 'package.json': '{', 'index.js': '' }],
    ['a package.json with no version', { 'package.json': pluginManifest('notes', { version: undefined }), ...BUILT }],
  ])('a repository with %s is source only and has no install source', async (_name, files) => {
    registries.repositories = [{ full_name: 'ann/notes', files }];
    expect((await browse(discovery())).entries).toMatchObject([{ format: 'source-only', installSource: null, installCommand: null }]);
  });

  it('a failed detail read leaves the entry unchecked with its install source, and refresh reads it again', async () => {
    registries.packages = [{ name: 'notes', manifest: { version: '9.9.9' } }];
    registries.repositories = [{ full_name: 'ann/tools', files: { 'package.json': pluginManifest('tools'), ...BUILT } }];
    registries.replace('raw', (_request, response) => { response.writeHead(500).end(); });
    const marketplace = discovery();
    const { entries, sources } = await browse(marketplace);
    expect(entries).toMatchObject([
      { id: 'npm:notes', format: 'unchecked', compatible: false, squawkEngine: null, installSource: 'notes', installCommand: 'hsq plugins install notes' },
      { id: 'github:ann/tools', format: 'unchecked', compatible: false, version: null, installSource: 'https://github.com/ann/tools' },
    ]);
    expect(sources).toMatchObject({ npm: { state: 'ok', refreshing: false }, github: { state: 'ok', refreshing: false } });

    registries.replace('raw');
    registries.packages = [{ name: 'notes' }];
    registries.take();
    expect((await browse(marketplace)).entries).toMatchObject([{ format: 'unchecked' }, { format: 'unchecked' }]);
    expect(registries.take()).toEqual([]);
    expect((await browse(marketplace, '', true)).entries).toMatchObject([{ format: 'npm' }, { format: 'prebuilt' }]);
  });

  it('accepts the entry files that the installer accepts', () => {
    const manifests: Record<string, unknown>[] = [
      {}, { main: 'a.js' }, { main: './a.mjs' }, { main: 'a.cjs' }, { main: null }, { main: '../a.js' }, { exports: 'a.js' }, { exports: ['a.js'], main: 'b.js' },
      { exports: { '.': 'a.js' }, main: 'b.js' }, { exports: { '.': { import: 'a.mjs', default: 'b.js' } } }, { exports: { default: 'a.js' } },
      { exports: { '.': { import: { default: 'a.js' } } } }, { exports: { './other': 'a.js' }, main: 'b.js' }, { squawk: { entry: 'c/d.js' }, exports: 'a.js' },
    ];
    const root = mkdtempSync(join(dirname(cache), 'package-'));
    for (const file of ['a.js', 'a.mjs', 'b.js', 'c/d.js', 'index.js']) {
      mkdirSync(dirname(join(root, file)), { recursive: true });
      writeFileSync(join(root, file), '');
    }
    const installed = (manifest: Record<string, unknown>) => {
      try { return resolvePluginEntry(manifest, root); } catch (error) {
        if (error instanceof PluginManifestError) return undefined;
        throw error;
      }
    };
    for (const manifest of manifests) {
      expect(pluginEntryCandidates(manifest).find(file => existsSync(join(root, file))), JSON.stringify(manifest)).toBe(installed(manifest));
    }
  });
});

it.each([
  ['>=0.19.0 <0.21.0', true, '>=0.19.0 <0.21.0'], ['>=0.20.0', false, '>=0.20.0'], ['not a range', false, null], [undefined, false, null],
])('engines.squawk %s gives compatible %s on 0.19.0', async (squawk, compatible, squawkEngine) => {
  registries.packages = [{ name: 'notes', manifest: { engines: { squawk } } }];
  registries.repositories = [{ full_name: 'ann/tools', files: { 'package.json': pluginManifest('tools', { engines: { squawk } }), ...BUILT } }];
  expect((await browse(discovery())).entries).toMatchObject([
    { format: 'npm', compatible, squawkEngine }, { format: 'prebuilt', compatible, squawkEngine },
  ]);
});

describe('what the list leaves out and cleans', () => {
  it('keeps only packages with the keyword and live repositories with the topic', async () => {
    registries.packages = [{ name: 'listed' }, { name: 'other', keywords: ['squawk'] }, { name: 'Not A Name' }, { name: '-rf' }, { name: 'no-version', version: 'latest' }];
    registries.packages.push({ name: '~notes' }, { name: 'notes.tgz' }, { name: '@ann/notes.tar.gz' }, { name: '@ann/notes.tgz' }, { name: 'notes.tar' }, { name: 'notes.tarxgz' });
    registries.repositories = [{ full_name: 'ann/listed' }, { full_name: 'ann/other', topics: ['squawk'] }, { full_name: 'ann/old', archived: true }, { full_name: 'ann/../x' }];
    expect((await browse(discovery())).entries.map(entry => entry.id)).toEqual(['npm:listed', 'github:ann/listed']);
  });

  it('gives only an installSource that a review accepts', async () => {
    registries.packages = ['notes', '@ann/notes', 'notes.js', '-rf', '~notes', 'notes.tar', '@ann/notes.tgz', '@~ann/notes', '@-ann/notes'].map(name => ({ name }));
    registries.repositories = ['ann/tools', 'Ann-1/tools.js', 'ann/tools_2', 'ann/-tools', 'ann/.github', 'ann/tools.tgz'].map(full_name => ({ full_name, files: { 'package.json': pluginManifest('tools'), ...BUILT } }));
    const sources = (await browse(discovery())).entries.map(entry => entry.installSource);
    expect(sources).toEqual(expect.arrayContaining(['@ann/notes', 'https://github.com/ann/-tools', 'https://github.com/ann/.github']));
    expect(sources.filter(source => source === null || !pluginInstallSourceSchema.safeParse(source).success)).toEqual([]);
  });

  it('sends author text as plain text of at most 300 characters', async () => {
    registries.packages = [
      { name: 'marked', description: '<b>Bold</b>\n\u202Etxt.\u2066exe\u0007 \uD800end', manifest: { deprecated: 'Use\u200F another\r\none' } },
      { name: 'long', description: '😀'.repeat(400) }, { name: 'blank', description: ' \u202E\n ' }, { name: 'numeric', description: 7 },
    ];
    const entries = byId((await browse(discovery())).entries);
    expect(entries['npm:marked']).toMatchObject({ description: '<b>Bold</b> txt.exe end', deprecated: 'Use another one' });
    expect(entries['npm:long']!.description).toBe(`${'😀'.repeat(299)}…`);
    expect(entries['npm:blank']!.description).toBeNull();
    expect(entries['npm:numeric']!.description).toBeNull();
  });

  it('sends a query without a character that could add a search qualifier', async () => {
    await browse(discovery(), ' @Ann/notes_1.x-y  user:mallory "a" +b\u0000keywords:evil OR ');
    const words = '@ann/notes_1.x-y user mallory a b keywords evil or';
    expect(registries.take().sort()).toEqual([
      `GET api/search/repositories?q=topic:squawk-plugin ${words}&per_page=100`,
      `GET npm/-/v1/search?text=keywords:squawk-plugin ${words}&size=100`,
    ]);
  });

  it.each([
    ['clock', ['npm:clock', 'npm:timer']], ['CLOCK Time', ['npm:clock', 'npm:timer']], ['wall', ['npm:clock']], ['late', ['npm:timer']], ['clock zzzznope', []], ['zzzznope', []],
  ])('lists for the query "%s" only the npm packages that hold each word', async (query, ids) => {
    registries.packages = [
      { name: 'notes', description: 7 }, { name: 'clock', description: 'Time for you', keywords: ['squawk-plugin', 'Wall'] },
      { name: 'timer', description: `A Clock ${'and more '.repeat(50)}LATE` },
    ];
    expect((await browse(discovery(), query)).entries.map(entry => entry.id).sort()).toEqual(ids);
  });
});

describe('a source that gives no answer', () => {
  const NPM_PLUGIN = { name: 'notes' };
  const GITHUB_PLUGIN = { full_name: 'ann/tools', files: { 'package.json': pluginManifest('tools'), ...BUILT } };
  beforeEach(() => {
    registries.packages = [NPM_PLUGIN];
    registries.repositories = [GITHUB_PLUGIN];
  });

  it.each([
    ['a closed connection', (_request: unknown, response: { destroy(): void }) => { response.destroy(); }],
    ['a server error', (_request: unknown, response: { writeHead(status: number): { end(): void } }) => { response.writeHead(503).end(); }],
    ['an answer that is not JSON', (_request: unknown, response: { end(text: string): void }) => { response.end('<html>'); }],
    ['another JSON shape', (_request: unknown, response: { end(text: string): void }) => { response.end('[]'); }],
    ['a redirect', (_request: unknown, response: { writeHead(status: number, headers: object): { end(): void } }) => { response.writeHead(302, { location: '/npm/-/v1/search' }).end(); }],
    ['a plain 403', (_request: unknown, response: { writeHead(status: number, headers: object): { end(text: string): void } }) => { response.writeHead(403, { 'x-ratelimit-remaining': '7', 'x-ratelimit-reset': '99999999999' }).end('forbidden'); }],
    ['a reply over 1 MiB', (_request: unknown, response: { end(text: string): void }) => { response.end(JSON.stringify({ objects: [], items: [], pad: 'x'.repeat(1024 * 1024) })); }],
  ])('%s makes one source offline and never hides the other', async (_name, handler) => {
    registries.replace('npm', handler as never);
    const npmDown = await browse(discovery());
    expect(npmDown.entries.map(entry => entry.id)).toEqual(['github:ann/tools']);
    expect(npmDown.sources).toMatchObject({
      npm: { state: 'offline', syncedAt: null, refreshing: false, retryAt: new Date(now + MINUTE).toISOString() },
      github: { state: 'ok', syncedAt: new Date(now).toISOString(), retryAt: null },
    });

    rmSync(cache, { recursive: true });
    registries.replace('npm');
    registries.replace('api', handler as never);
    const githubDown = await browse(discovery());
    expect(githubDown.entries.map(entry => entry.id)).toEqual(['npm:notes']);
    expect(githubDown.sources).toMatchObject({ npm: { state: 'ok' }, github: { state: 'offline', syncedAt: null } });
  });

  // With npm held, only GitHub can finish. Freeze both deadlines until its detail reads finish too.
  async function browseUntilLimit(marketplace: PluginDiscovery, limitMs: number) {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    using sync = vi.spyOn(SourceReader.prototype, 'sync');
    try {
      let answered = false;
      const answer = browse(marketplace).then(result => { answered = true; return result; });
      await Promise.race(sync.mock.results.map(result => result.value));
      await vi.advanceTimersByTimeAsync(limitMs - 1);
      expect(answered).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      return await answer;
    } finally { vi.useRealTimers(); }
  }

  it('a request over its time limit makes the source offline', async () => {
    registries.replace('npm', () => undefined);
    const { sources } = await browseUntilLimit(discovery({ requestTimeoutMs: 40 }), 40);
    expect(sources).toMatchObject({ npm: { state: 'offline' }, github: { state: 'ok' } });
  });

  it('a manifest over 256 KiB leaves its entry unchecked', async () => {
    registries.packages = [{ name: 'notes', manifest: { readme: 'x'.repeat(256 * 1024) } }];
    registries.repositories = [{ full_name: 'ann/tools', files: { 'package.json': pluginManifest('tools', { readme: 'x'.repeat(256 * 1024) }), ...BUILT } }];
    expect((await browse(discovery())).entries).toMatchObject([{ format: 'unchecked' }, { format: 'unchecked' }]);
  });

  it('both sources offline: saved results with their time, a rest of 60 seconds, and refresh tries at once', async () => {
    const marketplace = discovery();
    await browse(marketplace);
    const syncedAt = new Date(now).toISOString();
    now += 16 * MINUTE;
    for (const host of ['npm', 'api'] as const) registries.replace(host, (_request, response) => { response.destroy(); });
    const offline = await browse(marketplace, '', true);
    expect(offline.entries).toHaveLength(2);
    expect(offline.sources).toMatchObject({ npm: { state: 'offline', syncedAt }, github: { state: 'offline', syncedAt } });

    registries.take();
    await browse(marketplace);
    expect(registries.take()).toEqual([]);
    registries.replace('npm');
    registries.replace('api');
    expect((await browse(marketplace, '', true)).sources).toMatchObject({ npm: { state: 'ok' }, github: { state: 'ok' } });
  });

  it('waits for the first answer up to the limit, sends what it has, and finishes in the background', async () => {
    const release = registries.hold('npm');
    const marketplace = discovery({ firstAnswerWaitMs: 200 });
    try {
      const first = await browseUntilLimit(marketplace, 200);
      expect(first.entries.map(entry => entry.id)).toEqual(['github:ann/tools']);
      expect(first.sources).toMatchObject({ npm: { state: 'stale', syncedAt: null, refreshing: true }, github: { state: 'ok', refreshing: false } });
    } finally { release(); }
    await settled(marketplace);
    expect((await browse(marketplace)).entries.map(entry => entry.id)).toEqual(['npm:notes', 'github:ann/tools']);
  });
});

describe('a rate limit', () => {
  it.each([
    ['429 with retry-after seconds', 429, { 'retry-after': '120' }, '', 120_000],
    ['429 with a retry-after date', 429, { 'retry-after': new Date(START + 90_000).toUTCString() }, '', 90_000],
    ['429 with no time', 429, {}, '', 60_000],
    ['403 with a used-up limit', 403, { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(START / 1000 + 300) }, '', 300_000],
    ['403 with retry-after', 403, { 'retry-after': '30' }, '', 30_000],
    ['403 with rate-limit text', 403, {}, '{"message":"You have exceeded a secondary rate limit"}', 60_000],
  ])('%s pauses that source only, also for refresh', async (_name, status, headers, body, pauseMs) => {
    registries.packages = [{ name: 'notes' }];
    registries.repositories = [{ full_name: 'ann/tools', files: { 'package.json': pluginManifest('tools'), ...BUILT } }];
    const marketplace = discovery();
    registries.replace('api', (_request, response) => { response.writeHead(status, headers).end(body); });
    const limited = await browse(marketplace);
    expect(limited.entries.map(entry => entry.id)).toEqual(['npm:notes']);
    expect(limited.sources).toMatchObject({ npm: { state: 'ok' }, github: { state: 'rate-limited', refreshing: false, retryAt: new Date(now + pauseMs).toISOString() } });

    registries.replace('api');
    registries.take();
    now += pauseMs - 1;
    expect((await browse(marketplace, '', true)).sources.github.state).toBe('rate-limited');
    expect(registries.take().filter(request => !request.startsWith('GET npm/'))).toEqual([]);
    now += 1;
    expect((await browse(marketplace)).entries.map(entry => entry.id)).toEqual(['npm:notes', 'github:ann/tools']);
  });

  const limits = [['429', 429, { 'retry-after': '120' }], ['403 with retry-after', 403, { 'retry-after': '120' }], ['403 with a used-up limit', 403, { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(START / 1000 + 120) }]] as const;
  const bodies = {
    'never ends': (response: ServerResponse) => { response.write('{'); },
    'is cut off': (response: ServerResponse) => { response.write('{', () => response.destroy()); },
    'is over 1 MiB': (response: ServerResponse) => { response.end('x'.repeat(1024 * 1024 + 1)); },
  };
  it.each(limits.flatMap(limit => (Object.keys(bodies) as Array<keyof typeof bodies>).map(body => [...limit, body] as const)))('%s (%i, %j) pauses the source when its body %s', async (_name, status, headers, body) => {
    registries.replace('api', (_request, response) => { response.writeHead(status, headers); bodies[body](response); });
    const marketplace = discovery({ requestTimeoutMs: 1_000 });
    const paused = { state: 'rate-limited', retryAt: new Date(START + 120_000).toISOString() };
    expect((await browse(marketplace)).sources.github).toMatchObject(paused);
    registries.take();
    expect((await browse(marketplace, '', true)).sources.github).toMatchObject(paused);
    expect(registries.take().filter(request => request.startsWith('GET api/'))).toEqual([]);
  });

  it('refresh skips the rest after a failure, but not the 60-second pause of a rate limit', async () => {
    const marketplace = discovery();
    registries.replace('npm', (_request, response) => { response.destroy(); });
    registries.replace('api', (_request, response) => { response.writeHead(429).end(); });
    const failed = await browse(marketplace);
    const retryAt = new Date(now + MINUTE).toISOString();
    expect(failed.sources).toMatchObject({ npm: { state: 'offline', retryAt }, github: { state: 'rate-limited', retryAt } });
    registries.replace('npm');
    registries.replace('api');
    registries.take();
    expect((await browse(marketplace, '', true)).sources).toMatchObject({ npm: { state: 'ok', retryAt: null }, github: { state: 'rate-limited', retryAt } });
    expect(registries.take()).toEqual(['GET npm/-/v1/search?text=keywords:squawk-plugin&size=100']);
  });

  it('on a detail stops the waiting details of the source', async () => {
    registries.repositories = Array.from({ length: 20 }, (_, index) => ({ full_name: `ann/tool-${index}` }));
    registries.replace('raw', (_request, response) => { response.writeHead(429).end(); });
    const { entries, sources } = await browse(discovery());
    expect(sources.github.state).toBe('rate-limited');
    expect(entries.every(entry => entry.format === 'unchecked')).toBe(true);
    expect(registries.take().filter(request => request.startsWith('GET raw/')).length).toBeLessThanOrEqual(4);
  });
});

it('sends at most 4 requests at a time to one source, and a new search before waiting details', async () => {
  registries.repositories = Array.from({ length: 12 }, (_, index) => ({ full_name: `ann/tool-${index}` }));
  const { githubApi, githubRaw } = registries.endpoints;
  const dispatch = fetch;
  let active = 0;
  let peak = 0;
  using _requests = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = String(input);
    if (!url.startsWith(githubApi) && !url.startsWith(githubRaw)) return dispatch(input, init);
    active += 1;
    peak = Math.max(peak, active);
    try { return await dispatch(input, init); } finally { active -= 1; }
  });
  const waiting: Array<() => void> = [];
  registries.replace('raw', async (_request, response) => { await new Promise<void>(resolve => waiting.push(resolve)); response.writeHead(404).end(); });
  const marketplace = discovery();
  const first = marketplace.browse('', false);
  let second: typeof first;
  try {
    // bound: wait for four detail requests to occupy all the slots.
    await vi.waitFor(() => expect(waiting.length).toBeGreaterThanOrEqual(4), { timeout: 10_000 });
    registries.take();
    second = marketplace.browse('tool-3', false);
    waiting.shift()!();
    // bound: wait for the next GitHub request, regardless of npm progress.
    await vi.waitFor(() => expect(registries.requests.find(request => !request.startsWith('GET npm/')))
      .toBe('GET api/search/repositories?q=topic:squawk-plugin tool-3&per_page=100'), { timeout: 10_000 });
  } finally {
    registries.replace('raw');
    for (const answer of waiting) answer();
  }
  const results = await Promise.all([first, second]);
  for (const result of results) expect(result.sources.github).toMatchObject({ state: 'ok', refreshing: false });
  expect(active).toBe(0);
  expect(peak).toBe(4);
});

describe('saved answers', () => {
  const search = 'GET npm/-/v1/search?text=keywords:squawk-plugin&size=100';
  const manifest = 'GET raw/ann/tools/main/package.json';
  beforeEach(() => {
    registries.packages = [{ name: 'notes' }];
    registries.repositories = [{ full_name: 'ann/tools', files: { 'package.json': pluginManifest('tools'), ...BUILT } }];
  });

  it.each([['', 15], ['notes', 5]])('the search "%s" is fresh for %i minutes, also after a restart', async (query, minutes) => {
    await browse(discovery(), query);
    registries.take();
    now += minutes * MINUTE - 1;
    expect((await browse(discovery(), query)).sources.npm).toMatchObject({ state: 'ok', refreshing: false, syncedAt: new Date(START).toISOString() });
    expect(registries.take()).toEqual([]);
    now += 1;
    expect((await browse(discovery(), query)).sources.npm).toMatchObject({ state: 'stale', refreshing: true });
  });

  it('sends an old answer at once and refreshes it in the background', async () => {
    const marketplace = discovery();
    await browse(marketplace);
    now += 15 * MINUTE;
    registries.packages.push({ name: 'clock' });
    const release = registries.hold('npm');
    const old = await browse(marketplace);
    expect(old.entries.map(entry => entry.id)).toEqual(['npm:notes', 'github:ann/tools']);
    expect(old.sources.npm).toEqual({ state: 'stale', refreshing: true, retryAt: null, syncedAt: new Date(START).toISOString() });
    release();
    await settled(marketplace);
    const { entries, sources } = await browse(marketplace);
    expect(entries.map(entry => entry.id)).toEqual(['npm:notes', 'npm:clock', 'github:ann/tools']);
    expect(sources.npm).toEqual({ state: 'ok', refreshing: false, retryAt: null, syncedAt: new Date(now).toISOString() });
    expect(registries.requests.filter(request => request === search)).toHaveLength(2);
  });

  it('refresh waits for a new search and reads no fresh detail again', async () => {
    const marketplace = discovery();
    await browse(marketplace);
    registries.take();
    registries.packages.push({ name: 'clock' });
    expect((await browse(marketplace, '', true)).entries.map(entry => entry.id)).toContain('npm:clock');
    expect(registries.take().sort()).toEqual(['GET api/search/repositories?q=topic:squawk-plugin&per_page=100', search, 'GET npm/clock/1.0.0'].sort());
  });

  it('reads a repository manifest again after 24 hours with its ETag, and a 304 renews it', async () => {
    const marketplace = discovery();
    await browse(marketplace);
    now += 24 * 60 * MINUTE;
    registries.take();
    await browse(marketplace, '', true);
    const requested = registries.requests.indexOf(manifest);
    expect(registries.headers[requested]!['if-none-match']).toMatch(/^"[0-9a-f]{16}"$/);
    expect(registries.take().filter(request => request.includes('raw/'))).toEqual([manifest]);
    now += 60 * MINUTE;
    expect((await browse(marketplace, '', true)).entries).toContainEqual(expect.objectContaining({ id: 'github:ann/tools', format: 'prebuilt' }));
    expect(registries.take()).not.toContain(manifest);
  });

  it.each([['a new push', { pushed_at: '2026-12-25T09:59:00Z' }], ['another default branch', { default_branch: 'next' }]])('reads a repository again as soon as it has %s', async (_change, changed) => {
    const repository = { full_name: 'ann/tools', files: { 'package.json': pluginManifest('tools') } };
    registries.repositories = [repository];
    const marketplace = discovery();
    expect((await browse(marketplace)).entries.at(-1)).toMatchObject({ format: 'source-only' });
    registries.repositories = [{ ...repository, ...changed, files: { ...repository.files, ...BUILT } }];
    expect((await browse(marketplace, '', true)).entries.at(-1)).toMatchObject({ format: 'prebuilt' });
  });

  const file = () => join(cache, 'plugin-marketplace.db');
  const tables = { damaged: () => writeFileSync(file(), 'not a database, but long enough to have a header of SQLite'),
    'of another schema version': () => { const db = new DatabaseSync(file()); db.exec('PRAGMA user_version = 99'); db.close(); },
    'damaged after its header': () => { const bytes = readFileSync(file()); bytes.fill(0x5a, 100); writeFileSync(file(), bytes); } };
  it.each(Object.keys(tables) as Array<keyof typeof tables>)('a cache file %s is built again', async state => {
    const before = discovery();
    await browse(before);
    before.close();
    tables[state]();
    registries.take();
    const after = discovery();
    expect((await browse(after)).entries).toHaveLength(2);
    expect(registries.take()).toContain(search);
    after.close();
    expect((await browse(discovery())).entries).toHaveLength(2);
    expect(registries.take()).toEqual([]);
  });

  it('a file that another process damages while the cockpit runs is built again', async () => {
    const marketplace = discovery();
    await browse(marketplace);
    const bytes = readFileSync(file());
    writeFileSync(file(), bytes.fill(0x5a));
    expect((await browse(marketplace)).entries).toHaveLength(2);
    now += MINUTE;
    registries.take();
    expect((await browse(marketplace)).entries).toHaveLength(2);
    expect(registries.take()).toEqual([]);
  });

  it('a folder that cannot be written leaves the answers in memory', async () => {
    writeFileSync(cache, 'a file where the folder should be');
    const marketplace = discovery();
    expect((await browse(marketplace)).entries).toHaveLength(2);
    registries.take();
    expect((await browse(marketplace)).entries).toHaveLength(2);
    expect(registries.take()).toEqual([]);
    expect(readFileSync(cache, 'utf8')).toBe('a file where the folder should be');
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('a read-only folder leaves the answers in memory', async () => {
    mkdirSync(cache, { mode: 0o500 });
    try {
      const marketplace = discovery();
      expect((await browse(marketplace)).entries).toHaveLength(2);
      registries.take();
      expect((await browse(marketplace)).entries).toHaveLength(2);
      expect(registries.take()).toEqual([]);
    } finally { chmodSync(cache, 0o700); }
    expect(existsSync(file())).toBe(false);
  });

  it.skipIf(process.platform === 'win32')('keeps the file private', async () => {
    mkdirSync(cache);
    writeFileSync(file(), '');
    chmodSync(file(), 0o644); // Do not let a private umask satisfy the check.
    expect(statSync(file()).mode & 0o777).toBe(0o644);
    await browse(discovery());
    expect(statSync(file()).mode & 0o777).toBe(0o600);
  });
});
