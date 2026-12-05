import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const run = vi.hoisted(() => vi.fn());
vi.mock('node:child_process', async (original) => ({
  ...await original<typeof import('node:child_process')>(),
  execFile: (...args: unknown[]) => run(...args),
}));
import { evictGithubProjectCaches, fetchGithub } from './github.ts';
import { githubDataSchema } from '@open-mercato/cezar-contract/github';
const pageInfo = { hasNextPage: false, endCursor: null };
function mockGh(viewerFail = false) {
  run.mockImplementation((...args: unknown[]) => {
    const argv = args[1] as string[];
    const cb = args.at(-1) as (err: unknown, result: unknown) => void;
    const ok = (v: unknown) => cb(null, { stdout: typeof v === 'string' ? v : JSON.stringify(v), stderr: '' });
    if (argv[0] === 'repo') return ok('o/r');
    const query = argv.find(a => a.startsWith('query=')) ?? '';
    // The paged list (hearsay-tools/cezarion#1183): one GraphQL connection per side.
    if (query.includes('issues(first')) return ok({ data: { repository: { issues: { totalCount: 1, pageInfo, nodes: [
      { number: 1, title: 'Task', author: { login: 'o' }, createdAt: '', labels: { nodes: [] }, body: '', url: 'https://github.com/o/r/issues/1', assignees: { nodes: [{ login: 'alice' }] } },
    ] } } } });
    if (query.includes('pullRequests(first')) return ok({ data: { repository: { pullRequests: { totalCount: 0, pageInfo, nodes: [] } } } });
    if (query.includes('viewer')) return viewerFail ? cb(new Error('offline'), null) : ok({ data: { viewer: { login: 'alice' } } });
    return cb(new Error('unexpected gh call'), null);
  });
}
beforeEach(() => { vi.stubEnv('CEZ_DRY_RUN', ''); run.mockReset(); });
afterEach(() => vi.unstubAllEnvs());
it('delivers assignees and the viewer through the list contract', async () => {
  mockGh();
  const data = githubDataSchema.parse(await fetchGithub('/filters-test', true));
  expect(data.available).toBe(true);
  expect(data.issues[0]?.assignees).toEqual(['alice']);
  expect(data.viewerLogin).toBe('alice');
});
it('viewer failure preserves the issue list and its assignees', async () => {
  mockGh(true);
  const data = await fetchGithub('/filters-viewer-fail', true);
  expect(data.available).toBe(true);
  expect(data.issues[0]?.assignees).toEqual(['alice']);
  expect(data.viewerLogin).toBeUndefined();
});
it('dry run includes a usable assignment fixture without a subprocess', async () => {
  vi.stubEnv('CEZ_DRY_RUN', '1');
  const data = githubDataSchema.parse(await fetchGithub('/dry-filters'));
  expect(data.viewerLogin).toBeTruthy();
  expect(data.issues.some(i => i.assignees?.includes(data.viewerLogin!))).toBe(true);
  expect(run).not.toHaveBeenCalled();
});

it('does not install an older list after a newer list has already completed', async () => {
  mockGh();
  const immediate = run.getMockImplementation()!;
  let finishList!: () => void;
  let held!: () => void;
  const listHeld = new Promise<void>(resolve => { held = resolve; });
  run.mockImplementation((...args: unknown[]) => {
    if ((args[1] as string[]).join(' ').includes('issues(first')) {
      finishList = () => immediate(...args);
      held();
      return;
    }
    return immediate(...args);
  });
  const older = fetchGithub('/filters-list-order', true);
  await listHeld;
  mockGh();
  const newer = await fetchGithub('/filters-list-order', true);
  finishList();
  await older;
  expect(await fetchGithub('/filters-list-order')).toBe(newer);
});

// ---- paged list (hearsay-tools/cezarion#1183) --------------------------------------------
// Page 1 holds issue #1 and ends at cursor `c1`; page 2 (after `c1`) holds issue #2 and is the
// last. Every `gh` call is recorded so a test can count list requests.
const issueNode = (n: number) => ({ number: n, title: `Task ${n}`, author: { login: 'o' }, createdAt: '', labels: { nodes: [] }, body: '', url: `https://github.com/o/r/issues/${n}`, assignees: { nodes: [] } });
function mockPagedGh() {
  const calls: string[] = [];
  run.mockImplementation((...args: unknown[]) => {
    const argv = args[1] as string[];
    const cb = args.at(-1) as (err: unknown, result: unknown) => void;
    const ok = (v: unknown) => cb(null, { stdout: typeof v === 'string' ? v : JSON.stringify(v), stderr: '' });
    if (argv[0] === 'repo') return ok('o/r');
    const query = argv.find(a => a.startsWith('query=')) ?? '';
    const after = argv.find(a => a.startsWith('after='))?.slice('after='.length);
    calls.push(query.includes('issues(first') ? `issues:${after ?? ''}`
      : query.includes('pullRequests(first') ? 'prs'
        : 'other');
    if (query.includes('issues(first')) {
      return ok({ data: { repository: { issues: after === 'c1'
        ? { totalCount: 2, pageInfo, nodes: [issueNode(2)] }
        : { totalCount: 2, pageInfo: { hasNextPage: true, endCursor: 'c1' }, nodes: [issueNode(1)] } } } });
    }
    if (query.includes('pullRequests(first')) return ok({ data: { repository: { pullRequests: { totalCount: 0, pageInfo, nodes: [] } } } });
    if (query.includes('viewer')) return ok({ data: { viewer: { login: 'alice' } } });
    return cb(new Error('unexpected gh call'), null);
  });
  return calls;
}
const page2 = { issuesCursor: 'c1', prsDone: true };

