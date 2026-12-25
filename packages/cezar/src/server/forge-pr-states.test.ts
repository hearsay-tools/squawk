import { expect, it, vi } from 'vitest';
import type { ForgeProjectLogin } from '../core/forge-registry.ts';
import { cachedPullRequestStatuses, forgetPullRequestStatuses, pullRequestRefStatuses } from './forge-pr-states.ts';
import { FAKE_FORGE_REMOTE, fakeForge, openedForge } from './forge-fixture.testkit.ts';

function opened(login?: ForgeProjectLogin) {
  const forge = fakeForge({});
  forge.pulls.set(7, { number: 7, state: 'open', headSha: 'a'.repeat(40), headRef: 'cez/a', baseRef: 'main' });
  return openedForge(forge, '/repo', FAKE_FORGE_REMOTE, login);
}
const login = (key: string): ForgeProjectLogin => ({ key: () => key, environment: async () => ({ env: {}, gitConfig: [] }) });

it('holds a state for the login that read it', async () => {
  await pullRequestRefStatuses(opened(login('first:1')), [7]);
  expect(cachedPullRequestStatuses(opened(login('first:1')), [7]).prs).toEqual({ 7: 'open' });
  expect(cachedPullRequestStatuses(opened(login('second:1')), [7]).prs).toEqual({});
});

it('reads again and holds no state of the first login when the login changes during the read', async () => {
  let key = 'before:1';
  const project = opened({ key: () => key, environment: async () => ({ env: {}, gitConfig: [] }) });
  const read = vi.spyOn(project.forge, 'readPullRequest').mockImplementationOnce(async () => {
    key = 'after:1';
    return { number: 7, state: 'merged', headSha: 'a'.repeat(40), headRef: 'cez/a', baseRef: 'main' } as const;
  });
  expect(await pullRequestRefStatuses(project, [7])).toMatchObject({ prs: { 7: 'open' } });
  expect(read).toHaveBeenCalledTimes(2);
  expect(cachedPullRequestStatuses(opened(login('before:1')), [7]).prs).toEqual({});
});

it('gives no state after two reads when the login changes during each read', async () => {
  let change = 0;
  const project = opened({ key: () => `login:${change}`, environment: async () => ({ env: {}, gitConfig: [] }) });
  const read = vi.spyOn(project.forge, 'readPullRequest').mockImplementation(async () => {
    change += 1;
    return { number: 7, state: 'open', headSha: 'a'.repeat(40), headRef: 'cez/a', baseRef: 'main' } as const;
  });
  expect(await pullRequestRefStatuses(project, [7])).toMatchObject({ available: false });
  expect(read).toHaveBeenCalledTimes(2);
});

it('answers and forgets with a login that cannot be read, so finished work does not fail on it', () => {
  const unreadable = opened({ key: () => { throw new Error('no token'); }, environment: async () => undefined });
  expect(cachedPullRequestStatuses(unreadable, [7]).prs).toEqual({});
  expect(() => forgetPullRequestStatuses(unreadable, [7])).not.toThrow();
});
