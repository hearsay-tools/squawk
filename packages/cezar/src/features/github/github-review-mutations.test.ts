// real-clock: mock gh execution; no network or sleeps.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createGithubProjectClient } from './github.ts';

const exec = vi.hoisted(() => vi.fn());
vi.mock('node:child_process', async original => ({
  ...await original<typeof import('node:child_process')>(),
  execFile: (...args: unknown[]) => exec(...args),
}));

const remote = { host: 'github.com', owner: 'org', repo: 'repo' };
const client = createGithubProjectClient({ repoRoot: '/review-mutations', remote });
const canProceed = () => true;
const threadId = 'PRRT_node';
const body = '@file\n$var { quoted: "here" } ';
const reply = { action: 'reply', threadId, body, canProceed } as const;
const resolve = { action: 'resolve', threadId, canProceed } as const;
const posted = { data: { addPullRequestReviewThreadReply: { comment: { id: 'comment', state: 'SUBMITTED' } } } };
const resolved = { data: { resolveReviewThread: { thread: { id: threadId, isResolved: true } } } };

function response(output: unknown): void {
  exec.mockImplementationOnce((_command, _args, _options, callback) => callback(null, { stdout: JSON.stringify(output), stderr: '' }));
}

beforeEach(() => {
  vi.stubEnv('HSQ_DRY_RUN', '0');
  exec.mockReset();
});
afterEach(() => vi.unstubAllEnvs());

describe('the project GitHub client writes one review action at a time', () => {
  it('uses GraphQL variables, raw string arguments and separate reply and resolve mutations', async () => {
    response(posted);
    response(resolved);
    await expect(client.mutateReviewThread(7, reply)).resolves.toEqual({ commentId: 'comment' });
    await expect(client.mutateReviewThread(7, resolve)).resolves.toEqual({});
    expect(exec).toHaveBeenCalledTimes(2);
    expect(exec.mock.calls[0]![1]).toEqual([
      'api', 'graphql', '-f', expect.stringContaining('addPullRequestReviewThreadReply'), '-f', `id=${threadId}`, '-f', `body=${body}`,
    ]);
    expect(exec.mock.calls[1]![1]).toEqual(['api', 'graphql', '-f', expect.stringContaining('resolveReviewThread'), '-f', `id=${threadId}`]);
  });

  it('checks the claim at dispatch and never writes in dry runs or without a remote', async () => {
    await expect(client.mutateReviewThread(7, { ...reply, canProceed: () => false })).rejects.toThrow('submission changed');
    await expect(createGithubProjectClient({ repoRoot: '/no-remote' }).mutateReviewThread(7, resolve)).rejects.toThrow('unavailable');
    vi.stubEnv('HSQ_DRY_RUN', '1');
    await expect(client.mutateReviewThread(7, reply)).rejects.toThrow('unavailable');
    expect(exec).not.toHaveBeenCalled();
  });

  it('never retries a partial mutation response or accepts a pending comment or a different thread', async () => {
    response({ ...posted, errors: [{ message: 'invalid' }] });
    response({ data: { addPullRequestReviewThreadReply: { comment: { id: 'pending', state: 'PENDING' } } } });
    response({ data: { resolveReviewThread: { thread: { id: 'other', isResolved: true } } } });
    await expect(client.mutateReviewThread(7, reply)).rejects.toThrow();
    await expect(client.mutateReviewThread(7, reply)).rejects.toThrow();
    await expect(client.mutateReviewThread(7, resolve)).rejects.toThrow('different thread');
    expect(exec).toHaveBeenCalledTimes(3);
  });
});
