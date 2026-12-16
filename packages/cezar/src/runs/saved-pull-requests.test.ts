import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';

import { archivePullRequests, ownPullRequestNumbers, pullRequestKey } from './pull-requests.ts';
import { seedRuns } from './run-store.testkit.ts';
import { RunStore } from './store.ts';

/**
 * Saved `github.com` PR records stay readable when PR URLs widen to other hosts
 * (hearsay-tools/squawk#4472). The fixture holds records that the store wrote at `7a3052996`,
 * before the change, and what that code read back from them: the decoded run, its archive
 * identities and keys, its own PR numbers and its archive fingerprint. This code must read the
 * same values. The `receipt` run was archived on merge and restored, so its saved fingerprint
 * must still suppress a second automatic archive.
 */
interface SavedPullRequestsFixture {
  repo: string;
  ids: Record<string, string>;
  saved: unknown[];
  read: Record<string, { decoded: unknown; identities: unknown; keys: string[] | null; ownNumbers: number[]; fingerprint: string | null }>;
}
const fixture = JSON.parse(readFileSync(new URL('./__fixtures__/saved-pull-requests-7a3052996.json', import.meta.url), 'utf8')) as SavedPullRequestsFixture;

let dataDir: string;
beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'cez-saved-prs-'));
  seedRuns(dataDir, fixture.saved);
});
afterEach(() => rmSync(dataDir, { recursive: true, force: true }));

it.each(Object.keys(fixture.ids))('reads the saved %s run with the identities and keys it had before', (name) => {
  const store = RunStore.open(dataDir, { keepLive: true });
  try {
    const run = store.getRun(fixture.ids[name]!)!;
    const expected = fixture.read[name]!;
    expect(run.squawkCode).toEqual(store.codes.squawkCode(run.id));
    expect(JSON.parse(JSON.stringify({ ...run, squawkCode: undefined }))).toEqual(expected.decoded);
    const identities = archivePullRequests([run], fixture.repo);
    expect(identities ?? null).toEqual(expected.identities);
    expect(identities?.map(pullRequestKey) ?? null).toEqual(expected.keys);
    expect(ownPullRequestNumbers(run, fixture.repo)).toEqual(expected.ownNumbers);
    expect(store.archive.archiveOnMergeSnapshot(run.id, fixture.repo)?.fingerprint ?? null).toBe(expected.fingerprint);
  } finally {
    store.close();
  }
});
