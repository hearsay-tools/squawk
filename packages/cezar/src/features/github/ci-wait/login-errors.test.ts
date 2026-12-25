import { afterEach, beforeEach, expect, it } from 'vitest';
import '../built-in-forges.testkit.ts';
import { forgeForRemote } from '../../../core/forge-registry.ts';
import { BOT, githubLoginFixture, HOST_USER } from '../../../core/github-login.testkit.ts';
import { githubCockpitProjectLogin } from '../../../core/github-login-runtime.ts';
import { GithubCiClient } from './github.ts';

const PR = { prUrl: 'https://github.com/acme/demo/pull/12', repository: 'acme/demo', prNumber: 12, headSha: 'a'.repeat(40) };

let f: ReturnType<typeof githubLoginFixture>;
beforeEach(() => { f = githubLoginFixture(); f.cockpit({ [f.repo]: 'bot' }); });
afterEach(() => { f.dispose(); });

function read(): Promise<unknown> {
  const support = forgeForRemote('https://github.com/acme/demo.git')!.forge.login!;
  return new GithubCiClient({ login: githubCockpitProjectLogin(f.repo, f.home, support) }).observe(PR, new AbortController().signal);
}

it.each([
  ['GitHub does not answer', () => { f.goOffline(); }],
  ['a proxy answers as another account and GitHub does not answer without it', () => { f.answers('proxied', HOST_USER); f.goOffline('direct'); }],
])('lets a wait try again when %s', async (_name, arrange) => {
  arrange();
  await expect(read()).rejects.toMatchObject({ code: 'command_failed', transient: true, message: expect.stringContaining('error connecting to api.github.com') });
  expect(f.requests()).toEqual([]);
});

it.each(['proxied', 'direct'] as const)('lets a wait try again after the pause when GitHub limits the check on the %s route', async route => {
  const folder = f.addLogin(`limited-${route}`, { login: 'limited-user', id: 98 });
  f.cockpit({ [f.repo]: `limited-${route}` });
  f.answers('proxied', HOST_USER, folder);
  f.limitCheck(route, folder);
  const before = Date.now();
  const error: unknown = await read().catch((failure: unknown) => failure);
  expect(error).toMatchObject({ code: 'command_failed', transient: true, message: expect.stringContaining('GitHub rate limit') });
  expect((error as { retryAfterMs: number }).retryAfterMs).toBeGreaterThan(before);
  expect(f.requests()).toEqual([]);
});

it.each([
  ['refuses the token', () => { f.answers('proxied', null); }, 'HTTP 401'],
  ['refuses the token without the proxy', () => { f.answers('proxied', HOST_USER); }, 'HTTP 401'],
  ['answers as another account on both routes', () => { f.answers('proxied', HOST_USER); f.answers('direct', HOST_USER); }, `answered as ${HOST_USER.login}`],
])('ends a wait when GitHub %s', async (_name, arrange, reason) => {
  arrange();
  await expect(read()).rejects.toMatchObject({ code: 'authentication', transient: false, message: expect.stringMatching(new RegExp(`Cockpit login ${BOT.login.replace(/[[\]]/g, '\\$&')}.*${reason}`)) });
  expect(f.requests()).toEqual([]);
});
