import { RUN_STATUS } from '@open-mercato/cezar-contract/test-factories.testkit';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { forgeForPullRequest, pullRequestWebUrl, registerForge, sealForges } from '../core/forge-registry.ts';
import { githubForge } from '../features/github/github-forge.ts';
import { fakeForge, FAKE_FORGE_HOST } from '../server/forge-fixture.testkit.ts';
import { RunStore } from './store.ts';
import { seedRuns } from './run-store.testkit.ts';

/**
 * PR URLs come from the forge of the PR identity's own host (spec 2026-11-28-forge-plugin-seam
 * § URLs of a PR on another host); with no such forge, the stored URL; with neither, the
 * `github.com` form.
 */
const fake = fakeForge();
registerForge(githubForge);
registerForge(fake);
sealForges();

// real-clock: the creation time is a stored fact; nothing compares it with the clock.
const CREATED_AT = '2026-11-01T00:00:00.000Z';
const cleanup: Array<() => void> = [];
afterEach(() => cleanup.splice(0).forEach(fn => fn()));

it('builds a PR URL with the forge of its host, else the stored URL, else the github.com form', () => {
  expect(forgeForPullRequest({ host: FAKE_FORGE_HOST, owner: 'o', repo: 'r' })).toBe(fake);
  expect(forgeForPullRequest({ owner: 'o', repo: 'r' })).toBe(githubForge);
  expect(pullRequestWebUrl({ host: FAKE_FORGE_HOST, owner: 'o', repo: 'r', number: 7 }, 'https://git.example.com/o/r/pull/7')).toBe('https://git.example.com/o/r/pulls/7');
  expect(pullRequestWebUrl({ owner: 'o', repo: 'r', number: 7 })).toBe('https://github.com/o/r/pull/7');
  expect(pullRequestWebUrl({ host: 'unknown.example.com', owner: 'o', repo: 'r', number: 7 }, 'https://unknown.example.com/o/r/pull/7')).toBe('https://unknown.example.com/o/r/pull/7');
  expect(pullRequestWebUrl({ host: 'unknown.example.com', owner: 'o', repo: 'r', number: 7 })).toBeUndefined();
});

it('links an archive blocker for a PR on the fake forge\'s host to that forge\'s /pulls/N URL', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cez-archive-link-')), dir = join(root, '.ai/squawk');
  const id = randomUUID();
  // The task stored the `/pull/N` form; the forge writes `/pulls/N`.
  const stored = `https://${FAKE_FORGE_HOST}/o/r/pull/7`;
  seedRuns(dir, [{ id, task: 'task', title: 'task', workflow: 'quick-task', status: RUN_STATUS.review, steps: [], createdAt: CREATED_AT,
    archived: false, tokensUsed: 0, pullRequests: [{ number: 7, url: stored, source: 'created' }] }]);
  const store = RunStore.open(dir, { keepLive: true, maintenance: true });
  cleanup.push(() => { store.close(); rmSync(root, { recursive: true, force: true }); });
  await store.archive.prepareArchiveOnMerge(id);
  const snapshot = store.archive.archiveOnMergeSnapshot(id, `https://${FAKE_FORGE_HOST}/o/r`, () => false)!;

  store.archive.archiveMergeBlocker(snapshot, snapshot.pullRequests[0]!, `https://${FAKE_FORGE_HOST}/o/r`);

  expect(store.getRun(id)?.archiveBlocker).toMatchObject({ runId: id, pullRequestUrl: 'https://git.example.com/o/r/pulls/7' });
});
