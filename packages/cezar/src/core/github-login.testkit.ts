import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { vi } from 'vitest';
import { Home } from '../home/home.ts';
import { buildChildEnv } from './agent-env.ts';
import { clearGithubLoginVerificationCache } from './github-login-runtime.ts';
import './register-all-runners.testkit.ts';

export interface Account { login: string; id: number }
export const BOT: Account = { login: 'acme-bot[bot]', id: 1234 };
export const HOST_USER: Account = { login: 'host-user', id: 7 };

/**
 * A repository, a home and a `gh` first on PATH. That `gh` answers `viewer` from two files of the
 * login folder: `direct` when GitHub is in NO_PROXY, `proxied` otherwise. It is a proxy that can
 * put its own token in place of the folder's. The test file seals the GitHub forge itself.
 */
export function githubLoginFixture(remote = 'https://github.com/acme/demo.git') {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'hsq-github-login-')));
  const repo = join(root, 'repo');
  const userHome = join(root, 'user');
  const bin = join(root, 'bin');
  const configDir = join(userHome, 'gh-bot');
  for (const dir of [repo, bin, configDir]) mkdirSync(dir, { recursive: true });
  const calls = join(root, 'calls');
  writeFileSync(join(bin, 'gh'), `#!/bin/sh
case "$1 $2" in
  "auth git-credential") cat >/dev/null; [ "$3" = get ] && printf 'username=x\\npassword=%s\\n' "$(sed -n 's/.*oauth_token: //p' "$GH_CONFIG_DIR/hosts.yml")"; exit 0 ;;
esac
case ",$NO_PROXY," in *,github.com,*) route=direct ;; *) route=proxied ;; esac
echo "$route token=[$GH_TOKEN$GITHUB_TOKEN]" >> '${calls}'
if [ -f "$GH_CONFIG_DIR/$route" ]; then cat "$GH_CONFIG_DIR/$route"; else echo "gh: Bad credentials (HTTP 401)" >&2; exit 1; fi
`, { mode: 0o755 });
  vi.stubEnv('HOME', userHome);
  vi.stubEnv('PATH', `${bin}${delimiter}${process.env.PATH ?? ''}`);
  vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
  for (const name of ['HSQ_DRY_RUN', 'HSQ_ENV_PASSTHROUGH', 'HSQ_AGENT_ENV_FULL', 'GIT_CONFIG_COUNT', 'GH_HOST', 'NO_PROXY', 'no_proxy', 'XDG_CONFIG_HOME', 'GIT_CONFIG_GLOBAL',
    'GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'GIT_COMMITTER_NAME', 'GIT_COMMITTER_EMAIL']) vi.stubEnv(name, undefined);
  vi.stubEnv('GH_TOKEN', 'host-token');
  clearGithubLoginVerificationCache();
  const git = (args: string[], cwd = repo, env: NodeJS.ProcessEnv = process.env): string =>
    execFileSync('git', args, { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git(['init', '-q']);
  git(['config', 'user.name', 'Host User']);
  git(['config', 'user.email', 'host@example.com']);
  git(['commit', '-q', '--allow-empty', '-m', 'first']);
  git(['remote', 'add', 'origin', remote]);
  const home = Home.sandbox(join(root, 'home'));
  const answers = (route: 'proxied' | 'direct', account: Account | null): void => {
    const file = join(configDir, route);
    if (account === null) rmSync(file, { force: true });
    else writeFileSync(file, JSON.stringify({ data: { viewer: { login: account.login, databaseId: account.id } } }));
  };
  const token = (value: string, user = BOT.login): void => writeFileSync(join(configDir, 'hosts.yml'), `github.com:\n    user: ${user}\n    oauth_token: ${value}\n`);
  token('ghs_1_first');
  return {
    root, repo, home, configDir, dataDir: join(repo, '.ai', 'squawk'), git, answers, token,
    /** Select the login for the repository's agents, or for the cockpit. */
    select(account: Account = BOT, setting: 'agents' | 'cockpit' = 'agents'): void {
      Home.seed(home, home.githubLogins, { version: 1, logins: [{ id: 'bot', kind: 'folder', configDir, account }], projects: { [repo]: { [setting]: { login: 'bot' } } } });
    },
    calls: (): string[] => existsSync(calls) ? readFileSync(calls, 'utf8').trim().split('\n') : [],
    /** The environment that an agent process gets for a session overlay. */
    child: (overlay: Record<string, string>): NodeJS.ProcessEnv => buildChildEnv({ backend: 'claude', extraEnv: overlay }),
    dispose(): void { vi.unstubAllEnvs(); rmSync(root, { recursive: true, force: true }); },
  };
}
