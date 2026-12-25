import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { __clearPrListCacheForTests, COMMITS_PER_QUERY, createGithubBranchForge, fetchCommitBatch, fetchHeadBatch, fetchOpenPrs, HEADS_PER_QUERY, OPEN_PRS_PAGES_MAX, OPEN_PRS_PER_LISTING } from './github-branch-forge.ts';
import { HOST_LOGIN } from './github-cli.ts';
import { classifyBranches } from '../../server/repo-branches.ts';
import { commit, git, owners, runRecord, taskBranch } from '../../server/repo-branches.testkit.ts';

const node = (n: number, head: string, extra: Record<string, unknown> = {}) => ({
  number: n, url: `https://github.com/acme/demo/pull/${n}`, headRefName: head, baseRefName: 'main',
  headRefOid: 'a'.repeat(40), mergeCommit: { oid: 'b'.repeat(40) }, state: 'MERGED', isDraft: false, ...extra,
});

describe('per-head PR lookup (hearsay-tools/cezarion#2268)', () => {
  afterEach(() => {
    __clearPrListCacheForTests();
    vi.unstubAllEnvs();
  });

  it('passes heads as variables, and names a head incomplete when its PRs need another page', async () => {
    let seen: { query: string; variables: Record<string, string | number> } | undefined;
    const result = await fetchHeadBatch(async (query, variables) => {
      seen = { query, variables };
      return JSON.stringify({ data: { repository: {
        h0: { pageInfo: { hasNextPage: false }, nodes: [node(4, 'fix/"quoted"'), node(5, 'other')] },
        h1: { pageInfo: { hasNextPage: true }, nodes: [node(6, 'cez/busy')] },
      } } });
    }, 'acme', 'demo', ['fix/"quoted"', 'cez/busy']);
    expect(seen?.query).not.toContain('quoted');
    expect(seen?.variables).toMatchObject({ owner: 'acme', name: 'demo', h0: 'fix/"quoted"', h1: 'cez/busy' });
    // A node for some other head is never filed under this one.
    expect(result.complete.get('fix/"quoted"')?.map((pr) => pr.number)).toEqual([4]);
    expect(result.incomplete).toEqual(['cez/busy']);
  });

  it('names every head of a failed or unreadable batch incomplete, and the batch failed', async () => {
    const heads = ['a', 'b'];
    for (const reply of [async () => { throw new Error('rate limited'); }, async () => 'not json', async () => JSON.stringify({ data: { repository: null } })]) {
      expect(await fetchHeadBatch(reply, 'o', 'n', heads)).toMatchObject({ failed: true, incomplete: heads });
    }
    const paged = await fetchHeadBatch(async () => JSON.stringify({ data: { repository: { h0: { pageInfo: { hasNextPage: true }, nodes: [] } } } }), 'o', 'n', ['a']);
    expect(paged).toMatchObject({ failed: false, incomplete: ['a'] });
  });

  it('is unavailable when a batch fails, so the classifier reports PR state unknown', async () => {
    vi.stubEnv('HSQ_DRY_RUN', '');
    const forge = createGithubBranchForge(HOST_LOGIN, {
      handle: async () => ({ owner: 'acme', name: 'demo' }),
      graphql: () => async () => { throw new Error('GitHub unreachable'); },
    });
    const answer = await forge.prsForHeads('/unreachable', ['cez/aaaaaaaa']);
    expect(answer.available).toBe(false);
    expect([...answer.incomplete]).toEqual(['cez/aaaaaaaa']);

    const root = mkdtempSync(join(tmpdir(), 'cez-forge-down-'));
    try {
      await git(root, 'init', '-q', '-b', 'main');
      await commit(root, 'base.txt', 'base');
      await taskBranch(root, 'cez/aaaaaaaa', 1);
      const { payload } = await classifyBranches({
        root, runs: owners([runRecord('aaaaaaaa-1', 'done')]), isActive: () => false, currentBranch: 'main', hasRemote: true, forge,
      });
      expect(payload.prStateKnown).toBe(false);
      expect(payload.branches.find((b) => b.name === 'cez/aaaaaaaa')?.class).toBe('not-landed');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('starts four batches together and shares overlapping in-flight heads', async () => {
    vi.stubEnv('HSQ_DRY_RUN', '');
    let start!: () => void;
    const started = new Promise<void>((resolve) => { start = resolve; });
    let unblock!: () => void;
    const release = new Promise<void>((resolve) => { unblock = resolve; });
    let calls = 0;
    const forge = createGithubBranchForge(HOST_LOGIN, { handle: async () => ({ owner: 'o', name: 'n' }), graphql: () => async (_q, vars) => {
      if (++calls === 4) start();
      await release;
      const entries = Object.entries(vars).filter(([key]) => /^h\d+$/.test(key));
      if (vars.h0 === 'h50') throw new Error('offline');
      return JSON.stringify({ data: { repository: Object.fromEntries(entries.map(([key, head]) => [key,
        { pageInfo: { hasNextPage: head === 'h100' }, nodes: [node(1, String(head))] }])) } });
    } });
    const heads = Array.from({ length: 201 }, (_, i) => `h${i}`);
    const first = forge.prsForHeads('/parallel', heads);
    await started;
    const overlap = forge.prsForHeads('/parallel', ['h0']);
    unblock();
    const [result, shared] = await Promise.all([first, overlap]);
    expect(calls).toBe(5);
    expect(result.available).toBe(false);
    expect(result.incomplete.size).toBe(51);
    expect(shared.prs.map((pr) => pr.headRefName)).toEqual(['h0']);
    expect((await forge.prsForHeads('/parallel', ['h0'])).prs).toEqual(shared.prs);
    expect(calls).toBe(5);
  });

  it('asks in batches, serves a repeat from the cache, and is unavailable without a repository handle', async () => {
    vi.stubEnv('HSQ_DRY_RUN', '');
    const queries: string[][] = [];
    const forge = createGithubBranchForge(HOST_LOGIN, {
      handle: async () => ({ owner: 'acme', name: 'demo' }),
      graphql: () => async (_query, variables) => {
        const heads = Object.entries(variables).filter(([key]) => /^h\d+$/.test(key)).map(([, value]) => String(value));
        queries.push(heads);
        return JSON.stringify({ data: { repository: Object.fromEntries(heads.map((head, i) => [`h${i}`, { pageInfo: { hasNextPage: false }, nodes: [node(i + 1, head)] }])) } });
      },
    });
    const heads = Array.from({ length: HEADS_PER_QUERY * 2 + 20 }, (_, i) => `cez/${String(i).padStart(8, '0')}`);
    const first = await forge.prsForHeads('/repo', heads);
    expect(queries.map((batch) => batch.length)).toEqual([HEADS_PER_QUERY, HEADS_PER_QUERY, 20]);
    expect(first.prs).toHaveLength(heads.length);
    expect(first.incomplete.size).toBe(0);
    const again = await forge.prsForHeads('/repo', heads);
    expect(queries).toHaveLength(3);
    expect(again.prs).toHaveLength(heads.length);

    const noHandle = createGithubBranchForge(HOST_LOGIN, { handle: async () => null, graphql: () => async () => { throw new Error('never asked'); } });
    expect(await noHandle.prsForHeads('/other', ['cez/x'])).toEqual({ available: false, prs: [], incomplete: new Set(['cez/x']) });
  });
});

describe('per-commit PR lookup', () => {
  afterEach(() => {
    __clearPrListCacheForTests();
    vi.unstubAllEnvs();
  });

  const sha = (n: number) => n.toString(16).padStart(40, '0');
  const connection = (nodes: unknown[], hasNextPage = false) => ({ associatedPullRequests: { pageInfo: { hasNextPage }, nodes } });

  it('files every PR that contains a commit under it, whatever its head, and names a commit with more PRs incomplete', async () => {
    let seen: { query: string; variables: Record<string, string | number> } | undefined;
    const result = await fetchCommitBatch(async (query, variables) => {
      seen = { query, variables };
      return JSON.stringify({ data: { repository: { c0: connection([node(4, 'fix/other-name')]), c1: null, c2: {}, c3: connection([], true) } } });
    }, 'acme', 'demo', [sha(1), sha(2), sha(3), sha(4)]);
    expect(seen?.query).toContain('$c0: GitObjectID!');
    expect(seen?.query).not.toContain(sha(1));
    expect(seen?.variables).toMatchObject({ owner: 'acme', name: 'demo', c0: sha(1), c3: sha(4) });
    expect(result.complete.get(sha(1))).toEqual([expect.objectContaining({ number: 4, headRefName: 'fix/other-name', state: 'merged' })]);
    // A commit GitHub does not have, or an object that is no commit, is in no PR.
    expect(result.complete.get(sha(2))).toEqual([]);
    expect(result.complete.get(sha(3))).toEqual([]);
    expect(result).toMatchObject({ failed: false, incomplete: [sha(4)] });
  });

  it('names every commit of a failed or unreadable batch incomplete, and the batch failed', async () => {
    const commits = [sha(1), sha(2)];
    for (const reply of [async () => { throw new Error('rate limited'); }, async () => 'not json', async () => JSON.stringify({ data: { repository: null } })]) {
      expect(await fetchCommitBatch(reply, 'o', 'n', commits)).toMatchObject({ failed: true, incomplete: commits });
    }
  });

  it('asks in batches, serves a repeat from the cache, and is unavailable without a repository handle or after a failed batch', async () => {
    vi.stubEnv('HSQ_DRY_RUN', '');
    const queries: string[][] = [];
    const forge = createGithubBranchForge(HOST_LOGIN, {
      handle: async () => ({ owner: 'acme', name: 'demo' }),
      graphql: () => async (_query, variables) => {
        const commits = Object.entries(variables).filter(([key]) => /^c\d+$/.test(key)).map(([, value]) => String(value));
        queries.push(commits);
        return JSON.stringify({ data: { repository: Object.fromEntries(commits.map((_, i) => [`c${i}`, connection([node(i + 1, `fix/${i}`)])])) } });
      },
    });
    const commits = Array.from({ length: COMMITS_PER_QUERY + 5 }, (_, i) => sha(i + 1));
    const first = await forge.prsForCommits('/repo', commits);
    expect(queries.map((batch) => batch.length)).toEqual([COMMITS_PER_QUERY, 5]);
    expect(first).toMatchObject({ available: true, incomplete: new Set() });
    expect(first.prs.size).toBe(commits.length);
    const again = await forge.prsForCommits('/repo', commits);
    expect(queries).toHaveLength(2);
    expect(again.prs.get(sha(1))?.map((pr) => pr.number)).toEqual([1]);

    const noHandle = createGithubBranchForge(HOST_LOGIN, { handle: async () => null, graphql: () => async () => { throw new Error('never asked'); } });
    expect(await noHandle.prsForCommits('/other', [sha(1)])).toEqual({ available: false, prs: new Map(), incomplete: new Set([sha(1)]) });
    const down = createGithubBranchForge(HOST_LOGIN, { handle: async () => ({ owner: 'o', name: 'n' }), graphql: () => async () => { throw new Error('GitHub unreachable'); } });
    expect(await down.prsForCommits('/down', [sha(1)])).toMatchObject({ available: false, incomplete: new Set([sha(1)]) });
  });
});

describe('the open-PR listing of branch rows (hearsay-tools/squawk#4378)', () => {
  afterEach(() => {
    __clearPrListCacheForTests();
    vi.unstubAllEnvs();
  });

  const reply = (nodes: unknown[], pageInfo: { hasNextPage: boolean; endCursor: string | null } = { hasNextPage: false, endCursor: null }) =>
    JSON.stringify({ data: { repository: { pullRequests: { pageInfo, nodes } } } });

  it('lists open PRs from the repository\'s own branches and leaves fork PRs out', async () => {
    const answer = await fetchOpenPrs(async () => reply([
      node(1, 'feature/a', { state: 'OPEN', mergeCommit: null, isCrossRepository: false }),
      node(2, 'feature/b', { state: 'OPEN', isDraft: true, mergeCommit: null, isCrossRepository: false }),
      node(3, 'main', { state: 'OPEN', mergeCommit: null, isCrossRepository: true }),
    ]), 'acme', 'demo');
    expect(answer.available).toBe(true);
    expect(answer.prs.map((pr) => [pr.number, pr.headRefName, pr.state])).toEqual([[1, 'feature/a', 'open'], [2, 'feature/b', 'draft']]);
  });

  it('reads every page of the listing, so newer fork PRs never push a local branch\'s PR out', async () => {
    const asked: Array<string | number | undefined> = [];
    const forks = Array.from({ length: OPEN_PRS_PER_LISTING }, (_, i) => node(1000 + i, 'main', { state: 'OPEN', mergeCommit: null, isCrossRepository: true }));
    const answer = await fetchOpenPrs(async (_query, variables) => {
      asked.push(variables.after);
      return variables.after === undefined
        ? reply(forks, { hasNextPage: true, endCursor: 'c1' })
        : reply([node(7, 'feature/local', { state: 'OPEN', mergeCommit: null, isCrossRepository: false })], { hasNextPage: false, endCursor: null });
    }, 'acme', 'demo');
    expect(asked).toEqual([undefined, 'c1']);
    expect(answer).toMatchObject({ available: true, prs: [{ number: 7, headRefName: 'feature/local' }] });
  });

  it('stops at the page limit and keeps what it read', async () => {
    let pages = 0;
    const answer = await fetchOpenPrs(async () => {
      pages++;
      return reply([node(pages, `feature/${pages}`, { state: 'OPEN', mergeCommit: null, isCrossRepository: false })], { hasNextPage: true, endCursor: `c${pages}` });
    }, 'acme', 'demo');
    expect(pages).toBe(OPEN_PRS_PAGES_MAX);
    expect(answer.prs).toHaveLength(OPEN_PRS_PAGES_MAX);
  });

  it('answers unavailable for a failed or unreadable reply', async () => {
    expect(await fetchOpenPrs(async () => { throw new Error('offline'); }, 'o', 'n')).toEqual({ available: false, prs: [] });
    expect(await fetchOpenPrs(async () => 'not json', 'o', 'n')).toEqual({ available: false, prs: [] });
    expect(await fetchOpenPrs(async () => JSON.stringify({ data: { repository: null } }), 'o', 'n')).toEqual({ available: false, prs: [] });
  });

  it('lists once per minute, and asks again after a failed listing', async () => {
    vi.stubEnv('HSQ_DRY_RUN', '');
    let calls = 0;
    let fail = true;
    const forge = createGithubBranchForge(HOST_LOGIN, {
      handle: async () => ({ owner: 'acme', name: 'demo' }),
      graphql: () => async () => {
        calls++;
        if (fail) throw new Error('offline');
        return reply([node(1, 'feature/a', { state: 'OPEN', mergeCommit: null, isCrossRepository: false })]);
      },
    });
    expect((await forge.openPrs('/repo')).available).toBe(false);
    fail = false;
    expect((await forge.openPrs('/repo')).prs).toHaveLength(1);
    expect((await forge.openPrs('/repo')).prs).toHaveLength(1);
    expect(calls).toBe(2);
  });
});

/**
 * The regression this lookup replaced: one newest-first `gh pr list` of 500 PRs, read as the whole
 * history. A squash-merged branch whose PR is older than the newest 500 lost its only merge evidence
 * and stayed `not-landed` for good. A `gh` on PATH serves a repository of 600 PRs whichever way
 * the forge asks.
 */
describe('the default forge, against a repository with more than 500 PRs', () => {
  let root: string;
  let bin: string;

  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), 'cez-forge-history-'));
    bin = mkdtempSync(join(tmpdir(), 'cez-forge-bin-'));
    await git(root, 'init', '-q', '-b', 'main');
    await git(root, 'remote', 'add', 'origin', 'https://github.com/acme/demo.git');
    await commit(root, 'base.txt', 'base');
  });

  afterEach(() => {
    __clearPrListCacheForTests();
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
    rmSync(bin, { recursive: true, force: true });
  });

  it('finds the merged PR of a branch older than the newest 500', async () => {
    const tip = await taskBranch(root, 'cez/oldest01', 1);
    const squash = await commit(root, 'squash.txt', 'Squash the oldest (#1)');
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, 'gh'), FAKE_GH);
    chmodSync(join(bin, 'gh'), 0o755);
    vi.stubEnv('PATH', `${bin}${delimiter}${process.env.PATH ?? ''}`);
    vi.stubEnv('HSQ_DRY_RUN', '');
    vi.stubEnv('FAKE_GH_HEAD', 'cez/oldest01');
    vi.stubEnv('FAKE_GH_TIP', tip);
    vi.stubEnv('FAKE_GH_MERGE', squash);

    const { payload } = await classifyBranches({
      root, runs: owners([runRecord('oldest01-1', 'done')]), isActive: () => false,
      currentBranch: 'main', hasRemote: true, forge: createGithubBranchForge(HOST_LOGIN),
    });
    expect(payload.branches.find((b) => b.name === 'cez/oldest01')?.class).toBe('merged');
    expect(payload.prStateKnown).toBe(true);
  });
});

