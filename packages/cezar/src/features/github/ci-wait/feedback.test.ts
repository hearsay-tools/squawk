// real-clock: fixed ISO timestamps and mocked child-process GraphQL fixture replies only.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GithubRequestGate } from '../../../core/github-request-gate.ts';
import { GithubCiClient } from './github.ts';

const pr = {
  prUrl: 'https://github.com/org/repo/pull/12',
  repository: 'org/repo',
  prNumber: 12,
  headSha: 'a'.repeat(40),
};

const cleanup: Array<() => void> = [];
afterEach(() => {
  for (const fn of cleanup.splice(0)) fn();
  vi.restoreAllMocks();
});

function makeLifecycleSnapshot(patch: Record<string, unknown> = {}) {
  return {
    url: pr.prUrl,
    number: 12,
    headRefOid: pr.headSha,
    baseRefName: 'main',
    isDraft: false,
    state: 'OPEN',
    mergeable: 'MERGEABLE',
    mergeStateStatus: 'CLEAN',
    mergedAt: null,
    mergeCommit: null,
    reviewDecision: 'APPROVED',
    isInMergeQueue: false,
    autoMergeRequest: null,
    timelineItems: { nodes: [] },
    ...patch,
  };
}

function makeLevel1Snapshot(patch: Record<string, unknown> = {}) {
  return {
    ...makeLifecycleSnapshot(),
    reviewThreads: {
      totalCount: 1,
      pageInfo: { hasNextPage: false, endCursor: null },
      nodes: [
        {
          id: 'PRRT_1',
          isResolved: false,
          isOutdated: false,
          comments: { totalCount: 1, nodes: [{ id: 'PRRC_1' }] },
        },
      ],
    },
    reviews: {
      nodes: [{ id: 'PRR_1', state: 'COMMENTED', submittedAt: '2026-11-04T06:00:00Z' }],
    },
    comments: {
      totalCount: 1,
      nodes: [{ id: 'IC_1' }],
    },
    ...patch,
  };
}

/** Sequential GraphQL mock process that logs every argv call to disk and serves queued JSON responses. */
function queuedClient(
  responses: Array<{ code?: number; stdout?: unknown; stderr?: string }>,
  options: { gate?: GithubRequestGate; env?: NodeJS.ProcessEnv } = {},
) {
  const dir = mkdtempSync(join(tmpdir(), 'hsq-feedback-'));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const queueFile = join(dir, 'queue.json');
  const logFile = join(dir, 'calls.jsonl');
  writeFileSync(queueFile, JSON.stringify(responses));
  const script = `
    const fs = require('node:fs');
    const args = process.argv.slice(1);
    fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify(args) + '\\n');
    const queue = JSON.parse(fs.readFileSync(${JSON.stringify(queueFile)}, 'utf8'));
    const next = queue.shift();
    fs.writeFileSync(${JSON.stringify(queueFile)}, JSON.stringify(queue));
    if (!next) { process.stderr.write('unexpected extra call'); process.exit(2); }
    if (next.stderr) process.stderr.write(next.stderr);
    if (next.stdout !== undefined) process.stdout.write(typeof next.stdout === 'string' ? next.stdout : JSON.stringify(next.stdout));
    process.exit(next.code ?? 0);
  `;
  const client = new GithubCiClient({
    command: { file: process.execPath, args: ['-e', script] },
    ...(options.gate ? { gate: options.gate } : {}),
    ...(options.env ? { env: options.env } : {}),
  });
  const calls = (): string[][] => {
    try {
      return readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line) as string[]);
    } catch {
      return [];
    }
  };
  return { client, calls };
}

