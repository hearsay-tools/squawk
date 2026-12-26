import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import '../../core/created-runners.testkit.ts';
import { isAgentsLoginRefusal } from '../../core/launch-refusal.ts';
import { codexLoginConfig } from './codex-login-policy.ts';
import { checkCodexLoginShell, type LoginShellCheck } from './codex-login-shell.ts';

const LOGIN_ENV: Record<string, string> = {
  HSQ_AGENTS_LOGIN: '1', GH_CONFIG_DIR: '/logins/bot', GH_TOKEN: '', GITHUB_TOKEN: '', GH_HOST: '',
  GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'credential.helper', GIT_CONFIG_VALUE_0: '',
};
const login = { login: 'acme-bot[bot]', variables: Object.keys(LOGIN_ENV), author: { name: 'acme-bot[bot]', email: '1234+acme-bot[bot]@users.noreply.github.com' } };
const GUARD = '[ -n "${HSQ_AGENTS_LOGIN-}" ] ||';
const REFUSED = 'The session did not start. The Agents login acme-bot[bot] cannot be used: ';
const ADVICE = `Start the task again after you put this in front of each line that sets such a variable: ${GUARD}`;

let home: string;
beforeEach(() => { home = mkdtempSync(join(tmpdir(), 'hsq-login-shell-')); });
afterEach(() => rmSync(home, { recursive: true, force: true }));

/** What a case changes: `set` of the user, `removed` by the policy, or the options of the check. */
type Case = Partial<LoginShellCheck> & { env?: Record<string, string>; user?: Record<string, string>; removed?: string };
/** The message of the refusal, or undefined when the session can start. */
async function check(files: Record<string, string>, { env = {}, user = {}, removed = '', ...options }: Case = {}): Promise<string | undefined> {
  for (const [name, text] of Object.entries(files)) writeFileSync(join(home, name), `${text}\n`);
  const session = { PATH: process.env.PATH, HOME: home, ...LOGIN_ENV, ...env };
  const command: Record<string, string | undefined> = { ...session, ...user, [removed]: undefined };
  const set = new Set([...Object.keys(LOGIN_ENV), ...Object.keys(user)]);
  // bound: a busy computer can need more than the 10 s of the snapshot.
  try { await checkCodexLoginShell({ spec: { cwd: home }, login, session, command, set, removes: name => name === removed, shell: '/bin/bash', snapshotMs: 25_000, ...options }); } catch (error) {
    const { message } = error as Error;
    expect(isAgentsLoginRefusal(message)).toBe(true);
    expect(message).not.toContain('private');
    return message.replace(REFUSED, '');
  }
  return undefined;
}
const changed = (names: string, shell = '/bin/bash', example = '~/.profile') => `a start file of your shell ${shell}, such as ${example}, changes ${names}. ${ADVICE}`;

describe('a start file that changes the login', () => {
  it.each([
    ['GH_TOKEN', 'export GH_TOKEN=private'],
    ['GH_CONFIG_DIR', 'unset GH_CONFIG_DIR'],
    ['GIT_CONFIG_COUNT', 'export GIT_CONFIG_COUNT=0'],
    ['GIT_CONFIG_VALUE_0', 'unset GIT_CONFIG_VALUE_0'],
    ['GIT_CONFIG_PARAMETERS', `export GIT_CONFIG_PARAMETERS="'user.name=private'"`],
    ['GIT_AUTHOR_NAME', 'export GIT_AUTHOR_NAME=private'],
    ['HTTPS_PROXY', 'export HTTPS_PROXY=http://private'],
    ['all_proxy', 'export all_proxy=http://private'],
    ['NO_PROXY', 'export NO_PROXY=private'],
  ])('stops the session and names %s', async (name, line) => {
    expect(await check({ '.profile': line })).toBe(changed(name));
  });

  it('names three variables and counts the others', async () => {
    expect(await check({ '.profile': 'export GH_CONFIG_DIR=private GH_TOKEN=private GITHUB_TOKEN=private GH_HOST=private' })).toBe(changed('GH_CONFIG_DIR, GH_TOKEN, GITHUB_TOKEN and 1 more'));
  });

  it('finds a file that the profile reads, and a file that asks for the folder of the session', async () => {
    expect(await check({ '.profile': '. ~/.tokens', '.tokens': 'export GH_TOKEN=private' })).toBe(changed('GH_TOKEN'));
    mkdirSync(join(home, 'project'));
    const files = { '.profile': '[ "${PWD##*/}" = project ] && export GH_TOKEN=private' };
    expect(await check(files)).toBeUndefined();
    expect(await check(files, { spec: { cwd: join(home, 'project') } })).toBe(changed('GH_TOKEN'));
  });

  it.each([['the login', 'GH_TOKEN=private'], ['the route', 'HTTPS_PROXY=http://private'], ['both', 'GH_TOKEN=private HTTPS_PROXY=http://private']])('lets the session start after the correction of a line that changes %s', async (_name, assignment) => {
    const line = `export ${assignment}`;
    expect(await check({ '.profile': line })).toBeDefined();
    expect(await check({ '.profile': `set -eu\n${GUARD} ${line}`, '.bashrc': `${GUARD} ${line}` })).toBeUndefined();
    // The shells of the user keep the value.
    const own = execFileSync('/bin/bash', ['-lc', 'echo "$GH_TOKEN$HTTPS_PROXY"'], { env: { PATH: process.env.PATH, HOME: home, GH_TOKEN: '', HTTPS_PROXY: '' }, encoding: 'utf8' });
    expect(own).toContain('private');
  });
});

