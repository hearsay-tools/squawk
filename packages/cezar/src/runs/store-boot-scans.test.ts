// real-clock: fixed ISO fixture timestamps only; no clock-dependent assertions.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { RUN_STATUS } from '@open-mercato/cezar-contract/test-factories.testkit';
import { RunDatabase, RUNS_DB_FILE } from './run-database.ts';
import { encodeRunRow } from './run-row.ts';
import { seedRuns, overwriteRunColumns } from './run-store.testkit.ts';
import { readRunIndexFromDisk } from './run-index.ts';
import { decodeRunRecord, RunStore, type RunRecord } from './store.ts';
import * as ownership from '../server/cockpit-ownership.ts';
import { AUTOMATION_ORIGIN_HEAL_COMPLETE_KEY, AUTOMATION_ORIGIN_HEAL_SQL, LEGACY_REFERENCE_HEAL_SQL, REPORT_HEADLINE_HEAL_COMPLETE_KEY, REPORT_HEADLINE_HEAL_SQL } from './store-open.ts';

const fence = vi.hoisted(() => ({ refused: false }));
vi.mock('../server/cockpit-ownership.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof ownership>();
  return { ...actual, projectWriteRefused: (dataDir: string) => fence.refused || actual.projectWriteRefused(dataDir) };
});

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'boot-scans-')); });
afterEach(() => { fence.refused = false; vi.restoreAllMocks(); rmSync(dir, { recursive: true, force: true }); });
const record = (id: string, extra: Partial<RunRecord> = {}): RunRecord => decodeRunRecord(JSON.stringify({
  id, title: id, workflow: 'build', task: 'research', status: RUN_STATUS.done,
  createdAt: '2026-09-01T00:00:00Z', tokensUsed: 0, archived: false, steps: [], ...extra,
}))!;
function database<T>(read: (db: RunDatabase) => T): T {
  const db = RunDatabase.open(join(dir, RUNS_DB_FILE));
  try { return read(db); } finally { db.close(); }
}
const meta = (key: string) => database(db => db.getMeta(key));
const openClose = () => { const store = RunStore.open(dir); store.close(); };

it('heals automation summaries before recording completion, then skips the data scan', () => {
  const run = record('auto', { automationTrigger: {
    automationId: 'nightly', automationRevision: 1, receiptId: 'r', trigger: 'manual', occurrenceAt: '2026-10-05T00:00:00.000Z',
  } });
  seedRuns(dir, [run]);
  const summary = JSON.parse(encodeRunRow(run).summary);
  delete summary.automationId;
  overwriteRunColumns(dir, run.id, { summary: JSON.stringify(summary) });
  const scan = vi.spyOn(RunDatabase.prototype, 'listWhere');
  const store = RunStore.open(dir);
  expect(meta(AUTOMATION_ORIGIN_HEAL_COMPLETE_KEY)).toBeUndefined();
  store.close();
  expect(database(db => JSON.parse(db.get(run.id)!.summary).automationId)).toBe('nightly');
  openClose();
  expect(meta(AUTOMATION_ORIGIN_HEAL_COMPLETE_KEY)).toBe('1');
  scan.mockClear();
  openClose();
  expect(scan.mock.calls.some(([sql]) => sql === AUTOMATION_ORIGIN_HEAL_SQL)).toBe(false);
});

