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
 * put its own token in place of the folder's. Any other call goes to the request log with the login
 * folder it used, and gets the reply that the test set. A file in `tokens` with the name of a token
 * answers `viewer` for that token; without one, GitHub refuses each call with a token of an App. As
 * the real `gh`, this one takes `GH_TOKEN` before the token of the folder. The test file seals the GitHub forge itself.
 */
export function githubLoginFixture(remote = 'https://github.com/acme/demo.git') {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'hsq-github-login-')));
  const repo = join(root, 'repo');
  const userHome = join(root, 'user');
  const bin = join(root, 'bin');
  const configDir = join(userHome, 'gh-bot');
  for (const dir of [repo, bin, configDir]) mkdirSync(dir, { recursive: true });
  const calls = join(root, 'calls');
  const requests = join(root, 'requests');
  const replies = join(root, 'replies');
  const offline = join(root, 'offline');
  mkdirSync(replies);
  const tokens = join(root, 'tokens');
  mkdirSync(tokens);
  let replyCount = 0;
  writeFileSync(join(bin, 'gh'), `#!/bin/sh
[ ! -f '${offline}' ] || { echo "error connecting to api.github.com" >&2; exit 1; }
case "$1 $2" in
  "auth git-credential") cat >/dev/null; [ "$3" = get ] && printf 'username=x\\npassword=%s\\n' "$(sed -n 's/.*oauth_token: //p' "$GH_CONFIG_DIR/hosts.yml")"; exit 0 ;;
esac
token=\${GH_TOKEN:-$(sed -n 's/.*oauth_token: //p' "$GH_CONFIG_DIR/hosts.yml" 2>/dev/null)}
case "$*" in
  *"viewer { login databaseId }"*) ;;
  *)
    printf '%s\t%s\n' "\${GH_CONFIG_DIR:-host}" "$(printf '%s' "$*" | tr '\n\t' '  ')" >> '${requests}'
    case "$token" in ghs_123456_*) [ -f '${tokens}'/"$token" ] || { echo "gh: Bad credentials (HTTP 401)" >&2; exit 1; } ;; esac
    for match in '${replies}'/*.match; do
      [ -f "$match" ] || continue
      reply="\${match%.match}"
      [ ! -f "$reply.folder" ] || [ "$(cat "$reply.folder")" = "$GH_CONFIG_DIR" ] || continue
      case "$*" in *"$(cat "$match")"*)
        if [ -f "$reply.error" ]; then cat "$reply.error" >&2; exit 1; fi
        cat "$reply.out"; exit 0 ;;
      esac
    done
    echo "gh: Not Found (HTTP 404)" >&2; exit 1 ;;
esac
case ",$NO_PROXY," in *,github.com,*) route=direct ;; *) route=proxied ;; esac
[ ! -f '${offline}-'"$route" ] || { echo "error connecting to api.github.com" >&2; exit 1; }
echo "$route token=[$GH_TOKEN$GITHUB_TOKEN]" >> '${calls}'
[ ! -f "$GH_CONFIG_DIR/$route.limited" ] || { echo "gh: API rate limit exceeded (HTTP 403)" >&2; exit 1; }
if [ -f "$GH_CONFIG_DIR/$route" ]; then cat "$GH_CONFIG_DIR/$route"; elif [ -n "$token" ] && [ -f '${tokens}'/"$token" ]; then cat '${tokens}'/"$token"; else echo "gh: Bad credentials (HTTP 401)" >&2; exit 1; fi
`, { mode: 0o755 });
  vi.stubEnv('HOME', userHome);
  vi.stubEnv('PATH', `${bin}${delimiter}${process.env.PATH ?? ''}`);
  vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
  for (const name of ['HSQ_DRY_RUN', 'HSQ_ENV_PASSTHROUGH', 'HSQ_AGENT_ENV_FULL', 'GIT_CONFIG_COUNT', 'GH_HOST', 'GH_CONFIG_DIR', 'GITHUB_TOKEN', 'NO_PROXY', 'no_proxy', 'XDG_CONFIG_HOME', 'GIT_CONFIG_GLOBAL',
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
  const answers = (route: 'proxied' | 'direct', account: Account | null, folder = configDir): void => {
    const file = join(folder, route);
    if (account === null) rmSync(file, { force: true });
    else writeFileSync(file, JSON.stringify({ data: { viewer: { login: account.login, databaseId: account.id } } }));
  };
  const token = (value: string, user = BOT.login, folder = configDir): void => writeFileSync(join(folder, 'hosts.yml'), `github.com:\n    user: ${user}\n    oauth_token: ${value}\n`);
  token('ghs_1_first');
  const answer = (match: string, kind: 'out' | 'error', text: string, folder?: string): void => {
    const file = join(replies, String(9999 - replyCount++));
    writeFileSync(`${file}.${kind}`, text);
    if (folder !== undefined) writeFileSync(`${file}.folder`, folder);
    writeFileSync(`${file}.match`, match);
  };
  const logins = [{ id: 'bot', kind: 'folder' as const, configDir, account: BOT }];
  const sent = join(root, 'sent');
  return {
    root, repo, home, configDir, tokens, dataDir: join(repo, '.ai', 'squawk'), git, answers, token,
    /** Set `author.*` and `committer.*`, which Git takes before `user.*`, in the config of the user or of the repository. */
    configureAuthor(scope: '--global' | '--local'): void {
      for (const section of ['author', 'committer']) {
        git(['config', scope, `${section}.name`, `Host ${section}`]);
        git(['config', scope, `${section}.email`, `${section}@example.com`]);
      }
    },
    /** Select the login for the repository's agents, or for the cockpit. */
    select(account: Account = BOT, setting: 'agents' | 'cockpit' = 'agents'): void {
      Home.seed(home, home.githubLogins, { version: 1, logins: [{ id: 'bot', kind: 'folder', configDir, account }], projects: { [repo]: { [setting]: { login: 'bot' } } } });
    },
    /** Add a second login with a folder of its own, which GitHub answers as `account`. */
    addLogin(id: string, account: Account): string {
      const folder = join(userHome, `gh-${id}`);
      mkdirSync(folder);
      token(`ghs_1_${id}`, account.login, folder);
      answers('proxied', account, folder);
      logins.push({ id, kind: 'folder', configDir: folder, account });
      return folder;
    },
    /** Set the Cockpit login of each project root, by login id. */
    cockpit(projects: Record<string, string>, at = home): void {
      Home.seed(at, at.githubLogins, { version: 1, logins, projects: Object.fromEntries(Object.entries(projects).map(([path, login]) => [path, { cockpit: { login } }])) });
    },
    /** What `gh` answers for a call whose arguments hold `match`, for every login or only for `folder`. The last one set wins. */
    reply(match: string, body: unknown, folder?: string): void { answer(match, 'out', typeof body === 'string' ? body : JSON.stringify(body), folder); },
    /** `gh` fails with `stderr` for these calls. */
    refuse(match: string, stderr: string, folder?: string): void { answer(match, 'error', stderr, folder); },
    /** GitHub does not answer from now on, or only not for the account check on one route. */
    goOffline(route?: 'proxied' | 'direct'): void { writeFileSync(route ? `${offline}-${route}` : offline, ''); },
    /** GitHub limits the account check of the login in `folder` on one route. The login keeps its pause, so it needs an id of its own. */
    limitCheck(route: 'proxied' | 'direct', folder: string): void { writeFileSync(join(folder, `${route}.limited`), ''); },
    /** The calls that are no account check: the login folder, or `host`, and the arguments. */
    requests: (): { folder: string; args: string }[] => existsSync(requests)
      ? readFileSync(requests, 'utf8').trim().split('\n').map(line => { const [folder = '', args = ''] = line.split('\t'); return { folder, args }; })
      : [],
    clearRequests: (): void => rmSync(requests, { force: true }),
    /**
     * Send a remote's traffic to a bare repository, while Git still sees the remote's GitHub address.
     * The transport asks Git for the credential as Git's own HTTPS transport does.
     */
    serve(remote = 'origin'): string {
      const bare = join(root, `${remote}.git`);
      git(['init', '-q', '--bare', bare]);
      git(['config', `remote.${remote}.vcs`, 'served']);
      writeFileSync(join(bin, 'git-remote-served'), `#!/bin/sh
while read -r command service; do
  case "$command" in
    capabilities) printf 'connect\\n\\n' ;;
    connect)
      password=$(printf 'protocol=https\\nhost=github.com\\n\\n' | GIT_TERMINAL_PROMPT=0 GIT_ASKPASS= SSH_ASKPASS= git credential fill 2>/dev/null | sed -n 's/^password=//p')
      login=host
      [ -n "$password" ] && [ "$password" = "$(sed -n 's/.*oauth_token: //p' "$GH_CONFIG_DIR/hosts.yml")" ] && login=bot
      case "$password" in ghs_123456_*) [ -f '${tokens}'/"$password" ] || login=refused ;; esac
      echo "$1 $service $login" >> '${sent}'
      [ "$login" != refused ] || { echo "remote: Invalid username or token." >&2; exit 1; }
      unset GIT_DIR GIT_WORK_TREE GIT_PREFIX
      printf '\\n'
      exec "$service" "${root}/$1.git" ;;
    *) exit 0 ;;
  esac
done
`, { mode: 0o755 });
      return bare;
    },
    /** What the served remotes got: `<remote> <git service> <the login of the credential>`, or `refused` for a token that GitHub does not accept. */
    sent: (): string[] => existsSync(sent) ? readFileSync(sent, 'utf8').trim().split('\n') : [],
    calls: (): string[] => existsSync(calls) ? readFileSync(calls, 'utf8').trim().split('\n') : [],
    /** The environment that an agent process gets for a session overlay. */
    child: (overlay: Record<string, string>): NodeJS.ProcessEnv => buildChildEnv({ backend: 'claude', extraEnv: overlay }),
    dispose(): void { vi.unstubAllEnvs(); rmSync(root, { recursive: true, force: true }); },
  };
}
