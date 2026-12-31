// real-clock: read times are plain numbers.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { setRunStatus } from './run-store.testkit.ts';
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

describe('the order of repository answers (hearsay-tools/squawk#6283)', () => {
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
});
