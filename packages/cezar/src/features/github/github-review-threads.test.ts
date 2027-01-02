// real-clock: fixed ISO fixture timestamps only.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ForgeRateLimitedError } from '@hearsay-tools/squawk/plugin';
import { pullRequestReviewThreadsSchema } from '@hearsay-tools/squawk/plugin/contract/review-threads';
import { createGithubProjectClient } from './github.ts';
import { readGithubReviewThreads } from './github-review-threads.ts';

/** The threads of a review-threads card (spec 2026-12-22-decision-cards §3). */

const PR = { id: 'PR_7', url: 'https://github.com/o/r/pull/7', state: 'OPEN', headRefOid: 'A'.repeat(40) };
const comment = (id: string, patch: object = {}) => ({
  id, url: `${PR.url}#discussion_r${id}`, createdAt: '2026-12-22T10:00:00Z', body: `text ${id}`, author: { login: 'ada' }, ...patch,
});
const thread = (id: string, patch: object = {}, comments = [comment(`${id}1`)]) => ({
  __typename: 'PullRequestReviewThread', id, isResolved: false, isOutdated: false, path: 'src/a.ts', line: 12, originalLine: 10, pullRequest: { id: PR.id },
  opening: { nodes: comments.slice(0, 1) }, comments: { totalCount: comments.length, nodes: comments.slice(-5) }, ...patch,
});
const notFound = (alias: string) => ({ type: 'NOT_FOUND', path: [alias], message: 'Could not resolve to a node' });

function read(nodes: Record<string, unknown>, options: { errors?: unknown[]; pullRequest?: unknown } = {}) {
  const run = vi.fn(async (_query: string, _variables: Record<string, unknown>) => JSON.stringify({
    data: { repository: { pullRequest: options.pullRequest === undefined ? PR : options.pullRequest }, ...nodes }, ...(options.errors ? { errors: options.errors } : {}),
  }));
  const ids = Object.keys(nodes).map((alias) => alias.toUpperCase());
  return { run, answer: readGithubReviewThreads(run, { owner: 'o', repo: 'r' }, 7, ids) };
}

