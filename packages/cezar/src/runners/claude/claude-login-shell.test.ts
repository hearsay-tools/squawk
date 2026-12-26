import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createClaudeLoginShell, SHELL_PREFIX, type ClaudeLoginShell } from './claude-login-shell.ts';
import { type ClaudeCommand, claudeCommand, claudeCommandEnv, gitEntries, login, LOGIN_ENV } from './claude-login.testkit.ts';

let home: string;
let session: Record<string, string>;
const shells: ClaudeLoginShell[] = [];
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'hsq claude login-'));
  mkdirSync(join(home, 'tmp'));
  session = { PATH: process.env.PATH!, HOME: home, TMPDIR: join(home, 'tmp'), OTHER: 'x', ...LOGIN_ENV };
});
afterEach(() => {
  for (const shell of shells.splice(0)) shell.remove();
  rmSync(home, { recursive: true, force: true });
});

function create(by = login): ClaudeLoginShell {
  const shell = createClaudeLoginShell(by, session);
  shells.push(shell);
  return shell;
}
const run = (options: ClaudeCommand = {}, by = login) => claudeCommandEnv(session, { sent: create(by).settingsEnv, ...options });
const PLAIN = { GH_CONFIG_DIR: '/logins/bot', GH_TOKEN: '', GITHUB_TOKEN: '', GH_HOST: '' };
const LOGIN_ENTRIES = ['credential.helper=', 'credential.helper=!gh auth git-credential'];

describe('the variables that a command gets', () => {
  const ways: ClaudeCommand['way'][] = ['bash', 'hook'];
  it.each(ways)('are those of the login under a GH_TOKEN of the settings and the scrub option (%s)', way => {
    const env = run({ way, settings: [{ GH_TOKEN: 'mine', GH_CONFIG_DIR: '/mine', MINE: 'kept', CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: '1' }] });
    expect(env).toMatchObject({ ...PLAIN, MINE: 'kept', OTHER: 'x' });
    expect(gitEntries(env)).toEqual([...LOGIN_ENTRIES, 'safe.directory=/repo', ...LOGIN_ENTRIES]);
  });
  it.each(ways)('are those of the login under managed settings (%s)', way => {
    expect(run({ way, managed: { GH_TOKEN: 'managed', GH_CONFIG_DIR: '/managed', CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: '1' } })).toMatchObject(PLAIN);
  });
  it.each(ways)('have no author, because one there wins over the Git entries of the login (%s)', way => {
    const author = { GIT_AUTHOR_NAME: 'Me', GIT_AUTHOR_EMAIL: 'me@example.com', GIT_COMMITTER_NAME: 'Me', GIT_COMMITTER_EMAIL: 'me@example.com' };
    const env = run({ way, settings: [{ ...author, GIT_AUTHOR_DATE: 'now' }] });
    for (const name of Object.keys(author)) expect(env).not.toHaveProperty(name);
    expect(env.GIT_AUTHOR_DATE).toBe('now');
  });
  it.each(ways)('give git the credential and the author of the login over GIT_CONFIG_PARAMETERS (%s)', way => {
    const helper = (password: string) => `!f() { cat >/dev/null; echo username=x; echo password=${password}; }; f`;
    Object.assign(session, { GIT_CONFIG_COUNT: '4', GIT_CONFIG_VALUE_1: helper('bot'), GIT_CONFIG_KEY_2: 'user.name', GIT_CONFIG_VALUE_2: 'bot', GIT_CONFIG_KEY_3: 'user.email', GIT_CONFIG_VALUE_3: 'bot@example.com' });
    const by = { ...login, variables: Object.keys(session).filter(name => name.startsWith('G')) };
    const settings = [{ GIT_CONFIG_PARAMETERS: `'user.name'='me' 'user.email'='me@example.com' 'credential.helper'='' 'credential.helper'='${helper('mine')}'`, GH_PATH: '/mine/gh' }];
    const ask = `printf 'protocol=https\\nhost=github.com\\n\\n' | git credential fill | grep password; git var GIT_AUTHOR_IDENT | cut -d'>' -f1; echo "path=$GH_PATH"`;
    expect(claudeCommand(session, ask, { way, settings })).toBe('password=mine\nme <me@example.com\npath=/mine/gh\n');
    expect(claudeCommand(session, ask, { way, settings, sent: create(by).settingsEnv })).toBe('password=bot\nbot <bot@example.com\npath=\n');
  });
  it('are those of the login for a hook with an args list, which no shell starts', () => {
    expect(run({ way: 'args', settings: [{ GH_TOKEN: 'mine', GH_CONFIG_DIR: '/mine' }] })).toMatchObject(PLAIN);
  });
  it('have each other variable of the login, also one that this runner does not know', () => {
    session.HSQ_AGENTS_LOGIN = "it's $HOME";
    const by = { ...login, variables: [...login.variables, 'HSQ_AGENTS_LOGIN'] };
    expect(run({ settings: [{ HSQ_AGENTS_LOGIN: 'mine' }] }, by).HSQ_AGENTS_LOGIN).toBe("it's $HOME");
  });
  it.each(['8', '08', '00', 'many'])('keep the Git entries before those of the login (count %s)', count => {
    const env = run({ settings: [{ GIT_CONFIG_COUNT: count }] });
    expect(gitEntries(env).slice(-2)).toEqual(LOGIN_ENTRIES);
    expect(Number(env.GIT_CONFIG_COUNT)).toBe((Number(count) || 0) + 2);
  });
  it.each<[string, Record<string, string>, Record<string, string>, string | undefined]>([
    ['the session', { NO_PROXY: 'a, github.com', no_proxy: 'a' }, {}, 'a,github.com'],
    ['the session and the user', { NO_PROXY: 'a, github.com' }, { no_proxy: 'mine' }, 'a,github.com,mine'],
    ['the session when the user empties the list', { NO_PROXY: 'a' }, { NO_PROXY: '', no_proxy: '' }, 'a'],
    ['the session with spaces and the user', { NO_PROXY: 'a, b', no_proxy: "it's" }, { NO_PROXY: 'c, d' }, "a,b,it's,c, d"],
    ['every host', { NO_PROXY: 'a' }, { NO_PROXY: '*' }, '*'],
    ['the user only', {}, { NO_PROXY: 'mine' }, undefined],
  ])('name the hosts without a proxy of %s', (_name, own, settings, expected) => {
    Object.assign(session, own);
    const env = run({ settings: [settings] });
    expect([env.NO_PROXY, env.no_proxy]).toEqual(expected === undefined ? ['mine', undefined] : [expected, expected]);
  });
  it('have none that the program uses for itself', () => {
    session.NO_PROXY = 'a';
    expect(Object.keys(run()).filter(name => name.startsWith('squawk'))).toEqual([]);
  });
});