it('heals a finished summary saved before it carried the report headline, once (hearsay-tools/squawk#5702)', () => {
  const reported = record('reported', { report: { headline: 'Half done', updatedAt: '2026-12-22T10:00:00.000Z', fingerprint: { pullRequests: [], workers: [] } } });
  const plain = record('plain');
  seedRuns(dir, [reported, plain]);
  const { reportHeadline, ...older } = JSON.parse(encodeRunRow(reported).summary);
  expect(reportHeadline).toBe('Half done');
  overwriteRunColumns(dir, reported.id, { summary: JSON.stringify(older) });
  const revision = database(db => db.get(plain.id)!.revision);
  const store = RunStore.open(dir);
  expect(store.queries.listRunSummaries().runs.map(run => [run.id, run.reportHeadline]).sort()).toEqual([['plain', undefined], ['reported', 'Half done']]);
  store.close();
  expect(readRunIndexFromDisk(dir).runs.find(run => run.id === reported.id)?.reportHeadline).toBe('Half done');
  expect(database(db => db.get(plain.id)!.revision)).toBe(revision);
  openClose();
  expect(meta(REPORT_HEADLINE_HEAL_COMPLETE_KEY)).toBe('1');
  const scan = vi.spyOn(RunDatabase.prototype, 'listWhere');
  openClose();
  expect(scan.mock.calls.some(([sql]) => sql === REPORT_HEADLINE_HEAL_SQL)).toBe(false);
});

it('stamps unchanged PR checks by revision, retries after writes, and still restores lost references', () => {
  const unchanged = record('unchanged', { markerRefs: { pr: 9 } });
  const restored = record('restored', { markerRefs: { pr: 9 }, pullRequestUrl: 'https://github.com/o/r/pull/9',
    referencedPrCandidates: ['https://github.com/o/r/pull/4'] });
  seedRuns(dir, [unchanged, restored]);
  const revision = database(db => db.get(unchanged.id)!.revision);
  openClose();
  expect(meta('pr-reference-heal:unchanged')).toBe(String(revision));
  expect(database(db => JSON.parse(db.get(restored.id)!.data).referencedPullRequestUrl)).toBe('https://github.com/o/r/pull/4');
  const scan = vi.spyOn(RunDatabase.prototype, 'listWhere');
  openClose();
  expect(scan.mock.results.filter((_, i) => scan.mock.calls[i]![0] === LEGACY_REFERENCE_HEAL_SQL)
    .flatMap(result => result.value).map(row => row.id)).not.toContain('unchanged');
  database(db => db.transaction({ upserts: [encodeRunRow(unchanged)], deletes: [] }));
  scan.mockClear();
  openClose();
  expect(scan.mock.results.filter((_, i) => scan.mock.calls[i]![0] === LEGACY_REFERENCE_HEAL_SQL)
    .flatMap(result => result.value).map(row => row.id)).toContain('unchanged');
  expect(meta('pr-reference-heal:unchanged')).toBe(String(database(db => db.get(unchanged.id)!.revision)));
});

it('verifies again a row that a scope stamp written before host-aware corroboration passed (hearsay-tools/squawk#4472)', () => {
  const handle = { owner: 'local', name: 'repo' };
  const url = 'https://github.com/foreign/repo/pull/7';
  const foreign = record('foreign', { task: 'review https://git.example.com/foreign/repo/pulls/7', referencedPullRequestUrl: url, referencedPrCandidates: [url] });
  seedRuns(dir, [foreign]);
  const revision = database(db => db.get(foreign.id)!.revision);
  database(db => db.transaction({ upserts: [], deletes: [], meta: { 'repo-scope:foreign': `local/repo@${revision}` } }));
  expect(readRunIndexFromDisk(dir, { handle }).runs.find(run => run.id === 'foreign')?.referencedPullRequestUrl).toBeUndefined();
  const store = RunStore.open(dir);
  store.repoScope.setRepoHandle(handle);
  expect(store.queries.listRunSummaries().runs.find(run => run.id === 'foreign')?.referencedPullRequestUrl).toBeUndefined();
  store.close();
});

