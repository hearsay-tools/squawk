import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { githubPrFactsSchema } from '@open-mercato/cezar-contract/github';
import type { ForgeCheck, ForgeChecksObservation } from '../core/forge-pr-wait.ts';
import { ForgeRateLimitedError, type ForgeDefinition, type ForgePrOverview } from '../core/forge-registry.ts';
import { Home } from '../home/home.ts';
import { ForgeCacheCoordinator, invalidateForgeCacheForMutation, wrapCachedProjectForge, type CachedForgeClient } from './forge-cache-client.ts';
import { ForgeCacheStore } from './forge-cache-store.ts';
import { fakeForge, FAKE_FORGE_REMOTE, openedForge } from './forge-fixture.testkit.ts';
import { readForgePrFacts } from './forge-pr-facts.ts';

/** The live facts of a merge card (spec 2026-12-22-decision-cards §1): each is read alone. */

const HEAD = 'a'.repeat(40);
const OVERVIEW = {
  size: { available: true, files: 2, additions: 3, deletions: 1, areas: [{ path: 'src', lines: 4 }] },
  reviews: { available: true, approvedBy: ['ada'], changesRequestedBy: [] },
  threads: { available: true, total: 1, read: 1, unresolved: 1 },
} as const;
const overview = (patch: Partial<ForgePrOverview> = {}): ForgePrOverview => ({
  size: Promise.resolve({ files: 2, additions: 3, deletions: 1, areas: [{ path: 'src', lines: 4 }] }),
  reviews: Promise.resolve({ approvedBy: ['ada'], changesRequestedBy: [] }),
  threads: Promise.resolve({ total: 1, read: 1, unresolved: 1 }),
  ...patch,
});
const check = (name: string, bucket: ForgeCheck['bucket'], required?: boolean): ForgeCheck =>
  ({ name, bucket, state: bucket, link: `https://ci.example.com/${name}`, ...(required === undefined ? {} : { required }) });

function setup(patch: { readChecks?: ForgeDefinition['readChecks'] | null; prOverview?: (() => ForgePrOverview) | null } = {}) {
  const observed: ForgeChecksObservation = { headSha: HEAD, checks: [check('ci', 'pass', true)] };
  const prOverview = patch.prOverview === undefined ? vi.fn(() => overview()) : patch.prOverview;
  const readChecks = patch.readChecks === undefined ? vi.fn(async () => observed) : patch.readChecks;
  const forge = fakeForge({ client: prOverview ? { prOverview } : {} });
  forge.pulls.set(7, { number: 7, state: 'open', headSha: HEAD.toUpperCase(), headRef: 'cez/a', baseRef: 'main' });
  const definition = Object.assign(forge, readChecks ? { readChecks } : {});
  return { forge, prOverview, readChecks, projectForge: openedForge(definition, '/repo', FAKE_FORGE_REMOTE) };
}

