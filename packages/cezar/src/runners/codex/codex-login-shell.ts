import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { userInfo } from 'node:os';
import { afterExitDrain, agentsLoginRefusal, exitDrainBudget, shellQuote, signalSession, spawnSessionLeader } from '@hearsay-tools/squawk/plugin/runtime';
import type { AgentRunSpec } from '@hearsay-tools/squawk/plugin';
import { someNames } from './codex-login-policy.ts';

/**
 * Codex runs each command in a login shell, so a start file of that shell can export a token or a
 * proxy over the Agents login. Codex puts its `set` back only in the folder of the thread, and only
 * when its snapshot of the shell worked. So Squawk starts the same shell once before the thread, and
 * stops the session when a start file changes the login or the route to GitHub.
 */
type Env = Readonly<Record<string, string | undefined>>;
export interface LoginShellCheck {
  spec: Pick<AgentRunSpec, 'cwd' | 'scope' | 'timings'>;
  login: NonNullable<AgentRunSpec['agentsLogin']>;
  /** The variables of the app-server. */
  session: Env;
  /** What Codex sets again after its snapshot. */
  set: Readonly<Record<string, string>>;
  signal?: AbortSignal;
  shell?: string;
  limitMs?: number;
  snapshotMs?: number;
}

const LIMIT_MS = 30_000;
/** The limit of the snapshot of Codex (`SNAPSHOT_TIMEOUT` in 0.179.0), counted from the start of the shell. */
const SNAPSHOT_MS = 10_000;
const PROXY = /^(?:HTTPS|ALL|NO)_PROXY$/i;
/** Variables that decide the login or the route, next to those of the login itself. */
const DECIDES = /^GIT_CONFIG|^GIT_(?:AUTHOR|COMMITTER)_(?:NAME|EMAIL)$|^(?:HTTPS|ALL|NO)_PROXY$/i;

const kindOf = (shell: string): string => /(?:^|\/)(bash|zsh|sh)(?:\.[^/]*)?$/.exec(shell)?.[1] ?? '';

/** The shell that Codex uses: the one of the system account, not `$SHELL`. */
function codexShell(): string {
  const own = userInfo().shell;
  if (own && kindOf(own) && existsSync(own)) return own;
  const others = process.platform === 'darwin' ? ['/bin/zsh', '/bin/bash'] : ['/bin/bash', '/usr/bin/bash', '/bin/zsh'];
  return others.find(path => existsSync(path)) ?? '/bin/sh';
}

/** The file that the snapshot of Codex reads after the login files, and the way Codex reads it. */
const SNAPSHOT_FILES: Readonly<Record<string, { name: string; read: string }>> = {
  bash: { name: '~/.bashrc', read: 'if [ -z "${BASH_ENV-}" ] && [ -n "${HOME-}" ] && [ -r "$HOME/.bashrc" ]; then . "$HOME/.bashrc"; fi' },
  zsh: { name: '~/.zshrc', read: 'if [[ -r "${ZDOTDIR:-${HOME-}}/.zshrc" ]]; then . "${ZDOTDIR:-${HOME-}}/.zshrc"; fi' },
  // Codex replaces variables in the path and runs no command from it. The marks that could start one stop the eval here.
  sh: {
    name: 'the file that ENV names',
    read: [
      'if [ -n "${ENV-}" ]; then hsq_env=$(set +u; case "$ENV" in (*[\\`\\"\\\\]*|*\\$\\(*) ;; (\\~/*) printf %s "${HOME-}/${ENV#*/}" ;; (*) eval "printf %s \\"$ENV\\"" ;; esac)',
      'if [ -r "$hsq_env" ] && [ ! -d "$hsq_env" ]; then case "$hsq_env" in (/*) . "$hsq_env" ;; (*) . "./$hsq_env" ;; esac; fi; fi',
    ].join('\n'),
  },
};

type Answer = Record<string, string>;

/** Collects the answers between two marks. The start files can print text around them. */
function answerReader(mark: string): { answers: Answer[]; read(chunk: string): void } {
  const answers: Answer[] = [];
  let text = '';
  return {
    answers,
    read(chunk) {
      const parts = (text + chunk).split(mark);
      while (parts.length > 2) {
        try { answers.push(Object.fromEntries(JSON.parse(parts[1]!) as [string, string][])); } catch { /* Text of a program in the background is in it. */ }
        parts.splice(0, 2);
      }
      // A mark can arrive in two pieces.
      text = parts.length === 2 ? mark + parts[1]! : parts[0]!.slice(-mark.length);
    },
  };
}

/**
 * The variables after the login files, and again after the file of the snapshot. Only the first answer
 * counts when that file ends the shell or needs more time than Codex gives its snapshot. The snapshot
 * then fails too, and each command uses the login files alone.
 */
