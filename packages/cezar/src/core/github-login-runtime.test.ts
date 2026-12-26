import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import '../features/github/built-in-forges.testkit.ts';
import { BOT, githubLoginFixture, HOST_USER } from './github-login.testkit.ts';
import { forgeForRemote } from './forge-registry.ts';
import { isAgentsLoginRefusal } from './launch-refusal.ts';
import { githubCockpitProjectLogin, resolveGithubAgentsLogin, resolveGithubCockpitGitEnv } from './github-login-runtime.ts';

let f: ReturnType<typeof githubLoginFixture>;
beforeEach(() => { f = githubLoginFixture(); f.answers('proxied', BOT); });
afterEach(() => { vi.useRealTimers(); f.dispose(); });

const resolve = () => resolveGithubAgentsLogin(f.repo, f.dataDir, f.home);
async function session(base: Record<string, string> = {}): Promise<NodeJS.ProcessEnv> {
  const login = await resolve();
  return f.child({ ...base, ...login!.overlay(base, 'claude') });
}
const AUTHOR = `${BOT.login} <${BOT.id}+${BOT.login}@users.noreply.github.com>`;
const commit = (cwd: string, env: NodeJS.ProcessEnv): string => {
  f.git(['commit', '-q', '--allow-empty', '-m', 'work'], cwd, env);
  return f.git(['log', '-1', '--format=%an <%ae>|%cn <%ce>'], cwd);
};

describe('the check of an Agents login', () => {
  it('asks nothing when the project has no login, and in a dry run', async () => {
    await expect(resolve()).resolves.toBeUndefined();
    f.select();
    vi.stubEnv('HSQ_DRY_RUN', '1');
    await expect(resolve()).resolves.toBeUndefined();
    expect(f.calls()).toEqual([]);
  });

  it('asks GitHub once per token and hour, never with the host token', async () => {
    vi.useFakeTimers({ now: Date.parse('2026-12-25T10:00:00Z'), toFake: ['Date'] });
    f.select();
    await resolve();
    await expect(resolve()).resolves.toMatchObject({ identity: BOT });
    expect(f.calls()).toEqual(['proxied token=[]']);
    f.token('ghs_1_second');
    await resolve();
    expect(f.calls()).toHaveLength(2);
    vi.setSystemTime(Date.parse('2026-12-25T11:00:01Z'));
    await resolve();
    expect(f.calls()).toHaveLength(3);
  });

  it('starts from the check of the last hour when GitHub does not answer, and not without one', async () => {
    f.select();
    await resolve();
    f.answers('proxied', null);
    await expect(resolve()).resolves.toMatchObject({ identity: BOT });
    f.token('ghs_1_second');
    await expect(resolve()).rejects.toThrow(/did not start.*acme-bot\[bot\].*HTTP 401/);
  });

  it('uses the direct route when a proxy replaces the token', async () => {
    f.select();
    f.answers('proxied', HOST_USER);
    f.answers('direct', BOT);
    vi.stubEnv('NO_PROXY', 'localhost');
    const env = await session();
    expect(env.NO_PROXY).toBe('localhost,github.com,.github.com');
    expect(env.no_proxy).toBe(env.NO_PROXY);
  });

  it('names both accounts when GitHub answers with another one', async () => {
    f.select();
    f.answers('proxied', HOST_USER);
    f.answers('direct', HOST_USER);
    await expect(resolve()).rejects.toThrow(/acme-bot\[bot\].*answered as host-user/);
    f.answers('direct', null);
    await expect(resolve()).rejects.toThrow(/answered as host-user.*HTTP 401/);
  });

  it('fails on a missing folder and on a corrupt store', async () => {
    f.select();
    writeFileSync(join(f.configDir, 'hosts.yml'), 'github.com:\n    user: acme-bot\n');
    await expect(resolve()).rejects.toThrow(/acme-bot\[bot\].*no token/);
  });

  it('says that the setting cannot be read when the store is corrupt, also for a project without one', async () => {
    writeFileSync(f.home.githubLogins, '{');
    const reason = `setting cannot be read: GitHub login store is corrupt: ${f.home.githubLogins}`;
    const agents = await resolve().catch((error: Error) => error.message);
    expect(agents).toBe(`The session did not start. The Agents login ${reason}`);
    expect(isAgentsLoginRefusal(String(agents))).toBe(true);
    await expect(resolveGithubCockpitGitEnv(f.repo, f.dataDir, f.home)).rejects.toThrow(`The Cockpit login ${reason}`);
  });

  it.each(['agents', 'cockpit'] as const)('stops on a missing %s login with the way to repair it, and the other setting still works', async setting => {
    f.select(BOT, setting);
    writeFileSync(f.home.githubLogins, readFileSync(f.home.githubLogins, 'utf8').replaceAll('"login":"bot"', '"login":"gone"').replaceAll('"login": "bot"', '"login": "gone"'));
    const run = { agents: resolve, cockpit: () => resolveGithubCockpitGitEnv(f.repo, f.dataDir, f.home) };
    const { [setting]: bad, [setting === 'agents' ? 'cockpit' : 'agents']: good } = run;
    const message = await bad!().then(() => '', (error: Error) => error.message);
    expect(message).toContain(`${setting === 'agents' ? 'The session did not start. The Agents' : 'The Cockpit'} login of this project cannot be used: 'gone' is missing from the saved logins. Choose a login in Settings → GitHub login`);
    expect(isAgentsLoginRefusal(message)).toBe(setting === 'agents');
    await expect(good!()).resolves.toBeUndefined();
    expect(f.calls()).toEqual([]);
  });
});

