// real-clock: read times are plain numbers.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readPersistedRuns, readRevision, readStoredSummary, setRunStatus } from './run-store.testkit.ts';
import { REPOSITORY_NOT_READ } from './run-references.ts';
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

describe('a link while the remote is not read (hearsay-tools/squawk#6283)', () => {
  const both = `${pull('acme/new')} ${issue('acme/new')}`;
  const NOT_READ = 'not read';
  const known = { 'the remote name': REMOTE_ONLY, 'a confirmed name': OLD_ONLY } as const;
  /** Open the store as a server does, and stop at `scope`. */
  const boot = (scope: RepoHandle | null | typeof NOT_READ) => {
    const store = start();
    store.repoScope.expectRepoHandle();
    if (scope !== NOT_READ) store.repoScope.setRepoHandle(scope, 1);
    return store;
  };
  const published = (store: RunStore) => {
    const seen: unknown[] = [];
    store.lifecycle.subscribe({ 'run.updated': ({ run }) => { seen.push(links(run)); } });
    return seen;
  };
  const stored = (id: string) => ({
    record: readPersistedRuns(dir).find((run) => run.id === id).pendingReferences, row: JSON.parse(readStoredSummary(dir, id)!).pendingReferences,
  });
  const HIDDEN = { pr: { url: pull('acme/new') }, issue: { url: issue('acme/new'), seeded: true } };
  const UNDECIDED = { pr: { ...HIDDEN.pr, unread: true }, issue: { ...HIDDEN.issue, unread: true } };
  /** A `cold` record is settled before the answer, so nobody holds it when the answer comes. */
  const save = (store: RunStore, id: string, kind: string) => { if (kind === 'cold') settle(store, id); else store.persistence.flush(); };

  describe.each(['held', 'cold'])('%s record', (kind) => {
    it.each(Object.entries(known))('keeps the decision of %s on disk, so a project without a repository does not show it', (_name, handle) => {
      const id = report(boot(NOT_READ), both);
      save(open[0]!, id, kind);
      expect(stored(id)).toEqual({ record: UNDECIDED, row: UNDECIDED });
      const store = boot(NOT_READ);
      const seen = published(store);
      store.repoScope.setRepoHandle(handle, 1);
      expect(stored(id)).toEqual({ record: HIDDEN, row: HIDDEN });
      expect(seen).toEqual([]);
      const revision = () => readRevision(dir, id);
      const decided = revision();
      const later = boot(null);
      expect(links(listed(later, id))).toEqual(NONE);
      expect(links(later.getRun(id))).toEqual(NONE);
      expect(links(boot(handle).getRun(id))).toEqual(NONE);
      if (kind === 'cold') expect(revision()).toBe(decided);
      expect(links(boot(RENAMED).getRun(id))).toEqual(linksOf('acme/new'));
    });

    it.each<[string, RepoHandle | null, string]>([
      ['its own name', RENAMED, 'acme/new'], ['its remote name', REMOTE_ONLY, 'acme/old'], ['no repository', null, 'acme/any'],
    ])('hides a saved link and shows it once the project proves %s, with one event and no write', (_name, handle, repo) => {
      const id = report(boot(handle), `${pull(repo)} ${issue(repo)}`);
      save(open[0]!, id, kind);
      boot(handle).persistence.flush();
      const revision = readRevision(dir, id);
      const store = boot(NOT_READ);
      const seen = published(store);
      expect(links(store.getRun(id))).toEqual(NONE);
      expect(links(listed(store, id))).toEqual(NONE);
      expect(store.queries.searchRunSummaries('issues/7', 5).runs).toEqual([]);
      store.repoScope.setRepoHandle(handle, 1);
      expect(links(store.getRun(id))).toEqual(linksOf(repo));
      expect(links(listed(store, id))).toEqual(linksOf(repo));
      expect(seen).toEqual([linksOf(repo)]);
      store.persistence.flush();
      expect(readRevision(dir, id)).toBe(revision);
    });

    it('keeps a saved link that the known names do not prove hidden, without an event', () => {
      const id = report(boot(null), both);
      save(open[0]!, id, kind);
      const store = boot(NOT_READ);
      expect(links(listed(store, id))).toEqual(NONE);
      const seen = published(store);
      store.repoScope.setRepoHandle(REMOTE_ONLY, 1);
      expect(seen).toEqual([]);
      expect(stored(id)).toEqual({ record: HIDDEN, row: HIDDEN });
    });

    it('keeps every saved link through a start that never reads the remote', () => {
      const id = report(boot(RENAMED), both);
      save(open[0]!, id, kind);
      for (let restart = 0; restart < 2; restart++) expect(links(boot(NOT_READ).getRun(id))).toEqual(NONE);
      open[0]!.persistence.flush();
      expect(links(boot(RENAMED).getRun(id))).toEqual(linksOf('acme/new'));
    });
  });

  it('hides an edited record too, and shows it again after a stop', () => {
    const id = report(boot(null), both);
    settle(open[0]!, id);
    const store = boot(NOT_READ);
    store.updateRun(id, { title: 'renamed' });
    store.persistence.flush();
    expect(stored(id)).toEqual({ record: UNDECIDED, row: UNDECIDED });
    expect(links(boot(null).getRun(id))).toEqual(linksOf('acme/new'));
  });

  it('keeps what the prompt names and what the agent declared', () => {
    const store = boot(NOT_READ);
    const id = report(store, 'x', `fix ${issue('up/lib')}`);
    const declared = report(store, pull('acme/new', 12));
    store.eventLog.applyMarkerRefs(declared, { pr: 12 });
    expect(links(store.getRun(id)).issue).toBe(issue('up/lib'));
    expect(store.getRun(declared)?.pullRequests).toEqual([expect.objectContaining({ number: 12, source: 'declared' })]);
    expect(store.getRun(declared)?.referencedPullRequestUrl).toBeUndefined();
  });

  it('answers the task of an issue by the name its caller read', () => {
    const id = report(boot(RENAMED), issue('acme/new'));
    settle(open[0]!, id);
    const store = boot(NOT_READ);
    expect(store.queries.findNonArchivedRunByIssue('acme/new', 7)).toBe(id);
    expect(store.queries.findNonArchivedRunByIssue('acme/other', 7)).toBeUndefined();
  });

  it('hides saved links from a reader of another project until its remote is read', () => {
    const id = report(start(null), both);
    settle(open[0]!, id);
    open.splice(0)[0]!.close();
    const row = (handle: RepoHandle | null) => links(readRunIndexFromDisk(dir, { handle }).runs.find((run) => run.id === id));
    expect(row(REPOSITORY_NOT_READ)).toEqual(NONE);
    expect(row(REMOTE_ONLY)).toEqual(NONE);
    expect(row(RENAMED)).toEqual(linksOf('acme/new'));
    expect(row(null)).toEqual(linksOf('acme/new'));
  });
});
