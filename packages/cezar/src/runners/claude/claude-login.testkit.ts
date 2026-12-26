import { spawnSync } from 'node:child_process';
import { shellQuote } from '@hearsay-tools/squawk/plugin/runtime';

type Env = Record<string, string>;

export const LOGIN_ENV: Env = {
  GH_CONFIG_DIR: '/logins/bot', GH_TOKEN: '', GITHUB_TOKEN: '', GH_HOST: '',
  GIT_CONFIG_COUNT: '2', GIT_CONFIG_KEY_0: 'credential.helper', GIT_CONFIG_VALUE_0: '', GIT_CONFIG_KEY_1: 'credential.helper', GIT_CONFIG_VALUE_1: '!gh auth git-credential',
};
export const login = { login: 'acme-bot[bot]', variables: Object.keys(LOGIN_ENV), author: { name: 'acme-bot[bot]', email: '1234+acme-bot[bot]@users.noreply.github.com' } };

export interface ClaudeCommand {
  /** `env` of the settings files, from the lowest to the highest. */
  settings?: Env[];
  /** `env` of `--settings`, above the files. */
  sent?: Env;
  managed?: Env;
  /** How Claude Code starts it. `args`: a hook with an `args` list, which no shell starts. */
  way?: 'bash' | 'hook' | 'args' | undefined;
  /** Before the command in the shell that Claude Code starts for Bash: its copy of the user's start files. */
  snapshot?: string;
  shell?: string | undefined;
  without?: string[];
}

/**
 * The output of a command as Claude Code 2.1.355 starts it, measured on the real program: settings
 * change its variables, `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB` removes some, then `CLAUDE_CODE_SHELL_PREFIX` starts it.
 */
export function claudeCommand(session: Env, command: string, options: ClaudeCommand = {}): string {
  const { settings = [], sent = {}, managed = {}, way = 'bash', snapshot = '', shell = '/bin/bash', without = [] } = options;
  const env: Env = Object.assign({}, session, ...settings, sent, managed, way === 'bash' ? { CLAUDE_CODE_EXECPATH: '/bin/claude', SHELL: shell } : { CLAUDE_PROJECT_DIR: '/repo' });
  if (env.CLAUDE_CODE_SUBPROCESS_ENV_SCRUB) {
    delete env.GH_CONFIG_DIR;
    const count = Number(env.GIT_CONFIG_COUNT ?? 0);
    Object.assign(env, { GIT_CONFIG_COUNT: `${count + 1}`, [`GIT_CONFIG_KEY_${count}`]: 'safe.directory', [`GIT_CONFIG_VALUE_${count}`]: '/repo' });
  }
  for (const name of without) delete env[name];
  const prefix = way === 'args' ? undefined : env.CLAUDE_CODE_SHELL_PREFIX;
  const started = prefix ? `${shellQuote(prefix)} ${shellQuote(command)}` : command;
  const [file, args] = way === 'bash' ? [shell, ['-c', `${snapshot}\n${started}`]] as const : ['/bin/sh', ['-c', started]] as const;
  // Node gives a socket for stdin: bash then reads ~/.bashrc also for `-c`, which Claude Code meets too.
  const { stdout, stderr, status } = spawnSync(file, args, { env, encoding: 'utf8' });
  if (status !== 0) throw new Error(`exit ${status}: ${stderr}`);
  return stdout;
}

/** The variables that a command gets. */
export const claudeCommandEnv = (session: Env, options?: ClaudeCommand): Env =>
  Object.fromEntries(claudeCommand(session, 'env -0', options).split('\0').filter(Boolean).map(line => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]));

/** The Git entries in their order, as Git reads them: the last one of a name wins. */
export const gitEntries = (env: Env): string[] => Array.from({ length: Number(env.GIT_CONFIG_COUNT ?? 0) }, (_, index) => `${env[`GIT_CONFIG_KEY_${index}`]}=${env[`GIT_CONFIG_VALUE_${index}`]}`);