it('loads only foreign records, caches corroborated scope, and invalidates by handle and revision', () => {
  const handle = { owner: 'Local', name: 'Repo' };
  const foreign = record('foreign', { task: 'review foreign/repo', referencedPullRequestUrl: 'https://github.com/foreign/repo/pull/42' });
  const local = record('local', { referencedPullRequestUrl: 'https://github.com/local/repo/pull/43' });
  seedRuns(dir, [foreign, local]);
  const store = RunStore.open(dir);
  const scan = vi.spyOn(RunDatabase.prototype, 'listWhere');
  const keys = vi.spyOn(RunDatabase.prototype, 'listKeysWhere');
  const summaries = vi.spyOn(RunDatabase.prototype, 'getSummaries');
  const full = vi.spyOn(RunDatabase.prototype, 'getMany');
  store.repoScope.setRepoHandle(handle);
  expect(scan).not.toHaveBeenCalled();
  expect(keys).toHaveBeenCalled();
  expect(summaries).toHaveBeenCalled();
  expect(full.mock.calls.flatMap(([ids]) => ids)).toEqual(['foreign']);
  const revision = database(db => db.get(foreign.id)!.revision);
  expect(meta('repo-scope:foreign')).toBe(`v2 github.com/local/repo@${revision}`);
  full.mockClear();
  store.repoScope.setRepoHandle({ owner: 'local', name: 'repo' });
  expect(full.mock.calls.flatMap(([ids]) => ids)).toEqual([]);
  store.close();
  full.mockClear();
  const reopened = RunStore.open(dir);
  reopened.repoScope.setRepoHandle(handle);
  expect(full.mock.calls.flatMap(([ids]) => ids)).toEqual([]);
  full.mockClear();
  expect(readRunIndexFromDisk(dir, { handle }).runs.find(run => run.id === 'foreign')?.referencedPullRequestUrl).toBe(foreign.referencedPullRequestUrl);
  expect(full.mock.calls.flatMap(([ids]) => ids)).toEqual([]);
  reopened.close();
  database(db => db.transaction({ upserts: [encodeRunRow(foreign)], deletes: [] }));
  const changed = RunStore.open(dir);
  full.mockClear();
  changed.repoScope.setRepoHandle(handle);
  expect(full.mock.calls.flatMap(([ids]) => ids)).toEqual(['foreign']);
  full.mockClear();
  changed.repoScope.setRepoHandle({ owner: 'another', name: 'repo' });
  expect(full.mock.calls.flatMap(([ids]) => ids)).toContain('foreign');
  changed.close();
});

it('commits nothing while opening a clean database and writes the heal stamps at close', () => {
  seedRuns(dir, [record('clean', { markerRefs: { pr: 9 } })]);
  const revision = database(db => db.get('clean')!.revision);
  const commits = vi.spyOn(RunDatabase.prototype, 'transaction');
  const store = RunStore.open(dir);
  expect(commits).not.toHaveBeenCalled();
  expect(meta(AUTOMATION_ORIGIN_HEAL_COMPLETE_KEY)).toBeUndefined();
  expect(meta('pr-reference-heal:clean')).toBeUndefined();
  store.close();
  expect(meta(AUTOMATION_ORIGIN_HEAL_COMPLETE_KEY)).toBe('1');
  expect(meta('pr-reference-heal:clean')).toBe(String(revision));
  const scan = vi.spyOn(RunDatabase.prototype, 'listWhere');
  openClose();
  expect(scan.mock.calls.some(([sql]) => sql === AUTOMATION_ORIGIN_HEAL_SQL)).toBe(false);
});

it('writes no heal stamps at close once a migration fence refuses project writes', () => {
  seedRuns(dir, [record('fenced', { markerRefs: { pr: 9 } })]);
  const store = RunStore.open(dir);
  fence.refused = true;
  store.close();
  fence.refused = false;
  expect(meta(AUTOMATION_ORIGIN_HEAL_COMPLETE_KEY)).toBeUndefined();
  expect(meta('pr-reference-heal:fenced')).toBeUndefined();
});