describe('the environment of a session with an Agents login', () => {
  beforeEach(() => f.select());

  it('makes git and gh use the token of the folder', async () => {
    f.git(['config', '--global', 'credential.https://github.com.username', 'host-user']);
    f.git(['config', '--global', 'credential.helper', '!printf "username=host-user\\npassword=host\\n"; true']);
    vi.stubEnv('GH_HOST', 'git.example.com');
    const env = await session();
    expect(env).toMatchObject({ GH_CONFIG_DIR: f.configDir, GH_TOKEN: '', GITHUB_TOKEN: '', GH_HOST: '' });
    expect(f.git(['-c', 'core.askPass=true', 'ls-remote', '--get-url', 'origin'], f.repo, env)).toBe('https://github.com/acme/demo.git');
    expect(f.git(['config', '--get-all', 'credential.helper'], f.repo, env).split('\n').slice(-2)).toEqual(['', '!gh auth git-credential']);
  });

  it('is the author in the main checkout and in a worktree, and not in a repository that a test makes', async () => {
    const worktree = join(f.root, 'wt');
    f.git(['worktree', 'add', '-q', worktree]);
    const other = join(f.repo, 'tmp-test-repo');
    mkdirSync(other);
    f.git(['init', '-q'], other);
    f.git(['config', 'user.name', 'Test'], other);
    f.git(['config', 'user.email', 'test@example.com'], other);
    f.git(['config', 'commit.gpgsign', 'true']);
    const env = await session();
    expect(commit(f.repo, env)).toBe(`${AUTHOR}|${AUTHOR}`);
    expect(commit(worktree, env)).toBe(`${AUTHOR}|${AUTHOR}`);
    expect(commit(other, env)).toBe('Test <test@example.com>|Test <test@example.com>');
  });

  it.each(['--global', '--local'] as const)('is the author over author.* and committer.* in the %s Git config, and only in the project', async scope => {
    const worktree = join(f.root, 'wt');
    f.git(['worktree', 'add', '-q', worktree]);
    const other = join(f.root, 'other');
    f.git(['clone', '-q', f.repo, other]);
    f.git(['config', 'user.name', 'Test'], other);
    f.git(['config', 'user.email', 'test@example.com'], other);
    f.configureAuthor(scope);
    const env = await session();
    expect(commit(f.repo, env)).toBe(`${AUTHOR}|${AUTHOR}`);
    expect(commit(worktree, env)).toBe(`${AUTHOR}|${AUTHOR}`);
    expect(commit(other, env)).toBe(scope === '--global'
      ? 'Host author <author@example.com>|Host committer <committer@example.com>'
      : 'Test <test@example.com>|Test <test@example.com>');
  });

  it('leaves the author to a command that names one', async () => {
    const env = await session();
    f.git(['-c', 'author.name=Someone', 'commit', '-q', '--allow-empty', '-m', 'work'], f.repo, env);
    expect(f.git(['log', '-1', '--format=%an|%cn'])).toBe(`Someone|${BOT.login}`);
    f.git(['commit', '-q', '--allow-empty', '-m', 'work', '--author', 'Someone <someone@example.com>'], f.repo, env);
    expect(f.git(['log', '-1', '--format=%an|%cn'])).toBe(`Someone|${BOT.login}`);
    expect(commit(f.repo, { ...env, GIT_AUTHOR_NAME: 'Someone' })).toMatch(/^Someone </);
  });

  it('removes a host author that the session would inherit', async () => {
    vi.stubEnv('GIT_AUTHOR_NAME', 'Host User');
    vi.stubEnv('HSQ_ENV_PASSTHROUGH', 'GIT_AUTHOR_NAME');
    const env = await session({ GIT_COMMITTER_NAME: 'Project' });
    expect(env).not.toHaveProperty('GIT_AUTHOR_NAME');
    expect(env).not.toHaveProperty('GIT_COMMITTER_NAME');
    expect(Object.keys(env).filter(name => name.startsWith('-'))).toEqual([]);
    expect(commit(f.repo, env)).toBe(`${AUTHOR}|${AUTHOR}`);
  });

  it('adds its Git config after the entries that the session has, and copies none from the host', async () => {
    vi.stubEnv('GIT_CONFIG_COUNT', '1');
    vi.stubEnv('GIT_CONFIG_KEY_0', 'http.https://example.com/.extraheader');
    vi.stubEnv('GIT_CONFIG_VALUE_0', 'Authorization: host-secret');
    expect(Object.values(await session())).not.toContain('Authorization: host-secret');
    const env = await session({ GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.pager', GIT_CONFIG_VALUE_0: 'less' });
    expect(env).toMatchObject({ GIT_CONFIG_KEY_0: 'core.pager', GIT_CONFIG_KEY_1: 'credential.helper' });
    expect(f.git(['config', 'core.pager'], f.repo, env)).toBe('less');
  });
});

describe('a remote that chooses its own login', () => {
  beforeEach(() => f.select());

  it.each(['git@github.com:acme/demo.git', 'ssh://git@github.com/acme/demo.git', 'ssh://git@github.com:22/acme/demo.git'])('sends %s over HTTPS with the login', async remote => {
    f.git(['remote', 'set-url', 'origin', remote]);
    const env = await session();
    expect(f.git(['remote', 'get-url', '--push', 'origin'], f.repo, env)).toBe('https://github.com/acme/demo.git');
  });

  it.each([
    'git@github-work:acme/demo.git', 'git@GitHub.com:acme/demo.git', 'ssh://deploy@github.com/acme/demo.git',
    'https://user:secret@github.com/acme/demo.git', 'https://user@github.com/acme/demo.git', 'https://git.example.com/acme/demo.git', '/srv/demo.git',
  ])('refuses %s and does not show a password', async remote => {
    f.git(['remote', 'set-url', 'origin', remote]);
    const refusal = await resolve().then(() => '', (error: Error) => error.message);
    expect(refusal).toContain('acme/demo.git'.slice(remote.startsWith('/srv') ? 5 : 0));
    expect(refusal).toMatch(/chooses its own login/);
    expect(refusal).not.toContain('secret');
    expect(f.calls()).toEqual([]);
  });

  it('refuses a push address with a password', async () => {
    f.git(['remote', 'set-url', '--push', 'origin', 'https://user:secret@github.com/acme/demo.git']);
    await expect(resolve()).rejects.toThrow(/https:\/\/\*\*\*@github\.com\/acme\/demo\.git/);
  });

  it.each(['insteadOf', 'pushInsteadOf'])('refuses a host %s rule that sends HTTPS to the SSH key of the host', async rule => {
    f.git(['config', '--global', `url.git@github.com:.${rule}`, 'https://github.com/']);
    await expect(resolve()).rejects.toThrow(/git uses git@github\.com:acme\/demo\.git/);
  });

  it.each([
    ['another host', 'machine example.com login a password b\n'],
    ['a password with the word default', 'machine example.com login a password default\n'],
    ['a comment', '# default login a password b\nmachine example.com login a password b\n'],
  ])('accepts a ~/.netrc with %s', async (_label, netrc) => {
    writeFileSync(join(f.root, 'user', '.netrc'), netrc);
    await expect(resolve()).resolves.toBeDefined();
  });

  it.each([
    ['a GitHub entry', 'machine github.com\n  login a\n  password b\n'],
    ['a quoted GitHub entry', 'machine "GitHub.com" login a password b\n'],
    ['a default entry', 'machine example.com login a password b\ndefault login a password b\n'],
  ])('refuses a ~/.netrc with %s', async (_label, netrc) => {
    writeFileSync(join(f.root, 'user', '.netrc'), netrc);
    await expect(resolve()).rejects.toThrow(/\.netrc has a login for github\.com/);
  });

  it.each([
    ['the repository', 'https://github.com/acme/demo.git'],
    ['the owner', 'https://github.com/acme/'],
  ])('refuses an authorization header that is saved for %s', async (_label, url) => {
    f.git(['config', `http.${url}.extraheader`, 'Authorization: basic SECRET']);
    const refused = await resolve().catch((error: unknown) => String(error));
    expect(refused).toMatch(/http\.extraheader for the address of the remote origin/);
    expect(refused).not.toContain('SECRET');
  });

  it.each([
    ['the host, which the login resets', 'https://github.com/'],
    ['another repository', 'https://github.com/acme/other.git'],
  ])('accepts an authorization header that is saved for %s', async (_label, url) => {
    f.git(['config', `http.${url}.extraheader`, 'Authorization: basic SECRET']);
    await expect(resolve()).resolves.toBeDefined();
  });

  it('refuses a project without origin', async () => {
    f.git(['remote', 'remove', 'origin']);
    await expect(resolve()).rejects.toThrow(/remote named origin/);
  });
});

describe('the Cockpit login', () => {
  const login = () => githubCockpitProjectLogin(f.repo, f.home, forgeForRemote('https://github.com/acme/demo.git')!.forge.login!);
  const gitEnv = (remote?: () => Promise<string>) => resolveGithubCockpitGitEnv(f.repo, f.dataDir, f.home, f.repo, remote).then(login => login?.env);

  it('is the host login, with no request, when only the Agents login is set and in a dry run', async () => {
    f.select();
    expect(login().key()).toBeUndefined();
    await expect(login().environment()).resolves.toBeUndefined();
    await expect(gitEnv()).resolves.toBeUndefined();
    f.select(BOT, 'cockpit');
    vi.stubEnv('HSQ_DRY_RUN', '1');
    expect(login().key()).toBeUndefined();
    await expect(login().environment()).resolves.toBeUndefined();
    await expect(gitEnv()).resolves.toBeUndefined();
    expect(f.calls()).toEqual([]);
  });

  it('applies a change of the setting and of the token at the next call', async () => {
    const current = login();
    expect(current.key()).toBeUndefined();
    f.select(BOT, 'cockpit');
    const first = current.key();
    expect(first).toMatch(/^bot:[0-9a-f]{16}$/);
    await expect(current.environment()).resolves.toMatchObject({ env: { GH_CONFIG_DIR: f.configDir, GH_TOKEN: '' } });
    f.token('ghs_1_second');
    expect(current.key()).not.toBe(first);
  });

  it('is the author and the credential of a git action', async () => {
    f.select(BOT, 'cockpit');
    vi.stubEnv('GIT_AUTHOR_NAME', 'Someone');
    vi.stubEnv('GIT_AUTHOR_EMAIL', 'someone@example.com');
    const env = { ...process.env, ...await gitEnv() };
    expect(commit(f.repo, env)).toBe(`${AUTHOR}|${AUTHOR}`);
    expect(env).toMatchObject({ GH_CONFIG_DIR: f.configDir, GH_TOKEN: '' });
  });

  it('refuses a git action on a remote with its own login, and names a login that GitHub refuses', async () => {
    f.select(BOT, 'cockpit');
    f.git(['remote', 'set-url', 'origin', 'https://someone:secret@github.com/acme/demo.git']);
    await expect(gitEnv()).rejects.toThrow(/^The Cockpit login acme-bot\[bot\] \('bot'\) cannot be used: (?!.*secret).*chooses its own login/);
    await expect(gitEnv(async () => 'https://someone:secret@github.com/acme/demo.git')).rejects.toThrow(/cannot be used: (?!.*secret).*needs a remote named https:\/\/\*\*\*@github\.com/);
    f.answers('proxied', HOST_USER);
    f.answers('direct', HOST_USER);
    f.token('ghs_1_second');
    await expect(login().environment()).rejects.toThrow(/^The Cockpit login acme-bot\[bot\].*answered as host-user/);
  });

  it('refuses a git action when git fails, and does not say that the project has no origin', async () => {
    f.select(BOT, 'cockpit');
    vi.stubEnv('PATH', '');
    await expect(gitEnv()).rejects.toThrow(/cannot be used: git failed to read the remote origin of this project\. Try again/);
  });

  it('shares one check between parallel calls, and asks about a refused login once a minute', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    f.select(BOT, 'cockpit');
    await Promise.all([login().environment(), login().environment(), login().environment()]);
    expect(f.calls()).toHaveLength(1);
    f.token('ghs_1_second');
    f.answers('proxied', null);
    for (let poll = 0; poll < 3; poll += 1) await expect(login().environment()).rejects.toThrow('HTTP 401');
    expect(f.calls()).toHaveLength(2);
    vi.setSystemTime(Date.now() + 60_000);
    await expect(login().environment()).rejects.toThrow('HTTP 401');
    expect(f.calls()).toHaveLength(3);
    // A new token is another login: it does not wait for the minute.
    f.token('ghs_1_third');
    f.answers('proxied', BOT);
    await expect(login().environment()).resolves.toBeDefined();
  });
});