describe('the file that only the snapshot of Codex reads', () => {
  it('stops the session when it changes a variable that Codex does not set again', async () => {
    // The names have the order of the environment of the shell.
    expect(['GIT_AUTHOR_NAME, HTTPS_PROXY', 'HTTPS_PROXY, GIT_AUTHOR_NAME'].map(names => changed(names, '/bin/bash', '~/.bashrc')))
      .toContain(await check({ '.bashrc': 'export GIT_AUTHOR_NAME=private HTTPS_PROXY=http://private GH_TOKEN=private' }));
  });
  it('allows a change of the login there, because Codex sets it again', async () => {
    expect(await check({ '.bashrc': 'export GH_TOKEN=private' })).toBeUndefined();
  });
  it('uses the login files alone when it ends the shell, as Codex does', async () => {
    const line = 'export HTTPS_PROXY=http://private; exec true';
    expect(await check({ '.bashrc': line })).toBeUndefined();
    expect(await check({ '.profile': 'export GH_TOKEN=private', '.bashrc': line })).toBe(changed('GH_TOKEN'));
  });
  it('uses the login files alone when it needs more time than Codex gives its snapshot', async () => {
    expect(await check({ '.bashrc': 'sleep 3; export HTTPS_PROXY=http://private' }, { snapshotMs: 1_000 })).toBeUndefined();
    expect(await check({ '.profile': 'sleep 1; export GH_TOKEN=private', '.bashrc': 'export HTTPS_PROXY=http://private' }, { snapshotMs: 1 })).toBe(changed('GH_TOKEN'));
  });
  it('allows a file that returns at once in a shell for commands', async () => {
    expect(await check({ '.bashrc': 'case $- in *i*) ;; *) return ;; esac\nexport HTTPS_PROXY=http://private' })).toBeUndefined();
  });
});