function readShell({ spec, signal, limitMs = LIMIT_MS, snapshotMs = SNAPSHOT_MS }: LoginShellCheck, shell: string, env: Env, names: readonly string[]): Promise<Answer[] | 'late' | 'ended'> {
  const mark = randomUUID();
  const { answers, read } = answerReader(mark);
  const code = `const names=new Set(${JSON.stringify(names)});process.stdout.write(${JSON.stringify(mark)}+JSON.stringify(Object.entries(process.env).filter(([name])=>names.has(name)||${DECIDES}.test(name)))+${JSON.stringify(mark)})`;
  // Options for Node from a start file must not stop this one.
  const report = `NODE_OPTIONS= ${shellQuote(process.execPath)} -e ${shellQuote(code)}`;
  const file = SNAPSHOT_FILES[kindOf(shell)];
  const script = file ? [report, file.read, report].join('\n') : report;
  return new Promise((resolve, reject) => {
    const child = spawnSessionLeader(shell, ['-lc', script], { cwd: spec.cwd, env: { ...env }, scope: spec.scope, timings: spec.timings });
    let wanted = file ? 2 : 1;
    let settled = false;
    const release = (): void => {
      settled = true;
      clearTimeout(timer);
      clearTimeout(snapshotTimer);
      signal?.removeEventListener('abort', ended);
    };
    // The answer is complete or it is too late, so nothing of the start files has to go on.
    const settle = (noAnswer: 'late' | 'ended'): void => {
      if (settled) return;
      release();
      signalSession(child, 'SIGKILL');
      child.stdout.destroy();
      resolve(answers.length > 0 ? answers.slice(0, wanted) : noAnswer);
    };
    const ended = (): void => settle('ended');
    const settleWhenComplete = (): void => { if (answers.length >= wanted) ended(); };
    const timer = setTimeout(() => settle('late'), limitMs);
    const snapshotTimer = setTimeout(() => { wanted = 1; settleWhenComplete(); }, snapshotMs);
    signal?.addEventListener('abort', ended, { once: true });
    child.on('error', error => { release(); reject(error); });
    // A program in the background can keep the output open after the shell ended.
    child.once('exit', code => afterExitDrain(ended, exitDrainBudget(code)));
    // A prompt in a start file gets the end of the input.
    child.stdin.on('error', () => undefined);
    child.stdin.end();
    child.stderr.resume();
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      read(chunk);
      settleWhenComplete();
    });
  });
}

/** `gh` reads an empty value as not set, and Git does not. A proxy variable counts in both cases of its name. */
function valueOf(variables: Env, name: string): string | undefined {
  if (name.startsWith('GIT_')) return variables[name];
  const other = name === name.toUpperCase() ? name.toLowerCase() : name.toUpperCase();
  return variables[name] || (PROXY.test(name) && variables[other]) || '';
}

function changes({ login }: LoginShellCheck, before: Env, after: Env): string[] {
  // With this variable from the login itself, no proxy serves GitHub.
  const direct = login.variables.includes('NO_PROXY');
  const decides = (name: string): boolean => login.variables.includes(name) || (DECIDES.test(name) && !(direct && /^(?:HTTPS|ALL)_/i.test(name)));
  return [...new Set([...login.variables, ...Object.keys(before), ...Object.keys(after)])]
    .filter(name => decides(name) && valueOf(before, name) !== valueOf(after, name));
}

/** Throws a refusal that names the variables, never their values. */
export async function checkCodexLoginShell(check: LoginShellCheck): Promise<void> {
  // Codex starts PowerShell there, and Squawk does not check its profile.
  if (process.platform === 'win32') return;
  const { login, session, set, signal } = check;
  const shell = check.shell ?? codexShell();
  const before = { ...session, ...set };
  const zsh = kindOf(shell) === 'zsh';
  const example = zsh ? '~/.zshenv or ~/.zprofile' : '~/.profile';
  const answers = await readShell(check, shell, before, login.variables);
  if (signal?.aborted) return;
  const refuse = (reason: string): never => { throw agentsLoginRefusal(login.login, reason); };
  if (answers === 'late') return refuse(`the start files of your shell ${shell}, such as ${example}, did not finish in ${(check.limitMs ?? LIMIT_MS) / 1000} seconds, so Squawk cannot check if they change the login. Make them faster, then start the task again`);
  if (answers === 'ended') return refuse(`a start file of your shell ${shell}, such as ${example}, ended the shell, so Squawk cannot check if it changes the login. Correct that file, then start the task again`);
  const [afterLogin, afterSnapshot] = answers;
  const refuseChanged = (file: string, names: string[]): void => {
    if (names.length > 0) refuse(`${file} changes ${someNames(names)}. Start the task again after you put this in front of each line that sets such a variable: [ -n "\${HSQ_AGENTS_LOGIN-}" ] ||`);
  };
  refuseChanged(`a start file of your shell ${shell}, such as ${example},`, changes(check, before, afterLogin!));
  if (afterSnapshot) refuseChanged(SNAPSHOT_FILES[kindOf(shell)]!.name, changes(check, before, afterSnapshot).filter(name => !(name in set)));
}
