import { afterEach, describe, expect, it, vi } from 'vitest';
import { ForgeRateLimitedError, type ForgePrOverview } from '@hearsay-tools/squawk/plugin';
const execFileMock = vi.hoisted(() => vi.fn());
vi.mock('node:child_process', async original => ({
  ...await original<typeof import('node:child_process')>(),
  execFile: (...args: unknown[]) => execFileMock(...args),
}));
import { createGithubProjectClient } from './github.ts';
import { readGithubPrOverview, topAreas } from './github-pr-overview.ts';

/** The size, reviews and threads of a merge card (spec 2026-12-22-decision-cards §1). */

const REPOSITORY = { owner: 'o', repo: 'r' };
type Read = 'totals' | 'files' | 'reviews' | 'threads';
interface Answers {
  totals?: unknown;
  files?: (page: number) => unknown;
  reviews?: unknown;
  threads?: (page: number) => { totalCount: number; resolved: boolean[]; next: string | null };
  fail?: Partial<Record<Read, Error>>;
}

function readOf(args: string[]): Read {
  const text = args.join(' ');
  if (text.includes('reviewThreads')) return 'threads';
  if (text.includes('latestOpinionatedReviews')) return 'reviews';
  return text.includes('/files?') ? 'files' : 'totals';
}

function gh(answers: Answers) {
  let threadPage = 0;
  return vi.fn(async (args: string[]) => {
    const read = readOf(args);
    const error = answers.fail?.[read];
    if (error) throw error;
    const pullRequest = (value: unknown) => ({ data: { repository: { pullRequest: value } } });
    switch (read) {
      case 'totals': return JSON.stringify(answers.totals ?? { additions: 15, deletions: 4, changedFiles: 2 });
      case 'files': return JSON.stringify((answers.files ?? (() => [['packages/web/src/a.ts', 10, 4], ['README.md', 5, 0]]))(Number(/[?&]page=(\d+)/.exec(args.join(' '))![1])));
      case 'reviews': return JSON.stringify(pullRequest({ latestOpinionatedReviews: { nodes: answers.reviews ?? [] } }));
      case 'threads': {
        const page = (answers.threads ?? (() => ({ totalCount: 0, resolved: [], next: null })))(++threadPage);
        return JSON.stringify(pullRequest({ reviewThreads: {
          totalCount: page.totalCount, pageInfo: { hasNextPage: page.next !== null, endCursor: page.next }, nodes: page.resolved.map((isResolved) => ({ isResolved })),
        } }));
      }
    }
  });
}

async function settled({ size, reviews, threads }: ForgePrOverview) {
  const failed = (error: Error) => ({ failed: error });
  const [sizeRead, reviewsRead, threadsRead] = await Promise.all([size.catch(failed), reviews.catch(failed), threads.catch(failed)]);
  return { size: sizeRead, reviews: reviewsRead, threads: threadsRead };
}
const overview = (answers: Answers) => {
  const run = gh(answers);
  return { run, read: settled(readGithubPrOverview(run, REPOSITORY, 7)) };
};