describe('the policy of Codex', () => {
  it('finds a file that only a command reads, because the user sets BASH_ENV', async () => {
    const files = { tokens: 'export GH_TOKEN=private' };
    expect(await check(files, { user: { BASH_ENV: join(home, 'tokens') } })).toBe(changed('GH_TOKEN'));
    expect(await check({ tokens: `${GUARD} export GH_TOKEN=private` }, { user: { BASH_ENV: join(home, 'tokens') } })).toBeUndefined();
  });
  it('reads ~/.bashrc also then, because the snapshot starts without the policy', async () => {
    expect(await check({ tokens: '', '.bashrc': 'export HTTPS_PROXY=http://private' }, { user: { BASH_ENV: join(home, 'tokens') } })).toBe(changed('HTTPS_PROXY', '/bin/bash', '~/.bashrc'));
  });
  it('uses a guard of the user only when a command has its variable', async () => {
    const files = { '.profile': '[ -n "${MINE-}" ] || export GH_TOKEN=private' };
    expect(await check(files, { env: { MINE: '1' } })).toBeUndefined();
    expect(await check(files, { env: { MINE: '1' }, removed: 'MINE' })).toBe(changed('GH_TOKEN'));
    expect(await check(files, { user: { MINE: '1' } })).toBeUndefined();
  });
  it('allows a change in ~/.bashrc of a variable that the policy removes, because Codex drops it from the snapshot', async () => {
    expect(await check({ '.bashrc': 'export HTTPS_PROXY=http://private' }, { removed: 'HTTPS_PROXY' })).toBeUndefined();
    expect(await check({ '.bashrc': 'export HTTPS_PROXY=http://private ALL_PROXY=http://private' }, { removed: 'HTTPS_PROXY' })).toBe(changed('ALL_PROXY', '/bin/bash', '~/.bashrc'));
    // In a command the policy comes before the start files.
    expect(await check({ '.profile': 'export HTTPS_PROXY=http://private' }, { removed: 'HTTPS_PROXY' })).toBe(changed('HTTPS_PROXY'));
  });
  it.each(['unset HTTPS_PROXY', 'export -n HTTPS_PROXY'])('allows "%s" only in ~/.bashrc, because the snapshot stores no removed name', async line => {
    const env = { HTTPS_PROXY: 'http://approved' };
    expect(await check({ '.bashrc': line }, { env })).toBeUndefined();
    expect(await check({ '.profile': line, '.bashrc': '' }, { env })).toBe(changed('HTTPS_PROXY'));
  });
  it('stops when the program that reads the variables fails, but not when the snapshot file ends the shell', async () => {
    const unread = 'Squawk could not read the variables of your shell /bin/bash after its start files, so it cannot check if they change the login. Correct a setting there that stops Node.js, then start the task again';
    const line = 'export HTTPS_PROXY=http://private OPENSSL_CONF=/dev/null/none';
    expect(await check({ '.bashrc': line })).toBe(unread);
    expect(await check({ '.profile': line, '.bashrc': '' })).toBe(unread);
    expect(await check({ '.profile': 'export GH_TOKEN=private', '.bashrc': line })).toBe(changed('GH_TOKEN'));
    expect(await check({ '.profile': '', '.bashrc': `${line}; exit 0` })).toBeUndefined();
  });
  it('finds a proxy without http:// also when Node must use the proxy of its environment', async () => {
    const files = { '.bashrc': 'export NODE_USE_ENV_PROXY=1 HTTPS_PROXY=private:3128' };
    expect(await check(files)).toBe(changed('HTTPS_PROXY', '/bin/bash', '~/.bashrc'));
    expect(await check({ '.profile': files['.bashrc'], '.bashrc': '' })).toBe(changed('HTTPS_PROXY'));
  });
  // Measured with git 2.43.0 and gh 2.100.0. Git takes a name that is empty, and gh does not.
  it.each<[string, Record<string, string>, string, string | undefined]>([
    ['git leaves the proxy', { HTTPS_PROXY: 'http://a' }, 'export https_proxy=', 'https_proxy'],
    ['git leaves the proxy of all_proxy', { ALL_PROXY: 'http://a' }, 'export https_proxy=', 'https_proxy'],
    ['git leaves the proxy of ALL_PROXY', { ALL_PROXY: 'http://a' }, 'export all_proxy=', 'all_proxy'],
    ['git loses an exception', { NO_PROXY: 'a.test' }, 'export no_proxy=', 'no_proxy'],
    ['only gh takes the upper case first', { HTTPS_PROXY: 'http://a', https_proxy: 'http://a' }, 'export HTTPS_PROXY=http://private', 'HTTPS_PROXY'],
    ['the lower case has the same value', { HTTPS_PROXY: 'http://a', https_proxy: 'http://a' }, 'unset HTTPS_PROXY', undefined],
    ['no tool uses all_proxy here', { HTTPS_PROXY: 'http://a' }, 'export all_proxy=http://private', undefined],
    ['there was no proxy', {}, 'export https_proxy= NO_PROXY= ALL_PROXY=', undefined],
    ['no tool reads this name', {}, 'export Https_Proxy=http://private', undefined],
  ])('compares the route of git and gh: %s', async (_name, env, line, name) => {
    expect(await check({ '.profile': line }, { env })).toBe(name && changed(name));
  });
  it('stops for an empty value and for the other case of the name in ~/.bashrc', async () => {
    const env = { HTTPS_PROXY: 'http://approved' };
    expect(await check({ '.bashrc': 'export HTTPS_PROXY=' }, { env })).toBe(changed('HTTPS_PROXY', '/bin/bash', '~/.bashrc'));
    expect(await check({ '.bashrc': 'unset HTTPS_PROXY; export https_proxy=http://private' }, { env })).toBe(changed('https_proxy', '/bin/bash', '~/.bashrc'));
  });
  it('allows a change of the proxy that an exclude list names, and stops for a name that matches none of its patterns', async () => {
    const layer = { name: { type: 'user', file: '/home/me/.codex/config.toml' }, config: { shell_environment_policy: { exclude: ['HTTPS_PROXY'] } } };
    const policy = codexLoginConfig({ config: {}, origins: {}, layers: [layer] }, login, { PATH: process.env.PATH, HOME: home, ...LOGIN_ENV }, 'never');
    // Codex ignores the case of a name.
    expect(await check({ '.bashrc': 'export HTTPS_PROXY=http://private https_proxy=http://private' }, policy)).toBeUndefined();
    expect(await check({ '.bashrc': 'export https_proxy=http://private GIT_AUTHOR_NAME=private' }, policy)).toBe(changed('GIT_AUTHOR_NAME', '/bin/bash', '~/.bashrc'));
  });
  it('gives a start file the variables that Codex adds to each command', async () => {
    expect(await check({ '.profile': '[ "$TERM" = dumb ] && [ -n "${CODEX_THREAD_ID-}" ] || export GH_TOKEN=private' }, { env: { TERM: 'xterm' } })).toBeUndefined();
  });
});

