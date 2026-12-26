import { randomUUID } from 'node:crypto';
import { rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import type { AgentRunSpec } from '@hearsay-tools/squawk/plugin';
import { shellQuote } from '@hearsay-tools/squawk/plugin/runtime';

type AgentsLogin = NonNullable<AgentRunSpec['agentsLogin']>;
type Env = Readonly<Record<string, string | undefined>>;

/** Claude Code starts each shell command with this program: Bash, hooks and MCP servers. It does so
 *  after its settings changed the variables, and after `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB` removed some. */
export const SHELL_PREFIX = 'CLAUDE_CODE_SHELL_PREFIX';

/** The hosts of the session that no proxy may serve, and those of the user's settings. */
function noProxyLines(session: Env): string[] {
  const own = [...new Set([session.NO_PROXY, session.no_proxy].flatMap(list => (list ?? '').split(',')).map(host => host.trim()).filter(Boolean))].join(',');
  if (!own) return [];
  return [
    `squawk_hosts=${shellQuote(own)}`,
    'for squawk_list in "${NO_PROXY-}" "${no_proxy-}"; do',
    `  case "$squawk_list" in '' | ${shellQuote(session.NO_PROXY ?? '')} | ${shellQuote(session.no_proxy ?? '')}) ;; *) squawk_hosts="$squawk_hosts,$squawk_list" ;; esac`,
    'done',
    // Curl reads `*` only when it is the whole value.
    'case ",$squawk_hosts," in *",*,"*) squawk_hosts="*" ;; esac',
    'export NO_PROXY="$squawk_hosts" no_proxy="$squawk_hosts"',
  ];
}

/** The Git entries of the login, after those that the command has: the last entry wins. */
function gitLines(login: AgentsLogin, session: Env): string[] {
  const entries = login.variables.flatMap(name => {
    const index = /^GIT_CONFIG_KEY_(\d+)$/.exec(name)?.[1];
    return index === undefined ? [] : [[session[name] ?? '', session[`GIT_CONFIG_VALUE_${index}`] ?? ''] as const];
  });
  if (entries.length === 0) return [];
  return [
    'squawk_count="${GIT_CONFIG_COUNT:-0}"',
    'case "$squawk_count" in *[!0-9]*) squawk_count=0 ;; esac',
    // The shell reads a number that starts with 0 as octal.
    'while case "$squawk_count" in 0?*) ;; *) false ;; esac; do squawk_count="${squawk_count#0}"; done',
    ...entries.map(([key, value]) => `export "GIT_CONFIG_KEY_$squawk_count"=${shellQuote(key)} "GIT_CONFIG_VALUE_$squawk_count"=${shellQuote(value)}; squawk_count=$((squawk_count + 1))`),
    'export GIT_CONFIG_COUNT="$squawk_count"',
  ];
}

const plainVariables = (login: AgentsLogin): string[] => login.variables.filter(name => !/^(GIT_CONFIG_|NO_PROXY$)/i.test(name));

/**
 * The program: it sets the login, then runs the command in a shell that reads no start file, because
 * a `GH_TOKEN` in `~/.bashrc`, `BASH_ENV` or `~/.zshenv` would win. The shell of Claude Code read
 * those files before, so their exports are here. The program is for `sh`, which reads none of them:
 * in `BASH_ENV`, a read-only `GH_TOKEN` would stay, and `set -x` would show the values below.
 * `session`: the variables of Claude Code.
 */
export function claudeLoginShell(login: AgentsLogin, session: Env): string {
  return [
    '#!/bin/sh',
    '# Written by Squawk for one session: it gives the Agents login to each command of Claude Code.',
    // Where `sh` is bash, SHELLOPTS can turn these on.
    'set +xv',
    ...plainVariables(login).map(name => `export ${name}=${shellQuote(session[name] ?? '')}`),
    ...noProxyLines(session),
    ...gitLines(login, session),
    // An author and GIT_CONFIG_PARAMETERS win over the Git entries of the login. With GH_PATH, gh lets another program answer git.
    'unset squawk_hosts squawk_list squawk_count BASH_ENV GH_PATH GIT_CONFIG_PARAMETERS GIT_AUTHOR_NAME GIT_AUTHOR_EMAIL GIT_COMMITTER_NAME GIT_COMMITTER_EMAIL',
    // Claude Code runs hooks and MCP servers without the user's shell. It gives them the first variable, and Bash the second.
    'case "${CLAUDE_CODE_EXECPATH-}|${CLAUDE_PROJECT_DIR-}" in "|"?*) exec /bin/sh -c "$1" ;; esac',
    // For Bash, Claude Code puts its own choice of a shell in SHELL, and the command is written for that one.
    'case "${SHELL-}" in',
    '  */zsh) exec "$SHELL" -f -c "$1" ;;',
    '  */bash) exec "$SHELL" --norc -c "$1" ;;',
    '  *) exec bash --norc -c "$1" ;;',
    'esac',
    '',
  ].join('\n');
}

export interface ClaudeLoginShell {
  /** For `env` of `--settings`, which every user of the host can read: paths and empty values only. */
  settingsEnv: Record<string, string>;
  remove(): void;
}

/** Writes the program to the temp folder of the task, which Squawk also removes after a crash. */
export function createClaudeLoginShell(login: AgentsLogin, session: Env): ClaudeLoginShell {
  const file = join(session.TMPDIR || tmpdir(), `.hsq-login-${randomUUID()}`);
  writeFileSync(file, claudeLoginShell(login, session), { mode: 0o700, flag: 'wx' });
  // Claude Code starts a hook with an `args` list without the program, so that one gets the login here.
  const direct = plainVariables(login).map(name => [name, session[name] ?? ''] as const).filter(([, value]) => value === '' || isAbsolute(value));
  return {
    settingsEnv: { ...Object.fromEntries(direct), [SHELL_PREFIX]: file },
    remove: () => { rmSync(file, { force: true }); },
  };
}
