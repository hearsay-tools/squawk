import { describe, expect, it } from 'vitest';
import { runPullRequestSchema, type RunPullRequest } from '@open-mercato/cezar-contract/runs';
import { archivePullRequests, mergePullRequests, ownPullRequestNumbers, parsePullRequestUrl, pullRequestKey, sameRepository } from './pull-requests.ts';

const repo = 'https://github.com/o/r';
const local: RunPullRequest = { number: 812, source: 'declared' };
const created: RunPullRequest = { number: 812, source: 'created', url: `${repo}/pull/812` };

describe('complete PR collection', () => {
  it('merges replayed scoped identities without reordering', () => {
    const current = [local, { number: 813, source: 'declared' as const }];
    const incoming = [created, { ...created, url: 'http://GITHUB.COM/O/R/pull/812/?x=1#diff' }];
    expect(mergePullRequests(current, incoming, repo)).toEqual([created, current[1]]);
    expect(current).toEqual([local, { number: 813, source: 'declared' }]);
    expect(mergePullRequests([created], [local], repo)).toEqual([created]);
  });
  it('keeps foreign same-number and unknown-scope references separate', () => {
    const foreign: RunPullRequest = { number: 812, source: 'created', url: 'https://github.com/other/repo/pull/812' };
    expect(mergePullRequests([local], [foreign], repo)).toEqual([local, foreign]);
    expect(mergePullRequests([local], [created])).toEqual([local, created]);
    expect(mergePullRequests([created], [foreign], repo)).toEqual([created, foreign]);
  });
  it('retains more than eight authoritative identities', () => {
    const entries = Array.from({ length: 10 }, (_, i) => ({ number: 812 + i, source: 'declared' as const }));
    expect(mergePullRequests(entries, entries, repo)).toEqual(entries);
  });
  it.each([
    { number: 0, source: 'declared' }, { number: 10_000_000, source: 'declared' },
    { number: 1.1, source: 'declared' }, { number: 812, source: 'candidate' },
    { number: 812, source: 'created', url: 'https://github.com/o/r/pull/813' },
    { number: 812, source: 'created', url: 'https://user:password@github.com/o/r/pull/812' },
    { number: 812, source: 'created', url: 'javascript:alert(812)' },
    { number: 812, source: 'created', url: 'https://git.example.com/o/r/-/merge_requests/812' },
    { number: 812, source: 'created', url: 'https://git.example.com:443/o/r/pulls/812' },
    { number: 812, source: 'created', url: 'https://git.example.com:65536/o/r/pulls/812' },
    { number: 812, source: 'created', url: 'https://github.com:8443/o/r/pull/812' },
    { number: 812, source: 'created', url: 'http://git.example.com/o/r/pulls/812' },
    { number: 812, source: 'created', url: 'https://git.example.com/o/r/pulls/813' },
    { number: 812, source: 'created', url: 'https://github.com/o/r/issues/812' },
  ])('rejects invalid authoritative evidence %j', (entry) => {
    expect(runPullRequestSchema.safeParse(entry).success).toBe(false);
  });
});

it('invalidates every own-repo PR while excluding foreign same-number references', () => {
  expect(ownPullRequestNumbers({ pullRequests: [
    { number: 812, source: 'created', url: 'https://github.com/o/r/pull/812' },
    { number: 813, source: 'declared' },
    { number: 999, source: 'created', url: 'https://github.com/foreign/repo/pull/999' },
  ] }, repo)).toEqual([812, 813]);
  expect(ownPullRequestNumbers({ prNumber: 999, pullRequestUrl: 'https://github.com/foreign/repo/pull/999' }, repo)).toEqual([]);
});

