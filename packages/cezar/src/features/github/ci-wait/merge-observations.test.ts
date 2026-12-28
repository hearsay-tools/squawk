import { beforeEach, expect, it } from 'vitest';
import type { ForgeProjectLogin } from '../../../core/forge-registry.ts';
import { GithubRequestGate } from '../../../core/github-request-gate.ts';
import { GithubCiClient } from './github.ts';
import { mergedPullRequestObservations } from '../merge-observations.ts';

const identity = { owner: 'org', repo: 'repo', number: 42 };
const pr = { prUrl: 'https://github.com/org/repo/pull/42', repository: 'org/repo', prNumber: 42, headSha: 'a'.repeat(40) };
const body = { number: 42, url: pr.prUrl, state: 'MERGED', mergedAt: '2026-01-02T00:00:00Z', headRefOid: pr.headSha };
function client(patch = {}, login?: ForgeProjectLogin, gate?: GithubRequestGate) {
  return new GithubCiClient({ login, ...(gate ? { gate } : {}), command: { file: process.execPath, args: ['-e', `process.stdout.write(${JSON.stringify(JSON.stringify({ ...body, ...patch }))})`] } });
}
beforeEach(() => mergedPullRequestObservations.clear());

it('publishes the verified merge observation while retaining fresh head metadata', async () => {
  expect(await client().mergeState(pr, new AbortController().signal)).toMatchObject({ state: 'MERGED', headSha: pr.headSha });
  expect(mergedPullRequestObservations.get(undefined, identity)).toEqual({ ...identity, mergedAt: body.mergedAt });
});

it.each([
  { url: 'https://github.com/foreign/repo/pull/42' },
  { url: 'https://github.com/org/foreign/pull/42' },
  { url: 'https://github.com/org/repo/pull/43' },
])('rejects a same-number response from a different repository: %j', async patch => {
  await expect(client(patch).mergeState(pr, new AbortController().signal)).rejects.toMatchObject({ code: 'malformed_data' });
  expect(mergedPullRequestObservations.get(undefined, identity)).toBeUndefined();
});

it.each([{ mergedAt: null }, { mergedAt: '2999-01-01T00:00:00Z' }, { state: 'CLOSED' }])('does not share incomplete or invalid archive evidence: %j', async patch => {
  await client(patch).mergeState(pr, new AbortController().signal);
  expect(mergedPullRequestObservations.get(undefined, identity)).toBeUndefined();
});

it('rejects malformed merge timestamps without publishing them', async () => {
  await expect(client({ mergedAt: 'yesterday' }).mergeState(pr, new AbortController().signal)).rejects.toMatchObject({ code: 'malformed_data' });
  expect(mergedPullRequestObservations.get(undefined, identity)).toBeUndefined();
});

it('does not publish the synthetic merge time from a dry-run client', async () => {
  const dry = new GithubCiClient({ env: { ...process.env, HSQ_DRY_RUN: '1' } });
  expect(await dry.mergeState(pr, new AbortController().signal)).toMatchObject({ state: 'MERGED' });
  expect(mergedPullRequestObservations.get(undefined, identity)).toBeUndefined();
});

/** A login that gives each key of `keys` once, then the last one. */
function changingLogin(...keys: string[]): ForgeProjectLogin {
  return { key: () => keys.length > 1 ? keys.shift() : keys[0], environment: async () => ({ env: {}, gitConfig: [] }) };
}

it('keeps the observation under the login that got the reply, when the login changes later', async () => {
  let key = 'first:1';
  const login = { key: () => key, environment: async () => ({ env: {}, gitConfig: [] }) };
  // The gate records the command reply before mergeState publishes the observation.
  class SwitchAfterReply extends GithubRequestGate {
    override record(rateLimited: boolean) {
      super.record(rateLimited);
      key = 'second:1';
    }
  }
  await client({}, login, new SwitchAfterReply()).mergeState(pr, new AbortController().signal);
  expect(login.key()).toBe('second:1');
  expect(mergedPullRequestObservations.get('first:1', identity)).toEqual({ ...identity, mergedAt: body.mergedAt });
  expect(mergedPullRequestObservations.get('second:1', identity)).toBeUndefined();
});

it.each([
  ['a merge wait', (github: GithubCiClient) => github.mergeState(pr, new AbortController().signal)],
  ['a workflow run wait', (github: GithubCiClient) => github.readActions('repos/org/repo/actions/runs/1', '.', new AbortController().signal)],
])('lets %s read again with the new login when the login changed during a request', async (_name, read) => {
  const github = client({}, changingLogin('first:1', 'first:2'));
  await expect(read(github)).rejects.toMatchObject({ transient: true });
  await expect(read(github)).resolves.toBeDefined();
});
