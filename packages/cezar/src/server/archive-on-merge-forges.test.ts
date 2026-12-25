import { RUN_STATUS } from '@open-mercato/cezar-contract/test-factories.testkit';
import type { ArchivePullRequestIdentity } from '@open-mercato/cezar-contract';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ForgeRateLimitedError, type ForgeDefinition } from '../core/forge-registry.ts';
import { RunStore } from '../runs/store.ts';
import { seedRuns } from '../runs/run-store.testkit.ts';
import { pullRequestHost } from '../runs/pull-requests.ts';
import { ArchiveOnMergeCoordinator, mergedPullRequestsByHost } from './archive-on-merge.ts';
import { fakeForge, FAKE_FORGE_HOST, type FakeForge } from './forge-fixture.testkit.ts';

// real-clock: the creation and merge times are stored facts; nothing compares them with the clock.
const MERGED_AT = '2026-11-28T00:00:00.000Z';

/** Archive-on-merge asks each host's forge (spec 2026-11-28-forge-plugin-seam, S3). */
const forgesByHost = (...forges: FakeForge[]) => (identity: ArchivePullRequestIdentity): ForgeDefinition | null =>
  forges.find(forge => forge.matchRemote({ host: pullRequestHost(identity), owner: identity.owner, repo: identity.repo })) ?? null;

const merge = (forge: FakeForge, number: number) =>
  forge.pulls.set(number, { number, state: 'merged', headSha: 'a'.repeat(40), headRef: 'cez/x', baseRef: 'main', mergedAt: MERGED_AT });

describe('mergedPullRequestsByHost', () => {
  it('sends one batch per host, only that host\'s PRs, and never asks for a host no forge serves', async () => {
    const custom = fakeForge(), github = fakeForge({ id: 'gh', host: 'github.com' });
    merge(custom, 7); merge(github, 9);
    const identities: ArchivePullRequestIdentity[] = [
      { host: FAKE_FORGE_HOST, owner: 'o', repo: 'r', number: 7 },
      { owner: 'o', repo: 'r', number: 9 },
      { host: 'unknown.example.com', owner: 'o', repo: 'r', number: 7 },
      { host: FAKE_FORGE_HOST, owner: 'o', repo: 'r', number: 8 },
    ];

    const merged = await mergedPullRequestsByHost(identities, new AbortController().signal, () => undefined, forgesByHost(custom, github));

    expect(custom.mergedBatches).toEqual([[identities[0], identities[3]]]);
    expect(github.mergedBatches).toEqual([[identities[1]]]);
    expect(merged).toEqual([{ ...identities[0], mergedAt: MERGED_AT }, { ...identities[1], mergedAt: MERGED_AT }]);
  });

  it('sends each PR to the forge that serves its repository when two forges share a host', async () => {
    const first = fakeForge({ id: 'first' }), second = fakeForge({ id: 'second' });
    merge(first, 7); merge(second, 8);
    const a = { host: FAKE_FORGE_HOST, owner: 'team-a', repo: 'r', number: 7 }, b = { host: FAKE_FORGE_HOST, owner: 'team-b', repo: 'r', number: 8 };
    const forgeFor = (identity: ArchivePullRequestIdentity) => identity.owner === 'team-a' ? first : second;

    const merged = await mergedPullRequestsByHost([a, b], new AbortController().signal, () => undefined, forgeFor);

    expect(first.mergedBatches).toEqual([[a]]);
    expect(second.mergedBatches).toEqual([[b]]);
    expect(merged).toEqual([{ ...a, mergedAt: MERGED_AT }, { ...b, mergedAt: MERGED_AT }]);
  });

  it('counts an answer only for a PR its host was asked about, under the asked identity', async () => {
    const custom = fakeForge();
    vi.spyOn(custom, 'mergedPullRequests').mockResolvedValue([
      { owner: 'O', repo: 'R', number: 7, mergedAt: MERGED_AT },
      { owner: 'o', repo: 'r', number: 99, mergedAt: MERGED_AT },
    ]);
    const asked = { host: FAKE_FORGE_HOST, owner: 'o', repo: 'r', number: 7 };

    expect(await mergedPullRequestsByHost([asked], new AbortController().signal, () => undefined, forgesByHost(custom))).toEqual([{ ...asked, mergedAt: MERGED_AT }]);
  });
});