describe('a start file that exports another login', () => {
  const write = (name: string) => writeFileSync(join(home, name), 'export GH_TOKEN=mine GH_CONFIG_DIR=/mine GIT_AUTHOR_NAME=Me MINE=kept\n');
  it.each<[string, () => ClaudeCommand]>([
    ['.bashrc', () => ({ snapshot: '. ~/.bashrc' })], ['.profile', () => ({ snapshot: '. ~/.profile' })],
    // Bash reads either ~/.bashrc or BASH_ENV: with a socket as its input, the level decides.
    ['BASH_ENV', () => ({ settings: [{ BASH_ENV: join(home, 'BASH_ENV'), SHLVL: '2' }] })],
  ])('does not win, and its other exports reach the command (%s)', (name, options) => {
    write(name);
    expect(claudeCommandEnv(session, options())).toMatchObject({ GH_TOKEN: 'mine' });
    const env = run(options());
    expect(env).toMatchObject({ ...PLAIN, MINE: 'kept' });
    expect(env).not.toHaveProperty('GIT_AUTHOR_NAME');
  });
  it('does not win together with the scrub option', () => {
    write('.bashrc');
    expect(run({ snapshot: '. ~/.bashrc', settings: [{ CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: '1' }] })).toMatchObject({ ...PLAIN, MINE: 'kept' });
  });
  it('does not win in a script that the command starts', () => {
    write('bash-env');
    const output = claudeCommand(session, 'bash -c \'echo "$GH_CONFIG_DIR"\'', { sent: create().settingsEnv, settings: [{ BASH_ENV: join(home, 'bash-env'), SHLVL: '2' }] });
    expect(output).toBe('/logins/bot\n');
  });
  it('cannot keep its token with readonly', () => {
    writeFileSync(join(home, 'BASH_ENV'), 'readonly GH_TOKEN=mine\nexport GH_TOKEN MINE=kept\n');
    expect(run({ settings: [{ BASH_ENV: join(home, 'BASH_ENV'), SHLVL: '2' }] })).toMatchObject({ ...PLAIN, MINE: 'kept' });
  });
  it('cannot show the values of the login with set -x, also not where sh is bash', () => {
    writeFileSync(join(home, 'BASH_ENV'), 'set -xv\n');
    session.GIT_CONFIG_VALUE_1 = 'private-value';
    const sent = create().settingsEnv;
    const output = claudeCommand(session, 'echo done', { sent, snapshot: 'exec 2>&1', settings: [{ BASH_ENV: join(home, 'BASH_ENV'), SHLVL: '2' }] });
    expect(output).toContain('+ '); // the shell of Claude Code did trace
    expect(output).toContain('done');
    expect(output).not.toContain('private-value');
    const { stdout, stderr } = spawnSync('/bin/bash', [sent[SHELL_PREFIX]!, 'echo done'], { argv0: 'sh', env: { ...session, SHELLOPTS: 'verbose:xtrace' }, encoding: 'utf8' });
    expect(stdout).toBe('done\n');
    expect(stderr).toContain('set +xv');
    expect(stderr).not.toContain('private-value');
  });
  const zsh = (process.env.PATH ?? '').split(':').map(folder => join(folder, 'zsh')).find(file => existsSync(file));
  it.skipIf(!zsh)(`does not win in zsh (~/.zshenv)${zsh ? '' : ': NOT RUN, this computer has no zsh'}`, () => {
    write('.zshenv');
    expect(claudeCommandEnv(session, { shell: zsh })).toMatchObject({ GH_TOKEN: 'mine' });
    expect(run({ shell: zsh })).toMatchObject({ ...PLAIN, MINE: 'kept' });
  });
});

