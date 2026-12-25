import type { IncomingMessage, ServerResponse } from 'node:http';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { InstalledPluginSource } from '../../plugin/trust-store.ts';
import { installedTier } from '../discovery/provenance.ts';
import { RegistryFixture } from '../discovery/registry-fixture.testkit.ts';
import { OfficialProof } from './official-proof.ts';

const NAME = '@hearsay-tools/notes';
const COMMIT = 'a'.repeat(40);
const OTHER = 'b'.repeat(40);
const URL = 'https://github.com/hearsay-tools/notes';
const npm = (spec: string, integrity = 'sha512-AAAA'): InstalledPluginSource => ({ kind: 'npm', spec, resolvedName: NAME, integrity });
const git = (ref?: string, url = URL): InstalledPluginSource => ({ kind: 'git', url, ...(ref === undefined ? {} : { ref }), commit: COMMIT });

let registries: RegistryFixture;
let proof: OfficialProof;
beforeEach(async () => { registries = await new RegistryFixture().start(); proof = new OfficialProof({ endpoints: registries.endpoints }); });
afterEach(async () => { proof.close(); await registries.stop(); });
const check = (source: InstalledPluginSource, version = '1.0.0') => proof.check({ source, version });

/** GitHub's answers about one repository: its fields and the commit of each ref that it has. */
function github(refs: Record<string, string>, repository: Record<string, unknown> = {}): void {
  registries.replace('api', (request: IncomingMessage, response: ServerResponse) => {
    const path = decodeURIComponent(request.url!).replace('/api/repos/hearsay-tools/notes', '');
    if (path === '') return void response.end(JSON.stringify({ full_name: 'hearsay-tools/notes', fork: false, ...repository }));
    const commit = refs[path.replace('/commits/', '')];
    response.writeHead(commit === undefined ? 422 : 200).end(commit ?? '{"message":"No commit found"}');
  });
}

describe('npm', () => {
  it.each([
    ['the public package', [{ name: NAME }], '1.0.0', 'sha512-AAAA', 'passed'],
    ['another file under the public version', [{ name: NAME }], '1.0.0', 'sha512-BBBB', 'failed'],
    ['a version that is not public', [{ name: NAME }], '9.9.9', 'sha512-AAAA', 'failed'],
    ['a package that is not public', [], '1.0.0', 'sha512-AAAA', 'failed'],
  ])('%s', async (_name, packages, version, integrity, result) => {
    registries.packages = packages;
    expect(await check(npm(`${NAME}@^1.0.0`, integrity), version)).toBe(result);
    expect(registries.take()).toEqual([`GET npm/${NAME}/${version}`]);
  });
});

describe('GitHub', () => {
  it.each<[string, string | undefined, Record<string, string>, string]>([
    ['the default branch', undefined, { HEAD: COMMIT }, 'passed'],
    ['a moved default branch', undefined, { HEAD: OTHER }, 'failed'],
    ['a branch', 'main', { 'refs/heads/main': COMMIT }, 'passed'],
    ['a branch with a slash', 'feature/one', { 'refs/heads/feature/one': COMMIT }, 'passed'],
    // The API answers 422 for `tags/<name>` of an annotated tag, and the commit for its full name.
    ['a tag', 'v1.0.0', { 'refs/tags/v1.0.0': COMMIT }, 'passed'],
    ['a branch and a tag of one name, with the tag', 'v1', { 'refs/tags/v1': COMMIT, 'refs/heads/v1': OTHER }, 'passed'],
    ['a branch and a tag of one name, with the branch', 'v1', { 'refs/tags/v1': OTHER, 'refs/heads/v1': COMMIT }, 'passed'],
    ['a full branch name', 'refs/heads/x', { 'refs/heads/x': COMMIT }, 'passed'],
    ['a branch name for a tag', 'heads/x', { 'refs/tags/x': COMMIT }, 'failed'],
    ['a tag name for a branch', 'refs/tags/x', { 'refs/heads/x': COMMIT }, 'failed'],
    ['a ref that is gone', 'gone', { HEAD: COMMIT }, 'failed'],
    ['a pull request', 'refs/pull/1/head', { 'refs/pull/1/head': COMMIT, 'pull/1/head': COMMIT }, 'failed'],
    ['a short name of a pull request', 'pull/1/head', { 'pull/1/head': COMMIT }, 'failed'],
    ['a commit, which can be of a fork', COMMIT, { [COMMIT]: COMMIT }, 'failed'],
  ])('%s', async (_name, ref, refs, result) => {
    github(refs);
    expect(await check(git(ref))).toBe(result);
  });

  it.each([
    ['a fork', { fork: true }], ['a repository that moved to another owner', { full_name: 'mallory/notes' }],
  ])('%s is not official', async (_name, repository) => {
    github({ HEAD: COMMIT }, repository);
    expect(await check(git())).toBe('failed');
  });

  it('a repository that does not exist is not official', async () => {
    registries.replace('api', (_request, response) => { response.writeHead(404).end('{}'); });
    expect(await check(git())).toBe('failed');
  });

  // The installed list makes no request, so it must not call official what no review can prove.
  it.each([undefined, 'HEAD', 'main', 'refs/heads/main', 'tags/main', 'refs/pull/1/head', 'pull/1/head', 'refs/notes/x', COMMIT])('the installed list agrees with the review about the ref %s', async ref => {
    github({ HEAD: COMMIT, 'refs/heads/main': COMMIT, 'refs/tags/main': COMMIT, 'refs/pull/1/head': COMMIT, 'pull/1/head': COMMIT, 'refs/notes/x': COMMIT, [COMMIT]: COMMIT });
    expect(await check(git(ref)) === 'passed').toBe(installedTier(git(ref)) === 'official');
  });
});

describe('no answer', () => {
  it.each<[string, (response: ServerResponse) => void]>([
    ['a closed connection', response => { response.destroy(); }],
    ['a server error', response => { response.writeHead(503).end(); }],
    ['a rate limit', response => { response.writeHead(403, { 'x-ratelimit-remaining': '0' }).end('{}'); }],
    ['a redirect', response => { response.writeHead(301, { location: '/api/repositories/1' }).end(); }],
    ['another JSON shape', response => { response.end('[]'); }],
  ])('%s leaves the proof unavailable', async (_name, answer) => {
    for (const host of ['npm', 'api'] as const) registries.replace(host, (_request, response) => { answer(response); });
    expect(await check(npm(NAME))).toBe('unavailable');
    expect(await check(git())).toBe('unavailable');
  });

  it('a late answer or a server stop ends the wait', async () => {
    const release = registries.hold('api');
    const short = new OfficialProof({ endpoints: registries.endpoints, limitMs: 50 });
    expect(await short.check({ source: git(), version: '1.0.0' })).toBe('unavailable');
    short.close();
    const running = check(git());
    proof.close();
    expect(await running).toBe('unavailable');
    release();
  });
});

it.each<[string, InstalledPluginSource]>([
  ['another npm name', npm('notes')], ['another owner', git(undefined, 'https://github.com/ann/notes')], ['another host', git(undefined, 'https://git.example/hearsay-tools/notes')],
  ['a folder', { kind: 'folder', spec: '/srv/hearsay-tools/notes' }],
])('%s claims nothing and causes no request', async (_name, source) => {
  expect(await check(source)).toBe('not-claimed');
  expect(registries.take()).toEqual([]);
});