describe('GithubCiClient.readLifecycle', () => {
  it('reads lifecycle, draft, base branch, reviewDecision, and queue/auto-merge state in one GraphQL call through GithubRequestGate', async () => {
    const gate = new GithubRequestGate();
    const runSpy = vi.spyOn(gate, 'run');
    const { client, calls } = queuedClient([
      {
        stdout: {
          data: {
            repository: {
              pullRequest: makeLifecycleSnapshot({
                isDraft: true,
                baseRefName: 'release/v2',
                reviewDecision: 'CHANGES_REQUESTED',
                isInMergeQueue: false,
                autoMergeRequest: { enabledAt: '2026-11-04T07:00:00Z' },
                timelineItems: {
                  nodes: [{ __typename: 'RemovedFromMergeQueueEvent', createdAt: '2026-11-04T06:33:39Z', reason: 'failed_checks' }],
                },
              }),
            },
          },
        },
      },
    ], { gate });

    const result = await client.readLifecycle(pr, new AbortController().signal);
    expect(result).toEqual({
      headSha: pr.headSha,
      mergeable: 'MERGEABLE',
      mergeStateStatus: 'CLEAN',
      state: 'OPEN',
      isDraft: true,
      baseRefName: 'release/v2',
      reviewDecision: 'CHANGES_REQUESTED',
      mergeRequest: {
        isInMergeQueue: false,
        autoMergeEnabled: true,
        event: { kind: 'queue_removal', createdAt: '2026-11-04T06:33:39Z', reason: 'failed_checks' },
      },
    });
    expect(runSpy).toHaveBeenCalledTimes(1);
    expect(calls()).toHaveLength(1);
  });

  it('rejects partial GraphQL errors, foreign PR identity, and non-github hosts', async () => {
    const { client } = queuedClient([
      { stdout: { data: { repository: { pullRequest: makeLifecycleSnapshot() } }, errors: [{ message: 'partial' }] } },
      { stdout: { data: { repository: { pullRequest: makeLifecycleSnapshot({ url: 'https://github.com/other/repo/pull/12' }) } } } },
    ]);
    await expect(client.readLifecycle(pr, new AbortController().signal)).rejects.toMatchObject({ code: 'malformed_data' });
    await expect(client.readLifecycle(pr, new AbortController().signal)).rejects.toMatchObject({ code: 'malformed_data' });
    await expect(client.readLifecycle({ ...pr, prUrl: 'https://git.example.com/org/repo/pull/12' }, new AbortController().signal))
      .rejects.toMatchObject({ code: 'unsupported_host' });
  });

  it('supports dry-run without network requests', async () => {
    const client = new GithubCiClient({ env: { ...process.env, CEZ_DRY_RUN: '1' } });
    expect(await client.readLifecycle(pr, new AbortController().signal)).toMatchObject({
      state: 'MERGED',
      isDraft: false,
      baseRefName: 'main',
      reviewDecision: 'NONE',
    });
  });
});