describe('the GitHub review threads of one card', () => {
  it('reads each thread by id, with the addresses that GitHub gives', async () => {
    const { run, answer } = read({ t0: thread('T0'), t1: thread('T1', { isResolved: true }) });
    const value = await answer;
    expect(pullRequestReviewThreadsSchema.parse(value)).toEqual(value);
    expect(value).toMatchObject({ url: PR.url, state: 'open', headSha: 'a'.repeat(40) });
    expect(value.threads).toEqual([
      { state: 'read', threadId: 'T0', isResolved: false, isOutdated: false, path: 'src/a.ts', line: 12, commentCount: 1,
        comments: [{ id: 'T01', url: `${PR.url}#discussion_rT01`, author: 'ada', createdAt: '2026-12-22T10:00:00Z', text: 'text T01', cut: false }] },
      expect.objectContaining({ threadId: 'T1', isResolved: true }),
    ]);
    expect(run).toHaveBeenCalledTimes(1);
    expect(run.mock.calls[0]![1]).toEqual({ owner: 'o', name: 'r', number: 7, t0: 'T0', t1: 'T1' });
    expect(run.mock.calls[0]![0]).not.toContain('T0');
  });

  it('reads the viewer, permissions and bot identity and refuses a different node id', async () => {
    const run = vi.fn(async () => JSON.stringify({ data: {
      viewer: { login: 'operator' }, repository: { pullRequest: PR },
      t0: thread('A', { viewerCanResolve: true, viewerCanReply: false }, [comment('x', { author: { login: 'app', __typename: 'Bot' } })]),
      t1: thread('wrong'),
    } }));
    const pull = await readGithubReviewThreads(run, { owner: 'o', repo: 'r' }, 7, ['A', 'B']);
    expect(pull).toMatchObject({ viewerLogin: 'operator', threads: [
      { state: 'read', viewerCanResolve: true, viewerCanReply: false, comments: [{ authorIsBot: true }] }, { state: 'unread' },
    ] });
    expect(run).toHaveBeenCalledWith(expect.stringContaining('viewerCanResolve'), expect.anything());
  });

  it('one deleted, foreign or failed thread leaves the others', async () => {
    const { answer } = read({
      t0: null, t1: thread('T1', { pullRequest: { id: 'PR_8' } }), t2: { __typename: 'Issue' }, t3: null, t4: null, t5: thread('T5'),
    }, { errors: [notFound('t0'), { type: 'INTERNAL', path: ['t3'], message: 'Something went wrong' }, { type: 'NOT_FOUND', path: ['t4', 'comments'], message: 'x' }] });
    expect((await answer).threads).toEqual([
      { state: 'deleted', threadId: 'T0' },
      { state: 'foreign', threadId: 'T1' },
      { state: 'foreign', threadId: 'T2' },
      { state: 'unread', threadId: 'T3', reason: 'Something went wrong' },
      { state: 'unread', threadId: 'T4', reason: 'x' },
      expect.objectContaining({ state: 'read', threadId: 'T5' }),
    ]);
  });

  it('a thread without data and without an error is unread, not deleted', async () => {
    expect((await read({ t0: null }).answer).threads[0]).toMatchObject({ state: 'unread' });
  });

  it('an outdated thread has the line that it was written on', async () => {
    const { answer } = read({ t0: thread('T0', { isOutdated: true, line: null }), t1: thread('T1', { isOutdated: true, line: null, originalLine: null }) });
    const { threads } = await answer;
    expect(threads[0]).toMatchObject({ isOutdated: true, line: 10 });
    expect(threads[1]).not.toHaveProperty('line');
  });

  it('gives the first and the last five comments, and the full count', async () => {
    const comments = Array.from({ length: 9 }, (_, index) => comment(`c${index}`));
    const [long] = (await read({ t0: thread('T0', {}, comments) }).answer).threads;
    expect(long).toMatchObject({ commentCount: 9, comments: ['c0', 'c4', 'c5', 'c6', 'c7', 'c8'].map((id) => ({ id })) });
    const [short] = (await read({ t0: thread('T0', {}, comments.slice(0, 5)) }).answer).threads;
    expect(short).toMatchObject({ commentCount: 5, comments: ['c0', 'c1', 'c2', 'c3', 'c4'].map((id) => ({ id })) });
  });

  it('reads one more recent comment when verifying a posted reply', async () => {
    const run = vi.fn(async () => JSON.stringify({ data: { repository: { pullRequest: PR }, t0: thread('A') } }));
    const repo = { owner: 'o', repo: 'r' };
    await readGithubReviewThreads(run, repo, 7, ['A']);
    await readGithubReviewThreads(run, repo, 7, ['A'], 'after-reply');
    expect(run).toHaveBeenNthCalledWith(1, expect.stringContaining('comments(last:5)'), expect.anything());
    expect(run).toHaveBeenNthCalledWith(2, expect.stringContaining('comments(last:6)'), expect.anything());
  });

  it('refuses a comment address on another host', async () => {
    for (const url of ['https://github.com.evil.example/o/r/pull/7#x', 'http://github.com/o/r/pull/7#x', 'javascript:alert(1)']) {
      expect((await read({ t0: thread('T0', {}, [comment('A1', { url })]) }).answer).threads[0]).toMatchObject({ state: 'unread' });
    }
  });

  it('gives the time of an edit', async () => {
    const { answer } = read({ t0: thread('T0', {}, [comment('A1', { lastEditedAt: '2026-12-22T11:00:00Z' })]), t1: thread('T1', {}, [comment('B1', { lastEditedAt: null })]) });
    const { threads } = await answer;
    expect(threads[0]).toMatchObject({ comments: [{ editedAt: '2026-12-22T11:00:00Z' }] });
    expect(threads[1]).not.toHaveProperty('comments.0.editedAt');
  });

  it('names a deleted account ghost', async () => {
    expect((await read({ t0: thread('T0', {}, [comment('A1', { author: null })]) }).answer).threads[0]).toMatchObject({ comments: [{ author: 'ghost' }] });
  });

  it('a failed read says what GitHub said, not the query', async () => {
    const failed = Object.assign(new Error('Command failed: gh api graphql -f query=query($owner:String!)'), { stderr: 'gh: Bad credentials (HTTP 401)\n' });
    await expect(readGithubReviewThreads(vi.fn().mockRejectedValue(failed), { owner: 'o', repo: 'r' }, 7, ['A'])).rejects.toThrow(/^gh: Bad credentials \(HTTP 401\)$/);
    const limited = new ForgeRateLimitedError('later');
    await expect(readGithubReviewThreads(vi.fn().mockRejectedValue(limited), { owner: 'o', repo: 'r' }, 7, ['A'])).rejects.toBe(limited);
  });

  it('fails when the pull request cannot be read', async () => {
    await expect(read({ t0: thread('T0') }, { pullRequest: null }).answer).rejects.toThrow('GitHub has no pull request o/r#7.');
  });
});

describe('the GitHub project client', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('answers an example in a dry run and names a missing remote', async () => {
    vi.stubEnv('HSQ_DRY_RUN', '1');
    const value = await createGithubProjectClient({ repoRoot: '/r' }).prReviewThreads(7, ['A', 'B']);
    expect(pullRequestReviewThreadsSchema.parse(value).threads).toHaveLength(2);
    vi.stubEnv('HSQ_DRY_RUN', '0');
    await expect(createGithubProjectClient({ repoRoot: '/r' }).prReviewThreads(7, ['A'])).rejects.toThrow('This project has no GitHub remote.');
  });
});
