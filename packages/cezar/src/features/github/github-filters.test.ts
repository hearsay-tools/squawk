import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const run = vi.hoisted(() => vi.fn());
vi.mock('node:child_process', async (original) => ({
  ...await original<typeof import('node:child_process')>(),
  execFile: (...args: unknown[]) => run(...args),
}));
/** These roots are not checkouts, so the project remote names their repository. */
vi.mock('./project-remote.ts', async (original) => ({
  ...await original<typeof import('./project-remote.ts')>(),
  projectRemote: () => ({ host: 'github.com', owner: 'o', repo: 'r' }),
}));
import { evictGithubProjectCaches, fetchGithub } from './github.ts';
import { githubDataSchema } from '@open-mercato/cezar-contract/github';
import { hostProject } from './github-project.testkit.ts';
const pageInfo = { hasNextPage: false, endCursor: null };
function mockGh(viewerFail = false) {
  run.mockImplementation((...args: unknown[]) => {
    const argv = args[1] as string[];
    const cb = args.at(-1) as (err: unknown, result: unknown) => void;
    const ok = (v: unknown) => cb(null, { stdout: typeof v === 'string' ? v : JSON.stringify(v), stderr: '' });
    if (argv[0] === 'repo') return ok('o/r');
    const query = argv.find(a => a.startsWith('query=')) ?? '';
    // The paged list (hearsay-tools/cezarion#1183): one GraphQL connection per side.
    if (query.includes('issues(first')) return ok({ data: { repository: { nameWithOwner: 'o/r', issues: { totalCount: 1, pageInfo, nodes: [
      { number: 1, title: 'Task', author: { login: 'o' }, createdAt: '', labels: { nodes: [] }, body: '', url: 'https://github.com/o/r/issues/1', assignees: { nodes: [{ login: 'alice' }] } },
    ] } } } });
    if (query.includes('pullRequests(first')) return ok({ data: { repository: { nameWithOwner: 'o/r', pullRequests: { totalCount: 0, pageInfo, nodes: [] } } } });
    if (query.includes('viewer')) return viewerFail ? cb(new Error('offline'), null) : ok({ data: { viewer: { login: 'alice' } } });
    return cb(new Error('unexpected gh call'), null);
  });
}
beforeEach(() => { vi.stubEnv('HSQ_DRY_RUN', ''); run.mockReset(); });
afterEach(() => vi.unstubAllEnvs());
it('delivers assignees and the viewer through the list contract', async () => {
  mockGh();
  const data = githubDataSchema.parse(await fetchGithub(hostProject('/filters-test'), true));
  expect(data.available).toBe(true);
  expect(data.issues[0]?.assignees).toEqual(['alice']);
  expect(data.viewerLogin).toBe('alice');
});
it('viewer failure preserves the issue list and its assignees', async () => {
  mockGh(true);
  const data = await fetchGithub(hostProject('/filters-viewer-fail'), true);
  expect(data.available).toBe(true);
  expect(data.issues[0]?.assignees).toEqual(['alice']);
  expect(data.viewerLogin).toBeUndefined();
});
it('dry run includes a usable assignment fixture without a subprocess', async () => {
  vi.stubEnv('HSQ_DRY_RUN', '1');
  const data = githubDataSchema.parse(await fetchGithub(hostProject('/dry-filters')));
  expect(data.viewerLogin).toBeTruthy();
  expect(data.issues.some(i => i.assignees?.includes(data.viewerLogin!))).toBe(true);
  expect(run).not.toHaveBeenCalled();
});

// ---- paged list (hearsay-tools/cezarion#1183) --------------------------------------------
// Page 1 holds issue #1 and ends at cursor `c1`; page 2 (after `c1`) holds issue #2 and is the
// last. Every `gh` call is recorded so a test can verify paged requests and flight detachment.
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
      return ok({ data: { repository: { nameWithOwner: 'o/r', issues: after === 'c1'
        ? { totalCount: 2, pageInfo, nodes: [issueNode(2)] }
        : { totalCount: 2, pageInfo: { hasNextPage: true, endCursor: 'c1' }, nodes: [issueNode(1)] } } } });
    }
    if (query.includes('pullRequests(first')) return ok({ data: { repository: { nameWithOwner: 'o/r', pullRequests: { totalCount: 0, pageInfo, nodes: [] } } } });
    if (query.includes('viewer')) return ok({ data: { viewer: { login: 'alice' } } });
    return cb(new Error('unexpected gh call'), null);
  });
  return calls;
}
const page2 = { issuesCursor: 'c1', prsDone: true };

it('fetches each page independently and detaches in-flight list reads on evictGithubProjectCaches', async () => {
  const root = '/paged-detach';
  const calls = mockPagedGh();
  const first = await fetchGithub(hostProject(root), false, 50);
  const second = await fetchGithub(hostProject(root), false, 50, page2);
  expect(first.issues.map(i => i.number)).toEqual([1]);
  expect(second.issues.map(i => i.number)).toEqual([2]);

  const immediate = run.getMockImplementation()!;
  let finishHeld!: () => void;
  let held!: () => void;
  const listHeld = new Promise<void>(resolve => { held = resolve; });
  run.mockImplementation((...args: unknown[]) => {
    const argv = (args[1] as string[]).join(' ');
    if (argv.includes('issues(first') && argv.includes('after=c1') && !finishHeld) {
      finishHeld = () => immediate(...args);
      held();
      return;
    }
    return immediate(...args);
  });
  const inflight = fetchGithub(hostProject(root), false, 50, page2);
  await listHeld;
  evictGithubProjectCaches(hostProject(root));
  const afterEvict = await fetchGithub(hostProject(root), false, 50, page2);
  expect(afterEvict.issues.map(i => i.number)).toEqual([2]);
  finishHeld();
  expect((await inflight).issues.map(i => i.number)).toEqual([2]);
  expect(calls.filter(c => c === 'issues:c1').length).toBeGreaterThanOrEqual(2);
});