describe('GithubCiClient.readFeedback (two-level GraphQL poll)', () => {
  it('runs Level 1 + Level 2 on first read, fetches only IDs/authors (never bodies), and skips Level 2 when fingerprint is unchanged', async () => {
    const { client, calls } = queuedClient([
      // Read 1 Level 1
      { stdout: { data: { repository: { pullRequest: makeLevel1Snapshot() } } } },
      // Read 1 Level 2
      {
        stdout: {
          data: {
            nodes: [
              { __typename: 'PullRequestReview', id: 'PRR_1', state: 'COMMENTED', submittedAt: '2026-11-04T06:00:00Z', author: { login: 'alice' } },
              { __typename: 'PullRequestReviewThread', id: 'PRRT_1', isResolved: false, isOutdated: false, comments: { totalCount: 1, nodes: [{ id: 'PRRC_1', author: { login: 'bob' } }] } },
              { __typename: 'IssueComment', id: 'IC_1', author: null },
            ],
          },
        },
      },
      // Read 2 Level 1 (identical fingerprint -> Level 2 must NOT run!)
      { stdout: { data: { repository: { pullRequest: makeLevel1Snapshot() } } } },
    ]);

    const first = await client.readFeedback(pr, new AbortController().signal);
    expect(first.changed).toBe(true);
    expect(first.fingerprint).toMatchObject({
      reviewDecision: 'APPROVED',
      reviewThreadsTotal: 1,
      unresolvedThreads: 1,
      outdatedThreads: 0,
      commentsTotal: 1,
      commentIds: ['IC_1'],
    });
    expect(first.delta).toEqual({
      reviews: [{ id: 'PRR_1', author: 'alice', state: 'COMMENTED', submittedAt: '2026-11-04T06:00:00Z' }],
      reviewThreads: [{ id: 'PRRT_1', isResolved: false, isOutdated: false, commentCount: 1, latestCommentId: 'PRRC_1', latestCommentAuthor: 'bob' }],
      comments: [{ id: 'IC_1', author: '?' }],
    });

    // Verify neither Level 1 nor Level 2 ever requests comment/review body fields.
    const recorded = calls();
    expect(recorded).toHaveLength(2);
    for (const argv of recorded) {
      const query = argv.find(arg => arg.startsWith('query=')) ?? '';
      expect(query).not.toMatch(/\bbody(?:Text|HTML)?\b/);
    }
    expect(recorded[1]).toEqual(expect.arrayContaining(['-f', 'ids[]=PRR_1', '-f', 'ids[]=PRRT_1', '-f', 'ids[]=IC_1']));

    // Second read with matching previous fingerprint -> skips Level 2 completely!
    const second = await client.readFeedback(pr, new AbortController().signal, { previous: first.fingerprint });
    expect(second.changed).toBe(false);
    expect(second.delta).toBeUndefined();
    expect(second.fingerprint.digest).toBe(first.fingerprint.digest);
    expect(calls()).toHaveLength(3);
  });

  it('catches delete-plus-add replacement on conversation comments and thread comments even when totalCount is unchanged', async () => {
    const initial = makeLevel1Snapshot();
    const replacedConversationComment = makeLevel1Snapshot({
      comments: { totalCount: 1, nodes: [{ id: 'IC_2' }] },
    });
    const replacedThreadComment = makeLevel1Snapshot({
      comments: { totalCount: 1, nodes: [{ id: 'IC_2' }] },
      reviewThreads: {
        totalCount: 1,
        pageInfo: { hasNextPage: false, endCursor: null },
        nodes: [
          {
            id: 'PRRT_1',
            isResolved: false,
            isOutdated: false,
            comments: { totalCount: 1, nodes: [{ id: 'PRRC_2' }] },
          },
        ],
      },
    });

    const { client, calls } = queuedClient([
      // Baseline read (Level 1 + Level 2)
      { stdout: { data: { repository: { pullRequest: initial } } } },
      { stdout: { data: { nodes: [] } } },
      // Delete IC_1 + add IC_2 (totalCount still 1) -> Level 2 requests ONLY IC_2
      { stdout: { data: { repository: { pullRequest: replacedConversationComment } } } },
      { stdout: { data: { nodes: [{ __typename: 'IssueComment', id: 'IC_2', author: { login: 'carol' } }] } } },
      // Delete PRRC_1 + add PRRC_2 in thread PRRT_1 (totalCount still 1) -> Level 2 requests ONLY PRRT_1
      { stdout: { data: { repository: { pullRequest: replacedThreadComment } } } },
      {
        stdout: {
          data: {
            nodes: [
              {
                __typename: 'PullRequestReviewThread',
                id: 'PRRT_1',
                isResolved: false,
                isOutdated: false,
                comments: { totalCount: 1, nodes: [{ id: 'PRRC_2', author: { login: '\u001b[31mdave\u001b[0m' } }] },
              },
            ],
          },
        },
      },
    ]);

    const r1 = await client.readFeedback(pr, new AbortController().signal);
    const r2 = await client.readFeedback(pr, new AbortController().signal, { previous: r1.fingerprint });
    expect(r2.changed).toBe(true);
    expect(r2.fingerprint.digest).not.toBe(r1.fingerprint.digest);
    expect(r2.delta).toEqual({
      reviews: [],
      reviewThreads: [],
      comments: [{ id: 'IC_2', author: 'carol' }],
    });

    const r3 = await client.readFeedback(pr, new AbortController().signal, { previous: r2.fingerprint });
    expect(r3.changed).toBe(true);
    expect(r3.fingerprint.digest).not.toBe(r2.fingerprint.digest);
    expect(r3.delta).toEqual({
      reviews: [],
      reviewThreads: [{ id: 'PRRT_1', isResolved: false, isOutdated: false, commentCount: 1, latestCommentId: 'PRRC_2', latestCommentAuthor: 'dave' }],
      comments: [],
    });

    const recorded = calls();
    expect(recorded[3]).toEqual(expect.arrayContaining(['-f', 'ids[]=IC_2']));
    expect(recorded[3]).not.toContain('ids[]=PRR_1');
    expect(recorded[5]).toEqual(expect.arrayContaining(['-f', 'ids[]=PRRT_1']));
    expect(recorded[5]).not.toContain('ids[]=IC_2');
  });

  it('paginates only reviewThreads when totalCount > 100 and rejects incomplete thread cursors', async () => {
    const firstPageNodes = Array.from({ length: 100 }, (_, i) => ({
      id: `PRRT_${i + 1}`,
      isResolved: i < 98,
      isOutdated: i === 99,
      comments: { totalCount: 1, nodes: [{ id: `PRRC_${i + 1}` }] },
    }));
    const secondPageNodes = [
      { id: 'PRRT_101', isResolved: false, isOutdated: true, comments: { totalCount: 2, nodes: [{ id: 'PRRC_101' }] } },
    ];

    const { client, calls } = queuedClient([
      {
        stdout: {
          data: {
            repository: {
              pullRequest: makeLevel1Snapshot({
                reviewThreads: {
                  totalCount: 101,
                  pageInfo: { hasNextPage: true, endCursor: 'cursor-1' },
                  nodes: firstPageNodes,
                },
                reviews: { nodes: [] },
                comments: { totalCount: 0, nodes: [] },
              }),
            },
          },
        },
      },
      {
        stdout: {
          data: {
            repository: {
              pullRequest: {
                reviewThreads: {
                  pageInfo: { hasNextPage: false, endCursor: null },
                  nodes: secondPageNodes,
                },
              },
            },
          },
        },
      },
      // Level 2 chunks: 101 IDs -> chunk 1 (100 IDs) + chunk 2 (1 ID)
      { stdout: { data: { nodes: [null] } } },
      {
        stdout: {
          data: {
            nodes: [
              { __typename: 'PullRequestReviewThread', id: 'PRRT_101', isResolved: false, isOutdated: true, comments: { totalCount: 2, nodes: [{ id: 'PRRC_101', author: { login: 'erin' } }] } },
            ],
          },
        },
      },
    ]);

    const result = await client.readFeedback(pr, new AbortController().signal);
    expect(result.fingerprint.reviewThreads).toHaveLength(101);
    expect(result.fingerprint.unresolvedThreads).toBe(3); // 99, 100, 101
    expect(result.fingerprint.outdatedThreads).toBe(2); // 100, 101
    expect(result.delta?.reviewThreads).toEqual([
      { id: 'PRRT_101', isResolved: false, isOutdated: true, commentCount: 2, latestCommentId: 'PRRC_101', latestCommentAuthor: 'erin' },
    ]);

    const recorded = calls();
    expect(recorded).toHaveLength(4);
    const page2Query = recorded[1]!.find(arg => arg.startsWith('query=')) ?? '';
    expect(page2Query).toContain('reviewThreads(first: 100, after: $cursor)');
    expect(page2Query).not.toContain('reviews(');
    expect(page2Query).not.toContain('comments(last: 50)');

    // Null/repeated endCursor with hasNextPage: true fails closed with malformed_data
    const bad = queuedClient([
      {
        stdout: {
          data: {
            repository: {
              pullRequest: makeLevel1Snapshot({
                reviewThreads: { totalCount: 105, pageInfo: { hasNextPage: true, endCursor: null }, nodes: firstPageNodes },
              }),
            },
          },
        },
      },
    ]);
    await expect(bad.client.readFeedback(pr, new AbortController().signal)).rejects.toMatchObject({ code: 'malformed_data' });
  });

  it('skips Level 2 when fingerprint changes only due to reviewDecision or deletions with zero new/changed items', async () => {
    const initial = makeLevel1Snapshot({ reviews: { nodes: [] }, reviewThreads: { totalCount: 0, pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] }, comments: { totalCount: 0, nodes: [] }, reviewDecision: 'REVIEW_REQUIRED' });
    const approved = makeLevel1Snapshot({ reviews: { nodes: [] }, reviewThreads: { totalCount: 0, pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] }, comments: { totalCount: 0, nodes: [] }, reviewDecision: 'APPROVED' });

    const { client, calls } = queuedClient([
      { stdout: { data: { repository: { pullRequest: initial } } } },
      { stdout: { data: { repository: { pullRequest: approved } } } },
    ]);

    const r1 = await client.readFeedback(pr, new AbortController().signal);
    const r2 = await client.readFeedback(pr, new AbortController().signal, { previous: r1.fingerprint });
    expect(r1.changed).toBe(true);
    expect(r2.changed).toBe(true);
    expect(r2.delta).toEqual({ reviews: [], reviewThreads: [], comments: [] });
    expect(calls()).toHaveLength(2);
  });

  it('supports dry-run readFeedback without network calls', async () => {
    const client = new GithubCiClient({ env: { ...process.env, CEZ_DRY_RUN: '1' } });
    const first = await client.readFeedback(pr, new AbortController().signal);
    expect(first.changed).toBe(true);
    expect(first.lifecycle.state).toBe('MERGED');
    const second = await client.readFeedback(pr, new AbortController().signal, { previous: first.fingerprint });
    expect(second.changed).toBe(false);
    expect(second.delta).toBeUndefined();
  });
});