describe('GitHub pull request overview', () => {
  it('reads size, reviews and threads', async () => {
    const { read } = overview({
      reviews: [{ state: 'APPROVED', author: { login: 'ada' } }, { state: 'CHANGES_REQUESTED', author: { login: 'bo' } }, { state: 'DISMISSED', author: { login: 'cy' } }, { state: 'APPROVED', author: null }],
      threads: () => ({ totalCount: 3, resolved: [true, false, true], next: null }),
    });
    expect(await read).toEqual({
      size: { files: 2, additions: 15, deletions: 4, areas: [{ path: 'packages/web', lines: 14 }, { path: 'top-level files', lines: 5 }] },
      reviews: { approvedBy: ['ada', 'ghost'], changesRequestedBy: ['bo'] },
      threads: { total: 3, read: 3, unresolved: 1 },
    });
  });

  it.each([['totals', 'size'], ['files', 'size'], ['reviews', 'reviews'], ['threads', 'threads']] as const)(
    'a failed %s read fails only %s', async (failed, fact) => {
      const result = await overview({ fail: { [failed]: new Error('HTTP 502') } }).read;
      expect(result[fact]).toMatchObject({ failed: { message: expect.stringContaining('HTTP 502') } });
      for (const other of (['size', 'reviews', 'threads'] as const).filter((name) => name !== fact)) {
        expect(result[other]).not.toHaveProperty('failed');
      }
    });

  it('reads at most 300 files: totals stay from the pull request, areas name the limit', async () => {
    const files = vi.fn((page: number) => Array.from({ length: 100 }, (_, index) => [`src/page-${page}/${index}.ts`, 1, 0]));
    const { size } = await overview({ totals: { additions: 900, deletions: 100, changedFiles: 812 }, files }).read;
    expect(files.mock.calls.map(([page]) => page)).toEqual([1, 2, 3]);
    expect(size).toMatchObject({ files: 812, additions: 900, deletions: 100, areasFromFirst: 300 });
  });

  it('exactly 300 files need no limit note', async () => {
    const { size } = await overview({
      totals: { additions: 300, deletions: 0, changedFiles: 300 },
      files: (page) => Array.from({ length: 100 }, (_, index) => [`src/${page}/${index}.ts`, 1, 0]),
    }).read;
    expect(size).not.toHaveProperty('areasFromFirst');
  });

  it('reads at most three pages of threads and says how many it read', async () => {
    const { run, read } = overview({
      threads: (page) => ({ totalCount: 412, resolved: Array.from({ length: 100 }, (_, index) => index >= page), next: `cursor-${page}` }),
    });
    expect((await read).threads).toEqual({ total: 412, read: 300, unresolved: 6 });
    const pages = run.mock.calls.map(([args]) => args.join(' ')).filter((text) => text.includes('reviewThreads'));
    expect(pages).toHaveLength(3);
    expect(pages[2]).toContain('cursor-2');
  });

  it('a slow page of threads holds back neither the size nor the reviews', async () => {
    const answer = gh({});
    const run = (args: string[]) => (readOf(args) === 'threads' ? new Promise<string>(() => {}) : answer(args));
    const { size, reviews } = readGithubPrOverview(run, REPOSITORY, 7);
    expect(await size).toMatchObject({ files: 2 });
    expect(await reviews).toEqual({ approvedBy: [], changesRequestedBy: [] });
  });

  it('a rate limit stays a rate limit', async () => {
    const { reviews } = await overview({ fail: { reviews: new ForgeRateLimitedError('GitHub rate limit') } }).read;
    expect(reviews).toEqual({ failed: expect.any(ForgeRateLimitedError) });
  });

  it('names an area by its first two folder levels and keeps the five largest, ties by name', () => {
    const lines = (path: string, count: number) => ({ path, lines: count });
    expect(topAreas([
      lines('docs/x.md', 1), lines('docs/adr/y.md', 2), lines('packages/web/src/a/b.ts', 9), lines('packages/web/c.ts', 1),
      lines('z/z/1', 3), lines('a/a/1', 3), lines('m/m/1', 4),
    ])).toEqual([
      { path: 'packages/web', lines: 10 }, { path: 'm/m', lines: 4 }, { path: 'a/a', lines: 3 }, { path: 'z/z', lines: 3 }, { path: 'docs/adr', lines: 2 },
    ]);
  });
});

describe('the overview of a fork checkout', () => {
  afterEach(() => { vi.unstubAllEnvs(); execFileMock.mockReset(); });

  /** `gh` in a fork: a request that names no repository answers for the upstream, which has a pull request 7 too. */
  function forkCheckout() {
    vi.stubEnv('HSQ_DRY_RUN', '0');
    const own = gh({ reviews: [{ state: 'APPROVED', author: { login: 'fork-reviewer' } }], threads: () => ({ totalCount: 1, resolved: [false], next: null }) });
    const upstream = gh({
      totals: { additions: 900, deletions: 900, changedFiles: 90 }, files: () => [['upstream/x.ts', 900, 900]],
      reviews: [{ state: 'APPROVED', author: { login: 'upstream-reviewer' } }], threads: () => ({ totalCount: 40, resolved: [true], next: null }),
    });
    execFileMock.mockImplementation((_file, args: string[], _options, reply) => {
      if (args[0] === 'repo') return reply(null, { stdout: 'upstream/app\n', stderr: '' });
      const text = args.join(' ');
      const answer = text.includes('me/app') || (text.includes('owner=me') && /\b(name|repo)=app\b/.test(text)) ? own : upstream;
      void answer(args).then((stdout) => reply(null, { stdout, stderr: '' }));
    });
  }

  it('reads the pull request of the project, not the one with the same number upstream', async () => {
    forkCheckout();
    const client = createGithubProjectClient({ repoRoot: '/fork', remote: { host: 'github.com', owner: 'me', repo: 'app' } });
    expect(await settled(client.prOverview(7))).toMatchObject({
      size: { files: 2, additions: 15, deletions: 4, areas: [{ path: 'packages/web' }, { path: 'top-level files' }] },
      reviews: { approvedBy: ['fork-reviewer'] },
      threads: { total: 1, unresolved: 1 },
    });
  });

  it('reads nothing for a project without a remote', () => {
    forkCheckout();
    expect(() => createGithubProjectClient({ repoRoot: '/fork' }).prOverview(7)).toThrow('This project has no GitHub remote.');
    expect(execFileMock).not.toHaveBeenCalled();
  });
});
