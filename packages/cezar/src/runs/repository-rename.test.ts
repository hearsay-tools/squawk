// real-clock: fixed ISO fixture timestamps only; read times are plain numbers.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { RUN_STATUS } from '@open-mercato/cezar-contract/test-factories.testkit';
import { blockRunWrites, muteLockedDatabaseLogs, readPersistedRuns, readStoredSummary, seedRuns, setRunStatus } from './run-store.testkit.ts';
import { readRunIndexFromDisk, searchRunIndexFromDisk } from './run-index.ts';
import { RunStore, type RepoHandle, type RunRecord } from './store.ts';

/** `acme/old` was renamed to `acme/new`; `remote` is what the checkout's origin still says. */
const REMOTE_ONLY: RepoHandle = { owner: 'acme', name: 'old', unconfirmed: true };
const RENAMED: RepoHandle = { owner: 'acme', name: 'new', remote: { owner: 'acme', name: 'old' } };
const OLD_ONLY: RepoHandle = { owner: 'acme', name: 'old' };
const issue = (repo: string, number = 7, host = 'github.com') => `https://${host}/${repo}/issues/${number}`;
const pull = (repo: string, number = 9, host = 'github.com') => `https://${host}/${repo}/pull/${number}`;

let dir: string;
let open: RunStore[];
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'cez-rename-')); open = []; });
afterEach(() => { for (const store of open) store.close(); rmSync(dir, { recursive: true, force: true }); });

const start = (handle?: RepoHandle | null) => {
  for (const store of open.splice(0)) store.close();
  const store = RunStore.open(dir);
  open.push(store);
  if (handle !== undefined) store.repoScope.setRepoHandle(handle, 1);
  return store;
};
const report = (store: RunStore, text: string, task = 'research') => {
  const { id } = store.createRun({ title: 't', workflow: 'w', task, steps: [] });
  store.eventLog.appendEvent(id, { type: 'result', result: text });
  return id;
};
const links = (run: Pick<RunRecord, 'referencedPullRequestUrl' | 'referencedIssueUrl' | 'issueNumber'> | undefined) => ({ pr: run?.referencedPullRequestUrl, issue: run?.referencedIssueUrl, number: run?.issueNumber });
const NONE = { pr: undefined, issue: undefined, number: undefined };
const linksOf = (repo: string) => ({ pr: pull(repo), issue: issue(repo), number: 7 });
const settle = (store: RunStore, id: string) => { setRunStatus(store, id, 'done'); store.persistence.flush(); };
const listed = (store: RunStore, id: string) => store.queries.listRunSummaries().runs.find((run) => run.id === id);