describe('archive-on-merge on a custom forge host', () => {
  const dirs: string[] = [], stores: RunStore[] = [];
  afterEach(() => { stores.splice(0).forEach(s => s.close()); dirs.splice(0).forEach(d => rmSync(d, { recursive: true, force: true })); });

  function fixture(url: string, lookup: ConstructorParameters<typeof ArchiveOnMergeCoordinator>[0]['lookup']) {
    const root = mkdtempSync(join(tmpdir(), 'cez-archive-forges-')); dirs.push(root);
    const id = randomUUID(), dataDir = join(root, '.ai/squawk');
    seedRuns(dataDir, [{ id, task: 'task', title: 'task', workflow: 'quick-task', status: RUN_STATUS.review, steps: [], createdAt: '2026-11-01T00:00:00.000Z',
      archived: false, tokensUsed: 0, pullRequestUrl: url, pullRequests: [{ number: 7, url, source: 'created' }] }]);
    const store = RunStore.open(dataDir, { keepLive: true, maintenance: true }); stores.push(store);
    const coordinator = new ArchiveOnMergeCoordinator({
      projects: async () => [{ id: 'p', root, status: 'ok' }],
      enabled: async () => true,
      repository: async () => `https://${FAKE_FORGE_HOST}/o/r`,
      withStore: async (_project, work) => work(store, () => false, () => true),
      lookup,
    });
    return { coordinator, store, id };
  }

  it('archives a family whose PR the forge of its host reports merged', async () => {
    const custom = fakeForge(); merge(custom, 7);
    const f = fixture(`https://${FAKE_FORGE_HOST}/o/r/pulls/7`, (_root, identities, signal) => mergedPullRequestsByHost(identities, signal, () => undefined, forgesByHost(custom)));

    await f.coordinator.tick();

    expect(custom.mergedBatches).toEqual([[{ host: FAKE_FORGE_HOST, owner: 'o', repo: 'r', number: 7 }]]);
    expect(f.store.getRun(f.id)).toMatchObject({ archived: true });
  });

  it('keeps a family visible with the missing-evidence blocker when no forge serves its PR host', async () => {
    const f = fixture('https://unknown.example.com/o/r/pulls/7', (_root, identities, signal) => mergedPullRequestsByHost(identities, signal, () => undefined, forgesByHost(fakeForge())));

    await f.coordinator.tick();

    expect(f.store.getRun(f.id)).toMatchObject({ archived: false, archiveBlocker: {
      message: expect.stringContaining('not confirmed merged'), pullRequestUrl: 'https://unknown.example.com/o/r/pulls/7',
    } });
  });

  it('pauses on a forge rate limit: no blocker and no failure backoff', async () => {
    const custom = fakeForge(); merge(custom, 7);
    const lookup = vi.fn<ConstructorParameters<typeof ArchiveOnMergeCoordinator>[0]['lookup']>()
      .mockRejectedValueOnce(new ForgeRateLimitedError('the forge is rate limiting'))
      .mockImplementation((_root, identities, signal) => mergedPullRequestsByHost(identities, signal, () => undefined, forgesByHost(custom)));
    const f = fixture(`https://${FAKE_FORGE_HOST}/o/r/pulls/7`, lookup);

    await f.coordinator.tick();
    expect(f.store.getRun(f.id)?.archiveBlocker).toBeUndefined();
    await f.coordinator.tick();

    expect(lookup).toHaveBeenCalledTimes(2);
    expect(f.store.getRun(f.id)?.archived).toBe(true);
  });
});