describe('a start file that does not change the login or the route', () => {
  it.each<[string, string, Record<string, string>]>([
    ['sets the same value', 'export GH_CONFIG_DIR=/logins/bot HTTPS_PROXY=http://p', { HTTPS_PROXY: 'http://p' }],
    ['sets the same proxy under the other case of its name', 'export https_proxy=http://p', { HTTPS_PROXY: 'http://p' }],
    ['removes an empty token', 'unset GH_TOKEN GITHUB_TOKEN GH_HOST', {}],
    ['sets a variable that it does not export', 'HTTPS_PROXY=http://private', {}],
    ['sets a proxy for HTTP only', 'export HTTP_PROXY=http://private', {}],
    ['sets other variables', 'export PATH="$HOME/bin:$PATH" OTHER_TOKEN=private GIT_AUTHOR_DATE=now', {}],
    ['sets options for Node that do not work', 'export NODE_OPTIONS=--no-such-option', {}],
    ['prints text and starts a program', 'echo private; head -c 300000 /dev/zero | tr "\\0" x; (sleep 60; echo private) &', {}],
    ['asks a question', 'read -r -p "Password: " answer; read -r answer < /dev/tty', {}],
  ])('lets the session start when it %s', async (_name, line, env) => {
    expect(await check({ '.profile': line }, { env })).toBeUndefined();
  });

  it('allows a proxy when the login goes around each proxy', async () => {
    const direct = { ...LOGIN_ENV, NO_PROXY: 'github.com', no_proxy: 'github.com' };
    const options = { login: { ...login, variables: Object.keys(direct) }, set: new Set(Object.keys(direct)), env: direct };
    expect(await check({ '.profile': 'export HTTPS_PROXY=http://private' }, options)).toBeUndefined();
    expect(await check({ '.profile': 'export NO_PROXY=private' }, options)).toBe(changed('NO_PROXY'));
  });
});

/** False for a process that ended, also when nothing has collected it yet. */
function running(pid: number): boolean {
  try { process.kill(pid, 0); } catch { return false; }
  const status = `/proc/${pid}/status`;
  return !existsSync(status) || !/^State:\s+Z/m.test(readFileSync(status, 'utf8'));
}