describe('discovered links of a renamed repository (hearsay-tools/squawk#6283)', () => {
  describe.each(['held', 'cold'])('%s record', (kind) => {
    const save = (store: RunStore, id: string) => { if (kind === 'cold') settle(store, id); else store.persistence.flush(); };

    it.each(['acme/old', 'acme/new'])('keeps the links that name %s when the store learns both names', (repo) => {
      const id = report(start(), `${pull(repo)} ${issue(repo)}`);
      save(open[0]!, id);
      const store = start(RENAMED);
      expect(links(store.getRun(id))).toEqual(linksOf(repo));
      expect(links(listed(store, id))).toEqual(linksOf(repo));
      expect(links(start(RENAMED).getRun(id))).toEqual(linksOf(repo));
    });

    it('brings back a new-name link that a stale name put aside, after any number of restarts', () => {
      const id = report(start(), `${pull('acme/new')} ${issue('acme/new')}`);
      save(open[0]!, id);
      for (let restart = 0; restart < 2; restart++) {
        const stale = start(OLD_ONLY);
        expect(links(stale.getRun(id))).toEqual(NONE);
        expect(links(listed(stale, id))).toEqual(NONE);
      }
      const store = open[0]!;
      store.repoScope.confirmRepoHandle(RENAMED, 2);
      expect(links(store.getRun(id))).toEqual(linksOf('acme/new'));
      expect(links(readPersistedRuns(dir).find((run) => run.id === id))).toEqual(linksOf('acme/new'));
      expect(links(start().getRun(id))).toEqual(linksOf('acme/new'));
    });
  });

  it('keeps a link found while only the remote name is known private until a forge confirms its name', () => {
    const store = start(REMOTE_ONLY);
    const own = report(store, `${pull('acme/old')} ${issue('acme/old')}`);
    const uncertain = report(store, `${pull('acme/new')} ${issue('acme/new')}`);
    expect(links(store.getRun(own))).toEqual(linksOf('acme/old'));
    expect(links(store.getRun(uncertain))).toEqual(NONE);
    store.repoScope.setRepoHandle(RENAMED, 2);
    expect(links(store.getRun(uncertain))).toEqual(linksOf('acme/new'));
  });

  it('shows no discovered link before the remote is read, and the remote name proves its own', () => {
    const store = start();
    store.repoScope.expectRepoHandle();
    const id = report(store, `${pull('acme/old')} ${issue('acme/old')}`);
    const prompted = report(store, pull('acme/old'), `review ${pull('acme/old')}`);
    expect(links(store.getRun(id))).toEqual(NONE);
    expect(store.getRun(prompted)?.referencedPullRequestUrl).toBe(pull('acme/old'));
    store.repoScope.setRepoHandle(REMOTE_ONLY, 1);
    expect(links(store.getRun(id))).toEqual(linksOf('acme/old'));
  });

  it('never shows equal numbers of another repository or host', () => {
    const store = start(OLD_ONLY);
    const ids = [
      report(store, `${pull('acme/other')} ${issue('acme/other')}`),
      report(store, `${pull('acme/new', 9, 'git.example.com')} ${pull('acme/new', 9, 'github.com:8443')}`),
      report(store, pull('acme/new', 9, 'git.example.com')),
      report(store, `${pull('acme/newer')} ${issue('other/new')}`),
    ];
    store.repoScope.setRepoHandle(RENAMED, 2);
    for (const id of ids) expect(links(store.getRun(id))).toEqual(NONE);
    for (const id of ids) expect(links(start(RENAMED).getRun(id))).toEqual(NONE);
  });

  it('ignores an older answer, and the bare remote name once a forge confirmed the names', () => {
    const store = start(OLD_ONLY);
    const id = report(store, pull('acme/new'));
    store.repoScope.confirmRepoHandle(RENAMED, 10);
    store.repoScope.setRepoHandle(OLD_ONLY, 5);
    store.repoScope.setRepoHandle(REMOTE_ONLY, 20);
    expect(store.repoScope.repoHandle).toEqual(RENAMED);
    expect(store.getRun(id)?.referencedPullRequestUrl).toBe(pull('acme/new'));
    // Another remote is another project: its answer replaces the names, and the links with them.
    store.repoScope.setRepoHandle({ owner: 'fork', name: 'old' }, 30);
    expect(store.getRun(id)?.referencedPullRequestUrl).toBeUndefined();
  });

  it('writes and publishes a repair once', () => {
    const id = report(start(OLD_ONLY), `${pull('acme/new')} ${issue('acme/new')}`);
    settle(open[0]!, id);
    const store = start(OLD_ONLY);
    const seen: Array<ReturnType<typeof links>> = [];
    store.lifecycle.subscribe({ 'run.updated': ({ run }) => { if (run.id === id) seen.push(links(run)); } });
    store.repoScope.confirmRepoHandle(RENAMED, 2);
    store.repoScope.confirmRepoHandle(RENAMED, 3);
    store.repoScope.setRepoHandle(RENAMED, 4);
    expect(seen).toEqual([linksOf('acme/new')]);
  });

  it('keeps the old row whole when the repair cannot be saved, and saves it later', () => {
    const silence = muteLockedDatabaseLogs();
    const id = report(start(OLD_ONLY), `${pull('acme/new')} ${issue('acme/new')}`);
    settle(open[0]!, id);
    const store = start(OLD_ONLY);
    const unblock = blockRunWrites(dir);
    try {
      store.repoScope.setRepoHandle(RENAMED, 2);
      expect(links(readRunIndexFromDisk(dir).runs.find((run) => run.id === id))).toEqual(NONE);
    } finally { unblock(); silence(); }
    store.persistence.flush();
    expect(links(readRunIndexFromDisk(dir).runs.find((run) => run.id === id))).toEqual(linksOf('acme/new'));
  });

  it('gives an issue number only to the link that found it', () => {
    const store = start(OLD_ONLY);
    const patched = report(store, issue('acme/new'));
    store.updateRun(patched, { issueNumber: 40 });
    const cleared = report(store, issue('acme/new'));
    store.updateRun(cleared, { issueNumber: 41 });
    store.updateRun(cleared, { issueNumber: undefined });
    const marked = report(store, issue('acme/new'));
    store.eventLog.applyMarkerRefs(marked, { issue: 42 });
    store.repoScope.setRepoHandle(RENAMED, 2);
    expect(links(store.getRun(patched))).toEqual({ pr: undefined, issue: issue('acme/new'), number: 40 });
    expect(links(store.getRun(cleared))).toEqual({ pr: undefined, issue: issue('acme/new'), number: undefined });
    expect(links(store.getRun(marked))).toEqual({ pr: undefined, issue: undefined, number: 42 });
  });

  it('drops a pending link that a second candidate made ambiguous', () => {
    const store = start(OLD_ONLY);
    const id = report(store, pull('acme/new', 9));
    store.eventLog.appendEvent(id, { type: 'result', result: pull('acme/new', 10) });
    store.repoScope.setRepoHandle(RENAMED, 2);
    expect(store.getRun(id)?.referencedPullRequestUrl).toBeUndefined();
  });

  it('counts a declared pull request once under both names, and keeps prompt and created links', () => {
    const store = start(RENAMED);
    const id = report(store, 'started', `review ${pull('upstream/lib', 3)}`);
    store.eventLog.recordCreatedPr(id, pull('acme/new', 12));
    store.eventLog.appendEvent(id, { type: 'result', result: pull('acme/old', 12) });
    store.eventLog.applyMarkerRefs(id, { pr: 12 });
    expect(store.getRun(id)?.pullRequests).toEqual([{ number: 12, url: pull('acme/new', 12), source: 'created' }]);
    expect(store.getRun(id)?.pullRequestUrl).toBe(pull('acme/new', 12));
    const reopened = start(OLD_ONLY).getRun(id);
    expect(reopened?.referencedPullRequestUrl).toBe(pull('upstream/lib', 3));
    expect(reopened?.pullRequestUrl).toBe(pull('acme/new', 12));
  });

  it('answers cold lists and searches with a proven pending link, and writes nothing', () => {
    const id = report(start(OLD_ONLY), `${pull('acme/new')} ${issue('acme/new', 7123)}`);
    settle(open[0]!, id);
    open.splice(0)[0]!.close();
    const stored = readStoredSummary(dir, id);
    const row = (handle: RepoHandle) => readRunIndexFromDisk(dir, { handle }).runs.find((run) => run.id === id);
    expect(links(row(OLD_ONLY))).toEqual(NONE);
    expect(links(row(RENAMED))).toEqual({ pr: pull('acme/new'), issue: issue('acme/new', 7123), number: 7123 });
    expect(searchRunIndexFromDisk(dir, '7123', { handle: OLD_ONLY, limit: 5 }).runs).toEqual([]);
    expect(searchRunIndexFromDisk(dir, '7123', { handle: RENAMED, limit: 5 }).runs.map((run) => run.id)).toEqual([id]);
    expect(JSON.stringify([row(OLD_ONLY), row(RENAMED)])).not.toContain('pendingReferences');
    expect(readStoredSummary(dir, id)).toBe(stored);
  });

  it('reads a record whose pending links are damaged, without them', () => {
    const base = { title: 't', workflow: 'w', task: 'research', status: RUN_STATUS.done, createdAt: '2026-09-01T00:00:00Z', tokensUsed: 0, archived: false, steps: [] };
    seedRuns(dir, [
      { ...base, id: 'one', pendingReferences: { pr: { url: 'javascript:1' }, issue: { url: issue('acme/new'), seeded: true } } },
      { ...base, id: 'all', pendingReferences: 'no' },
    ]);
    const store = start(RENAMED);
    expect(links(store.getRun('one'))).toEqual({ pr: undefined, issue: issue('acme/new'), number: 7 });
    expect(links(store.getRun('all'))).toEqual(NONE);
  });
});