it('keeps link repairs on held runs across restarts without touching clean runs (hearsay-tools/squawk#3652)', () => {
  const handle = { owner: 'local', name: 'repo' };
  const foreignPr = 'https://github.com/other/repo/pull/5';
  const foreignIssue = 'https://github.com/other/repo/issues/12';
  const localPr = 'https://github.com/local/repo/pull/99';
  const localIssue = 'https://github.com/local/repo/issues/44';
  const prHeld = record('pr-held', {
    status: RUN_STATUS.running,
    pullRequestUrl: localPr,
    markerRefs: { pr: 99 },
    referencedPullRequestUrl: foreignPr,
    referencedPrCandidates: [foreignPr],
  });
  const issueHeld = record('issue-held', {
    status: RUN_STATUS.running,
    task: 'Fix issue #12',
    issueNumber: 12,
    markerRefs: { issue: 12 },
    referencedIssueUrl: foreignIssue,
    referencedIssueCandidates: [foreignIssue],
  });
  const plainHeld = record('plain-held', {
    status: RUN_STATUS.running,
    referencedPullRequestUrl: foreignPr,
    referencedPrCandidates: [foreignPr],
    pullRequests: [{ number: 5, url: foreignPr, source: 'declared' }],
  });
  const cleanHeld = record('clean-held', {
    status: RUN_STATUS.running,
    task: 'Fix issue #44',
    issueNumber: 44,
    pullRequestUrl: localPr,
    markerRefs: { pr: 99, issue: 44 },
    referencedIssueUrl: localIssue,
    referencedIssueCandidates: [localIssue],
  });
  seedRuns(dir, [prHeld, issueHeld, plainHeld, cleanHeld]);
  const cleanInitialRev = database(db => db.get(cleanHeld.id)!.revision);

  const first = RunStore.open(dir, { keepLive: true });
  const firstUpdated: string[] = [];
  first.lifecycle.subscribe({ 'run.updated': ({ run }) => { firstUpdated.push(run.id); } });
  first.repoScope.setRepoHandle(handle);
  first.persistence.flush();
  first.close();

  expect(firstUpdated.sort()).toEqual([issueHeld.id, plainHeld.id, prHeld.id]);
  expect(database(db => db.get(cleanHeld.id)!.revision)).toBe(cleanInitialRev);
  const revisionsAfterFirst = Object.fromEntries(
    [prHeld, issueHeld, plainHeld, cleanHeld].map((r) => [r.id, database(db => db.get(r.id)!.revision)]),
  );

  const second = RunStore.open(dir, { keepLive: true });
  const secondUpdated: string[] = [];
  second.lifecycle.subscribe({ 'run.updated': ({ run }) => { secondUpdated.push(run.id); } });
  second.repoScope.setRepoHandle(handle);
  second.persistence.flush();
  expect(secondUpdated).toEqual([]);
  expect(second.getRun(prHeld.id)?.referencedPullRequestUrl).toBeUndefined();
  expect(second.getRun(issueHeld.id)?.referencedIssueUrl).toBeUndefined();
  expect(second.getRun(plainHeld.id)?.referencedPullRequestUrl).toBeUndefined();
  expect(second.getRun(plainHeld.id)?.pullRequests).toEqual([{ number: 5, source: 'declared' }]);
  expect(second.getRun(cleanHeld.id)?.referencedIssueUrl).toBe(localIssue);
  for (const r of [prHeld, issueHeld, plainHeld, cleanHeld]) {
    expect(database(db => db.get(r.id)!.revision)).toBe(revisionsAfterFirst[r.id]);
  }
  second.close();

  // Even when a pre-handle write (such as startup recovery) advances a repaired row's revision
  // before `setRepoHandle` arrives, arming the handle re-stamps it so the next start stays quiet.
  const third = RunStore.open(dir, { keepLive: true });
  third.updateRun(prHeld.id, { title: 'recovered-pr' });
  third.updateRun(issueHeld.id, { title: 'recovered-issue' });
  third.persistence.flush();
  third.repoScope.setRepoHandle(handle);
  third.close();

  const fourth = RunStore.open(dir, { keepLive: true });
  const fourthUpdated: string[] = [];
  fourth.lifecycle.subscribe({ 'run.updated': ({ run }) => { fourthUpdated.push(run.id); } });
  fourth.repoScope.setRepoHandle(handle);
  fourth.persistence.flush();
  expect(fourthUpdated).toEqual([]);
  expect(fourth.getRun(prHeld.id)?.referencedPullRequestUrl).toBeUndefined();
  expect(fourth.getRun(issueHeld.id)?.referencedIssueUrl).toBeUndefined();
  fourth.close();
});
