// real-clock: read times are plain numbers.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { setRunStatus } from './run-store.testkit.ts';
import { readRunIndexFromDisk } from './run-index.ts';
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

const UNSUPPORTED = null;
const listed = (store: RunStore, id: string) => store.queries.listRunSummaries().runs.find((run) => run.id === id);

describe('a link the known names do not prove (hearsay-tools/squawk#6283)', () => {
  const both = `${pull('acme/new')} ${issue('acme/new')}`;

  it.each(['held', 'cold', 'unloaded'])('is hidden, with its number, until a forge proves it: %s record', (kind) => {
    const id = report(start(null), both); // an older start showed it
    expect(links(open[0]!.getRun(id))).toEqual(linksOf('acme/new'));
    if (kind !== 'held') settle(open[0]!, id); else open[0]!.persistence.flush();
    const store = kind === 'held' ? open[0]! : start();
    const row = () => links(kind === 'unloaded' ? listed(store, id) : store.getRun(id));
    store.repoScope.setRepoHandle(REMOTE_ONLY, Date.now() + 10);
    expect(row()).toEqual(NONE);
    expect(links(listed(store, id))).toEqual(NONE);
    store.repoScope.setRepoHandle(RENAMED, Date.now() + 20);
    expect(row()).toEqual(linksOf('acme/new'));
    expect(links(listed(store, id))).toEqual(linksOf('acme/new'));
  });

  it('stays hidden through offline restarts and returns with the first answer', () => {
    const id = report(start(RENAMED), both);
    settle(open[0]!, id);
    for (let restart = 0; restart < 2; restart++) expect(links(start(REMOTE_ONLY).getRun(id))).toEqual(NONE);
    expect(links(readRunIndexFromDisk(dir, { handle: REMOTE_ONLY }).runs.find((run) => run.id === id))).toEqual(NONE);
    open[0]!.repoScope.setRepoHandle(RENAMED, 2);
    expect(links(open[0]!.getRun(id))).toEqual(linksOf('acme/new'));
  });

  it.each(['held', 'unloaded'])('is dropped when it is on another host, also before the name is confirmed: %s record', (kind) => {
    const id = report(start(null), pull('acme/old', 9, 'git.example.com'));
    if (kind === 'unloaded') settle(open[0]!, id);
    const store = kind === 'unloaded' ? start() : open[0]!;
    store.repoScope.setRepoHandle(REMOTE_ONLY, Date.now() + 10);
    expect(listed(store, id)?.referencedPullRequestUrl).toBeUndefined();
    store.repoScope.setRepoHandle(RENAMED, Date.now() + 20);
    expect(store.getRun(id)?.referencedPullRequestUrl).toBeUndefined();
  });

  it('shows on a project no forge can name, also when it was found before that was known', () => {
    const store = start();
    store.repoScope.expectRepoHandle();
    const id = report(store, both);
    expect(links(store.getRun(id))).toEqual(NONE);
    store.repoScope.setRepoHandle(UNSUPPORTED, 1);
    expect(links(store.getRun(id))).toEqual(linksOf('acme/new'));
    expect(links(store.getRun(report(store, both)))).toEqual(linksOf('acme/new'));
  });

  it('shows on such a project after a stop before that was known', () => {
    const early = start();
    early.repoScope.expectRepoHandle();
    const id = report(early, both);
    settle(early, id);
    const store = start(UNSUPPORTED);
    expect(links(listed(store, id))).toEqual(linksOf('acme/new'));
    expect(links(store.getRun(id))).toEqual(linksOf('acme/new'));
  });

  it.each(['held', 'unloaded'])('is not shown because the project later has no known repository: %s record', (kind) => {
    const id = report(start(REMOTE_ONLY), both);
    if (kind === 'unloaded') settle(open[0]!, id);
    const store = kind === 'unloaded' ? start() : open[0]!;
    store.repoScope.setRepoHandle(UNSUPPORTED, 2);
    expect(links(listed(store, id))).toEqual(NONE);
    expect(links(store.getRun(id))).toEqual(NONE);
  });
});

describe('the task of an issue while a link is hidden (hearsay-tools/squawk#6283)', () => {
  const taskOf = (store: RunStore, repo = 'acme/new') => store.queries.findNonArchivedRunByIssue(repo, 7);

  describe.each(['held', 'on disk'])('%s', (kind) => {
    const saved = (id: string) => {
      if (kind === 'held') return open[0]!;
      settle(open[0]!, id);
      return start(REMOTE_ONLY);
    };

    it('is not a task whose link is unproven, until a forge proves it', () => {
      const store = saved(report(start(REMOTE_ONLY), issue('acme/new')));
      expect(taskOf(store)).toBeUndefined();
      store.repoScope.setRepoHandle(RENAMED, 2);
      expect(taskOf(store)).toBe(store.queries.listRunSummaries().runs[0]!.id);
    });

    it('is a task whose prompt names the issue', () => {
      const id = report(start(REMOTE_ONLY), issue('acme/new'), `fix ${issue('acme/new')}`);
      expect(taskOf(saved(id))).toBe(id);
    });

    it('is a task an automation started for the issue', () => {
      const store = start(REMOTE_ONLY);
      const id = report(store, issue('acme/new'));
      store.updateRun(id, { automation: { automationId: 'a', automationRevision: 1, receiptId: 'r', eventId: 'e', event: 'issue.opened', githubUrl: issue('acme/new') } as NonNullable<RunRecord['automation']> });
      expect(taskOf(saved(id))).toBe(id);
    });

    it('is a task that reported the issue among others', () => {
      const id = report(start(REMOTE_ONLY), `${issue('acme/new')} ${issue('acme/new', 8)}`);
      expect(open[0]!.getRun(id)?.pendingReferences).toBeUndefined();
      expect(taskOf(saved(id))).toBe(id);
    });

    it('is not a task whose marker the hidden link contradicts', () => {
      const store = start(REMOTE_ONLY);
      const id = report(store, issue('acme/new'));
      store.eventLog.applyMarkerRefs(id, { issue: 7 });
      const reopened = saved(id);
      expect(taskOf(reopened)).toBeUndefined();
      expect(taskOf(reopened, 'acme/old')).toBeUndefined();
    });
  });
});