/** 600 PRs, number 1 the oldest: the merged PR of `FAKE_GH_HEAD`. Answers `repo view`, `pr list` (newest
 *  first, up to `--limit`) and per-head GraphQL. */
const FAKE_GH = `#!/usr/bin/env node
const args = process.argv.slice(2);
const TOTAL = 600;
const pr = (n) => n === 1
  ? { number: 1, url: 'https://github.com/acme/demo/pull/1', headRefName: process.env.FAKE_GH_HEAD, baseRefName: 'main', headRefOid: process.env.FAKE_GH_TIP, mergeCommit: { oid: process.env.FAKE_GH_MERGE }, state: 'MERGED', isDraft: false }
  : { number: n, url: 'https://github.com/acme/demo/pull/' + n, headRefName: 'feat/n' + n, baseRefName: 'main', headRefOid: '0'.repeat(40), mergeCommit: null, state: 'CLOSED', isDraft: false };
if (args[0] === 'repo' && args[1] === 'view') { console.log('acme/demo'); process.exit(0); }
if (args[0] === 'pr' && args[1] === 'list') {
  const limit = Number(args[args.indexOf('--limit') + 1]);
  const out = [];
  for (let n = TOTAL; n > TOTAL - limit && n > 0; n--) out.push(pr(n));
  console.log(JSON.stringify(out));
  process.exit(0);
}
if (args[0] === 'api' && args[1] === 'graphql') {
  const repository = {};
  for (let i = 2; i < args.length; i += 2) {
    const [key, ...rest] = args[i + 1].split('=');
    if (!/^h\\d+$/.test(key)) continue;
    const head = rest.join('=');
    const nodes = [];
    for (let n = 1; n <= TOTAL; n++) if (pr(n).headRefName === head) nodes.push(pr(n));
    repository[key] = { pageInfo: { hasNextPage: false }, nodes };
  }
  console.log(JSON.stringify({ data: { repository } }));
  process.exit(0);
}
process.exit(1);
`;