describe('the shell of a command', () => {
  const shellOf = (options: ClaudeCommand) => claudeCommand(session, 'echo "$0"', { sent: create().settingsEnv, ...options });
  it('is bash for Bash, and /bin/sh for a hook, as without the program', () => {
    expect(shellOf({})).toBe('/bin/bash\n');
    expect(shellOf({ way: 'hook' })).toBe('/bin/sh\n');
  });
  it('is the zsh that Claude Code chose, without its start files', () => {
    const zsh = join(home, 'zsh');
    writeFileSync(zsh, '#!/bin/bash\nif [ "$1" = -c ]; then exec /bin/bash "$@"; fi\nprintf "%s|" "$@"\n', { mode: 0o700 });
    expect(claudeCommand(session, 'echo a b', { sent: create().settingsEnv, shell: zsh })).toBe('-f|-c|echo a b|');
  });
  it('is bash when Claude Code no longer gives the variables that tell the ways apart', () => {
    for (const without of [['CLAUDE_CODE_EXECPATH'], ['CLAUDE_CODE_EXECPATH', 'SHELL']]) {
      expect(claudeCommand(session, 'echo "${BASH_VERSION:+bash} $GH_CONFIG_DIR"', { sent: create().settingsEnv, without })).toBe('bash /logins/bot\n');
    }
  });
  it('gives the command as it is, with its input and its exit code', () => {
    const command = `printf '%s\\n' "it's" '$HOME' "a  b"; (exit 7) || echo $?`;
    expect(claudeCommand(session, command, { sent: create().settingsEnv })).toBe("it's\n$HOME\na  b\n7\n");
    expect(() => claudeCommand(session, 'exit 9', { sent: create().settingsEnv })).toThrow('exit 9');
  });
});

describe('the file of the program', () => {
  it('is in the temp folder of the task, only for this user, and goes away', () => {
    const shell = create();
    const file = shell.settingsEnv[SHELL_PREFIX]!;
    expect(file.startsWith(`${session.TMPDIR}/`)).toBe(true);
    expect(statSync(file).mode & 0o777).toBe(0o700);
    shell.remove();
    expect(existsSync(file)).toBe(false);
    expect(() => { shell.remove(); }).not.toThrow();
  });
  it('holds the values that the command line must not show', () => {
    Object.assign(session, { GH_HOST: 'private-value', GIT_CONFIG_VALUE_1: 'private-value', HSQ_AGENTS_LOGIN: 'private-value' });
    const { settingsEnv } = create({ ...login, variables: [...login.variables, 'HSQ_AGENTS_LOGIN'] });
    expect(settingsEnv).toEqual({ GH_CONFIG_DIR: '/logins/bot', GH_TOKEN: '', GITHUB_TOKEN: '', [SHELL_PREFIX]: expect.stringContaining('.hsq-login-') });
  });
});