describe('PR URLs on any host (hearsay-tools/squawk#4472)', () => {
  it.each([
    ['https://git.example.com/o/r/pulls/7', { host: 'git.example.com', owner: 'o', repo: 'r', number: 7 }],
    ['https://Git.Example.com/O/R/pull/7/?tab=files#x', { host: 'git.example.com', owner: 'o', repo: 'r', number: 7 }],
    ['https://git.example.com:3000/o/r/pulls/7', { host: 'git.example.com:3000', owner: 'o', repo: 'r', number: 7 }],
    ['https://github.com/O/R/pull/7', { owner: 'o', repo: 'r', number: 7 }],
    ['http://GITHUB.COM/o/r/pull/7', { owner: 'o', repo: 'r', number: 7 }],
    ['https://github.com/o/r/pulls/7', { owner: 'o', repo: 'r', number: 7 }],
    ['https://github.com.evil/o/r/pull/7', { host: 'github.com.evil', owner: 'o', repo: 'r', number: 7 }],
  ])('parses %s', (url, identity) => {
    expect(parsePullRequestUrl(url)).toEqual(identity);
  });
  it.each([
    'https://git.example.com/o/r/-/merge_requests/7', 'https://git.example.com:443/o/r/pulls/7',
    'https://git.example.com:0/o/r/pulls/7', 'https://git.example.com:65536/o/r/pulls/7', 'https://github.com:443/o/r/pull/7',
    'http://git.example.com/o/r/pulls/7', 'https://user@git.example.com/o/r/pulls/7', 'https://git.example.com/o/r/pulls/07',
    'https://git.example.com/../r/pulls/7', 'https://git.example.com/o/r/pulls/7/files', 'ftp://git.example.com/o/r/pulls/7',
  ])('refuses %s', (url) => {
    expect(parsePullRequestUrl(url)).toBeUndefined();
  });
  it('validates and round-trips a custom-host record', () => {
    const record = { number: 7, url: 'https://git.example.com/o/r/pulls/7', source: 'created' as const };
    const parsed = runPullRequestSchema.parse(record);
    expect(parsed).toEqual(record);
    expect(runPullRequestSchema.parse(JSON.parse(JSON.stringify(parsed)))).toEqual(record);
    expect(archivePullRequests([{ pullRequests: [parsed] }])).toEqual([{ host: 'git.example.com', owner: 'o', repo: 'r', number: 7 }]);
  });
  it('keeps github.com keys and qualifies every other host', () => {
    expect(pullRequestKey({ owner: 'O', repo: 'R', number: 7 })).toBe('o/r#7');
    expect(pullRequestKey({ host: 'GitHub.com', owner: 'o', repo: 'r', number: 7 })).toBe('o/r#7');
    expect(pullRequestKey({ host: 'git.example.com', owner: 'o', repo: 'r', number: 7 })).toBe('git.example.com/o/r#7');
    expect(pullRequestKey({ host: 'git.example.com:3000', owner: 'o', repo: 'r', number: 7 })).toBe('git.example.com:3000/o/r#7');
    expect(new Set([
      pullRequestKey(parsePullRequestUrl('https://git.example.com/o/r/pulls/7')!),
      pullRequestKey(parsePullRequestUrl('https://forge.example.org/o/r/pull/7')!),
      pullRequestKey(parsePullRequestUrl('https://github.com/o/r/pull/7')!),
    ]).size).toBe(3);
  });
  it('scopes a custom-host project by host, owner and repository', () => {
    const base = 'https://git.example.com/o/r';
    expect(archivePullRequests([{ pullRequests: [{ number: 7, source: 'declared' }] }], base))
      .toEqual([{ host: 'git.example.com', owner: 'o', repo: 'r', number: 7 }]);
    expect(archivePullRequests([{ pullRequestUrl: `${base}/pulls/7` }], base)).toEqual([{ host: 'git.example.com', owner: 'o', repo: 'r', number: 7 }]);
    expect(archivePullRequests([{ pullRequestUrl: 'https://github.com/o/r/pull/7' }], base)).toBeUndefined();
    expect(archivePullRequests([{ pullRequestUrl: `${base}/pulls/7` }], 'https://github.com/o/r')).toBeUndefined();
    expect(ownPullRequestNumbers({ pullRequestUrl: `${base}/pulls/7`, prNumber: 7, pullRequests: [
      { number: 8, source: 'created', url: 'https://github.com/o/r/pull/8' },
    ] }, base)).toEqual([7]);
    expect(sameRepository({ owner: 'o', repo: 'r', number: 1 }, { host: 'github.com', owner: 'o', repo: 'r', number: 2 })).toBe(true);
    expect(sameRepository({ owner: 'o', repo: 'r', number: 1 }, { host: 'git.example.com', owner: 'o', repo: 'r', number: 1 })).toBe(false);
  });
});
