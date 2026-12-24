import { rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Home } from '../home/home.ts';
import { defaultGithubLoginStore, githubAgentsLogin, loadGithubLogins, mergeWriteGithubLogins } from './github-logins.ts';

const homes: string[] = [];
function home() { const root = `/tmp/cez-gh-login-${Math.random().toString(16).slice(2)}`; homes.push(root); return Home.sandbox(root); }
afterEach(() => { for (const root of homes.splice(0)) rmSync(root, { recursive: true, force: true }); });

describe('GitHub Agents login store', () => {
  it('uses an empty store when no file exists and writes mode 0600', async () => {
    const h = home();
    expect(loadGithubLogins(h)).toEqual(defaultGithubLoginStore());
    await mergeWriteGithubLogins(h, store => { store.logins.push({ id: 'agent', kind: 'folder', configDir: '~/.config/gh-agent', account: { login: 'bot', id: 123 } }); });
    expect(statSync(h.githubLogins).mode & 0o777).toBe(0o600);
    expect(loadGithubLogins(h).logins[0]?.account.login).toBe('bot');
  });

  it('refuses corrupt stores and dangling project selections', async () => {
    const h = home();
    Home.seedBytes(h, h.githubLogins, Buffer.from('{bad'));
    expect(() => loadGithubLogins(h)).toThrow(/corrupt/);
    Home.seed(h, h.githubLogins, { version: 1, logins: [], projects: { [join('/repos', 'acme')]: { agents: { login: 'gone' } } } });
    expect(() => githubAgentsLogin(h, '/repos/acme')).toThrow(/missing/);
  });
});