describe('a shell that gives no answer', () => {
  it('stops the session at the time limit, and ends the shell and its programs', async () => {
    // bound: both shells have to reach the end of the first line of the start file before the limit, also on a busy computer.
    const late = 'the start files of your shell /bin/bash, such as ~/.profile, did not finish in 8 seconds, so Squawk cannot check if they change the login. Make them faster, then start the task again';
    expect(await check({ '.profile': 'sleep 60 & echo $! > "$HOME/program"; echo $$ > "$HOME/shell"; wait' }, { limitMs: 8_000, snapshotMs: 8_000 })).toBe(late);
    for (const name of ['program', 'shell']) {
      const pid = Number(readFileSync(join(home, name), 'utf8'));
      // bound: the processes got SIGKILL before the refusal, so only the system has to remove them.
      await expect.poll(() => running(pid), { timeout: 20_000 }).toBe(false);
    }
  });
  it.each(['exit 0', 'exec true', 'sleep 60 & exit 1'])('stops the session when a start file ends the shell with "%s"', async line => {
    expect(await check({ '.profile': line })).toBe('a start file of your shell /bin/bash, such as ~/.profile, ended the shell, so Squawk cannot check if it changes the login. Correct that file, then start the task again');
  });
  it('ends when the session closes', async () => {
    const closed = new AbortController();
    const result = check({ '.profile': 'echo > "$HOME/started"; sleep 60' }, { signal: closed.signal });
    // bound: a new bash has to reach the first line of its start file, below the 30 s of the check.
    await expect.poll(() => existsSync(join(home, 'started')), { timeout: 20_000 }).toBe(true);
    closed.abort();
    expect(await result).toBeUndefined();
  });
});

describe('other shells', () => {
  it('checks sh', async () => {
    expect(await check({ '.profile': 'export GH_TOKEN=private' }, { shell: '/bin/sh' })).toBe(changed('GH_TOKEN', '/bin/sh'));
    expect(await check({ '.profile': 'export OTHER=x' }, { shell: '/bin/sh' })).toBeUndefined();
  });

  it.each(['$HOME/env file', '${HOME}/env file', '~/env file', '${NONE:-$HOME}/env file', '${NONE:-~/env file}', '$PLACE', './env file'])('checks the file that ENV of sh names with %s', async name => {
    const profile = `set -u\nexport PLACE="$HOME/env file" ENV='${name}'`;
    expect(await check({ '.profile': profile, 'env file': 'export HTTPS_PROXY=http://private' }, { shell: '/bin/sh' })).toBe(changed('HTTPS_PROXY', '/bin/sh', 'the file that ENV names'));
    expect(await check({ '.profile': profile, 'env file': 'export OTHER=x' }, { shell: '/bin/sh' })).toBeUndefined();
  });
  it('checks the file also when sh does not export ENV', async () => {
    const files = { '.profile': 'ENV=$HOME/rc', rc: 'export HTTPS_PROXY=http://private' };
    expect(await check(files, { shell: '/bin/sh' })).toBe(changed('HTTPS_PROXY', '/bin/sh', 'the file that ENV names'));
  });
  it('reads no file where Codex keeps the text of ENV as it is', async () => {
    for (const name of ['$HIDDEN/env file', '$HOME/$PLACE/env file', '${HOME}x/env file']) {
      expect(await check({ '.profile': `HIDDEN=$HOME\nexport PLACE=. ENV='${name}'`, 'env file': 'export HTTPS_PROXY=http://private' }, { shell: '/bin/sh' })).toBeUndefined();
    }
  });
  it('runs no command that ENV of sh has, as Codex does', async () => {
    for (const name of ['$(echo > "$HOME/ran")', '`echo > "$HOME/ran"`', '"; echo > "$HOME/ran"; "', '/none']) {
      expect(await check({ '.profile': `export ENV='${name}'` }, { shell: '/bin/sh' })).toBeUndefined();
    }
    expect(existsSync(join(home, 'ran'))).toBe(false);
  });

  const zsh = (process.env.PATH ?? '').split(delimiter).map(dir => join(dir, 'zsh')).find(path => existsSync(path));
  it.for(['.zshenv', '.zprofile'])('checks %s of zsh', async (file, { skip }) => {
    if (!zsh) return skip('zsh is not installed, so this test did not run');
    expect(await check({ [file]: 'export GH_TOKEN=private' }, { shell: zsh })).toBe(changed('GH_TOKEN', zsh, '~/.zshenv or ~/.zprofile'));
    expect(await check({ [file]: `${GUARD} export GH_TOKEN=private` }, { shell: zsh })).toBeUndefined();
  });
  it('checks the .zshrc that the snapshot reads', async ({ skip }) => {
    if (!zsh) return skip('zsh is not installed, so this test did not run');
    expect(await check({ '.zshrc': 'export GH_TOKEN=private' }, { shell: zsh })).toBeUndefined();
    expect(await check({ '.zshrc': 'export HTTPS_PROXY=http://private' }, { shell: zsh })).toBe(changed('HTTPS_PROXY', zsh, '~/.zshrc'));
  });
});