describe('readForgePrFacts', () => {
  it('counts checks of the head by requirement and names the failing ones, required first', async () => {
    const readChecks = vi.fn(async (): Promise<ForgeChecksObservation> => ({ headSha: HEAD, checks: [
      check('lint', 'fail', false), check('ci', 'pass', true), check('e2e', 'cancel', true), check('docs', 'skipping'), check('size', 'pending', false),
    ] }));
    const facts = await readForgePrFacts(setup({ readChecks }).projectForge, 7);
    expect(githubPrFactsSchema.parse(facts)).toEqual(facts);
    expect(facts).toEqual({
      number: 7,
      head: { available: true, sha: HEAD },
      checks: {
        available: true,
        required: { passing: 1, failing: 1, pending: 0, skipped: 0 },
        optional: { passing: 0, failing: 1, pending: 1, skipped: 1 },
        failing: [{ name: 'e2e', required: true, url: 'https://ci.example.com/e2e' }, { name: 'lint', required: false, url: 'https://ci.example.com/lint' }],
      },
      ...OVERVIEW,
    });
    expect(readChecks).toHaveBeenCalledWith({ prUrl: 'https://git.example.com/o/r/pulls/7', repository: 'o/r', prNumber: 7, headSha: HEAD }, expect.any(AbortSignal), undefined);
  });

  it('a failed checks read leaves the other facts', async () => {
    const facts = await readForgePrFacts(setup({ readChecks: async () => { throw new Error('HTTP 502'); } }).projectForge, 7);
    expect(facts).toEqual({ number: 7, head: { available: true, sha: HEAD }, checks: { available: false, reason: 'HTTP 502' }, ...OVERVIEW });
  });

  it('an unknown head makes the checks unavailable too, and leaves the rest', async () => {
    const { forge, projectForge, readChecks } = setup();
    forge.pulls.clear();
    const facts = await readForgePrFacts(projectForge, 7);
    expect(facts).toMatchObject({ head: { available: false, reason: 'no PR 7' }, checks: { available: false, reason: 'no PR 7' }, ...OVERVIEW });
    expect(readChecks).not.toHaveBeenCalled();
  });

  it.each(['size', 'reviews', 'threads'] as const)('a failed or endless %s read ends alone', async (fact) => {
    const whole = { number: 7, head: { available: true, sha: HEAD }, ...OVERVIEW };
    const failed = setup({ prOverview: () => overview({ [fact]: Promise.reject(new Error('boom')) }) });
    expect(await readForgePrFacts(failed.projectForge, 7)).toMatchObject({ ...whole, [fact]: { available: false, reason: 'boom' } });
    const endless = setup({ prOverview: () => overview({ [fact]: new Promise(() => {}) }) });
    expect(await readForgePrFacts(endless.projectForge, 7, 20)).toMatchObject({ ...whole, [fact]: { available: false, reason: 'The read took too long.' } });
  });

  it('an overview that throws makes its three facts unavailable, and leaves the rest', async () => {
    const facts = await readForgePrFacts(setup({ prOverview: () => { throw new Error('no session'); } }).projectForge, 7);
    const unread = { available: false, reason: 'no session' };
    expect(facts).toMatchObject({ head: { available: true, sha: HEAD }, checks: { available: true }, size: unread, reviews: unread, threads: unread });
  });

  it('an overview that throws a rate limit ends every read', async () => {
    const { projectForge } = setup({ prOverview: () => { throw new ForgeRateLimitedError('slow down'); } });
    await expect(readForgePrFacts(projectForge, 7)).rejects.toBeInstanceOf(ForgeRateLimitedError);
  });

  it('a read that never answers ends alone', async () => {
    const facts = await readForgePrFacts(setup({ readChecks: () => new Promise(() => {}) }).projectForge, 7, 20);
    expect(facts).toMatchObject({ checks: { available: false, reason: 'The read took too long.' }, ...OVERVIEW });
  });

  it('a forge without the reads leaves their facts out', async () => {
    expect(await readForgePrFacts(setup({ readChecks: null, prOverview: null }).projectForge, 7)).toEqual({ number: 7, head: { available: true, sha: HEAD } });
    expect(await readForgePrFacts(setup({ prOverview: null }).projectForge, 7)).not.toHaveProperty('size');
  });

  it('a rate limit ends every read', async () => {
    let stopped = false;
    const { projectForge } = setup({
      readChecks: (_pr, signal) => new Promise(() => { signal.addEventListener('abort', () => { stopped = true; }); }),
      prOverview: () => overview({ reviews: new Promise((_resolve, reject) => { setImmediate(() => reject(new ForgeRateLimitedError('slow down'))); }) }),
    });
    await expect(readForgePrFacts(projectForge, 7)).rejects.toBeInstanceOf(ForgeRateLimitedError);
    expect(stopped).toBe(true);
  });
});

describe('cached pull request facts', () => {
  let dir: string;
  let store: ForgeCacheStore;
  let coordinator: ForgeCacheCoordinator;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'hsq-pr-facts-'));
    store = new ForgeCacheStore({ home: Home.sandbox(join(dir, 'home')) });
    coordinator = new ForgeCacheCoordinator(store);
  });
  afterEach(() => {
    coordinator.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('serves a fresh answer from the cache, reads again on refresh and after a mutation', async () => {
    const { projectForge, prOverview } = setup();
    const client = wrapCachedProjectForge(projectForge, dir, coordinator).client as CachedForgeClient;
    const first = await client.prFacts(7);
    expect(first).toMatchObject({ available: true, facts: { number: 7 } });
    expect(await client.prFacts(7)).toEqual(first);
    expect(prOverview).toHaveBeenCalledTimes(1);
    await client.prFacts(7, { refresh: true });
    expect(prOverview).toHaveBeenCalledTimes(2);
    invalidateForgeCacheForMutation(coordinator, projectForge, dir, { kind: 'branchPushed', prNumbers: [7] });
    await client.prFacts(7);
    expect(prOverview).toHaveBeenCalledTimes(3);
  });

  it('does not keep an answer without a head', async () => {
    const { forge, projectForge, prOverview } = setup();
    forge.pulls.clear();
    const client = wrapCachedProjectForge(projectForge, dir, coordinator).client as CachedForgeClient;
    expect(await client.prFacts(7)).toMatchObject({ available: true, facts: { head: { available: false } } });
    await client.prFacts(7);
    expect(prOverview).toHaveBeenCalledTimes(2);
  });
});