it('caches each page under its own key and never across contexts', async () => {
  const root = '/paged-cache';
  vi.stubEnv('GH_CONFIG_DIR', 'account-a');
  const calls = mockPagedGh();
  const lists = () => calls.filter(c => c.startsWith('issues:')).length;
  const first = await fetchGithub(root, false, 50);
  const second = await fetchGithub(root, false, 50, page2);
  expect(first.issues.map(i => i.number)).toEqual([1]);
  expect(second.issues.map(i => i.number)).toEqual([2]);
  expect(lists()).toBe(2);
  expect(await fetchGithub(root, false, 50, page2)).toBe(second);
  expect(await fetchGithub(root, false, 50)).toBe(first);
  expect(lists()).toBe(2);
  vi.stubEnv('GH_CONFIG_DIR', 'account-b');
  await fetchGithub(root, false, 50, page2);
  expect(lists()).toBe(3);
});

it('refreshing page 1 drops the context\'s later cached pages, so scrolling after Refresh asks again', async () => {
  const root = '/paged-refresh-evicts';
  const calls = mockPagedGh();
  const laterPages = () => calls.filter(c => c === 'issues:c1').length;
  await fetchGithub(root, false, 50);
  await fetchGithub(root, false, 50, page2);
  await fetchGithub(root, false, 50, page2);
  expect(laterPages()).toBe(1);
  await fetchGithub(root, true, 50);
  await fetchGithub(root, false, 50, page2);
  expect(laterPages()).toBe(2);
});

it('a later page that started before a page-1 refresh is answered but not cached', async () => {
  const root = '/paged-refresh-race';
  const calls = mockPagedGh();
  const immediate = run.getMockImplementation()!;
  let finishList!: () => void;
  let held!: () => void;
  const listHeld = new Promise<void>(resolve => { held = resolve; });
  run.mockImplementation((...args: unknown[]) => {
    const argv = (args[1] as string[]).join(' ');
    if (argv.includes('issues(first') && argv.includes('after=c1') && !finishList) {
      finishList = () => immediate(...args);
      held();
      return;
    }
    return immediate(...args);
  });
  const stale = fetchGithub(root, false, 50, page2);
  await listHeld;
  await fetchGithub(root, true, 50);
  finishList();
  expect((await stale).issues.map(i => i.number)).toEqual([2]);
  const before = calls.filter(c => c === 'issues:c1').length;
  await fetchGithub(root, false, 50, page2);
  expect(calls.filter(c => c === 'issues:c1').length).toBe(before + 1);
});

it('an older concurrent request for the same page never replaces the newer entry', async () => {
  const root = '/paged-order';
  mockPagedGh();
  const immediate = run.getMockImplementation()!;
  let finishList!: () => void;
  let held!: () => void;
  const listHeld = new Promise<void>(resolve => { held = resolve; });
  run.mockImplementation((...args: unknown[]) => {
    const argv = (args[1] as string[]).join(' ');
    if (argv.includes('issues(first') && argv.includes('after=c1') && !finishList) {
      finishList = () => immediate(...args);
      held();
      return;
    }
    return immediate(...args);
  });
  const older = fetchGithub(root, true, 50, page2);
  await listHeld;
  const newer = await fetchGithub(root, true, 50, page2);
  finishList();
  await older;
  expect(await fetchGithub(root, false, 50, page2)).toBe(newer);
});

it('evictGithubProjectCaches drops every cached page of that root', async () => {
  const root = '/paged-evict';
  const calls = mockPagedGh();
  await fetchGithub(root, false, 50);
  await fetchGithub(root, false, 50, page2);
  evictGithubProjectCaches(root);
  await fetchGithub(root, false, 50, page2);
  await fetchGithub(root, false, 50);
  expect(calls.filter(c => c === 'issues:c1')).toHaveLength(2);
  expect(calls.filter(c => c === 'issues:')).toHaveLength(2);
});
