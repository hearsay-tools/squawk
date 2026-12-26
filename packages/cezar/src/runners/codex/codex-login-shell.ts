import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { userInfo } from 'node:os';
import { afterExitDrain, agentsLoginRefusal, exitDrainBudget, shellQuote, signalSession, spawnSessionLeader } from '@hearsay-tools/squawk/plugin/runtime';
import type { AgentRunSpec } from '@hearsay-tools/squawk/plugin';
import { someNames } from './codex-login-policy.ts';

/**
 * Codex runs each command in a login shell, so a start file of that shell can export a token or a
 * proxy over the Agents login. Codex has two shells: the one of a command, and in the folder of the
 * thread also a snapshot, after which it puts its `set` back. Before the thread, Squawk starts both
 * with the variables that Codex gives them, and stops the session when a start file changes the login
 * or the route to GitHub.
 */
type Env = Readonly<Record<string, string | undefined>>;
export interface LoginShellCheck {
  spec: Pick<AgentRunSpec, 'cwd' | 'scope' | 'timings'>;
  login: NonNullable<AgentRunSpec['agentsLogin']>;
  /** The variables of the app-server, which the snapshot shell starts with. */
  session: Env;
  /** The variables that the policy gives a command. */
  command: Env;
  /** What Codex sets again after its snapshot. */
  set: ReadonlySet<string>;
  /** What Codex drops from its snapshot. */
  removes: (name: string) => boolean;
  signal?: AbortSignal;
  shell?: string;
  limitMs?: number;
  snapshotMs?: number;
}

const LIMIT_MS = 30_000;
/** The limit of the snapshot of Codex: `SNAPSHOT_TIMEOUT` in 0.179.0. */
const SNAPSHOT_MS = 10_000;
/** What Codex adds to the variables of a command after the policy. A start file can ask for these, so an identifier needs only some value. */
const ADDED = {
  NO_COLOR: '1', TERM: 'dumb', LANG: 'C.UTF-8', LC_CTYPE: 'C.UTF-8', LC_ALL: 'C.UTF-8', COLORTERM: '', PAGER: 'cat', GIT_PAGER: 'cat', GH_PAGER: 'cat', CODEX_CI: '1',
  CODEX_THREAD_ID: '1', CODEX_SESSION_ID: '1', CODEX_TOOL_CALL_ID: '1', CODEX_VERSION: '1', CODEX_APPLY_PATCH_PRESERVE_LINE_ENDINGS: '1',
};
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

// Settings for Node from a start file must not stop this one. With NODE_USE_ENV_PROXY it refuses a proxy without `http://`.
const nodeCommand = (code: string): string => `NODE_OPTIONS= NODE_USE_ENV_PROXY= ${shellQuote(process.execPath)} -e ${shellQuote(code)}`;

/** The path in `ENV` as Codex reads it: an exported variable or `~/` at the start, and no command. The shell gives its own `ENV`, which needs no export. */
const ENV_FILE = String.raw`const e = process.env, read = path => path.replace(/^~(?=\/)/, () => e.HOME ?? '')
  .replace(/^\$\{PATH%%:\*\}(?=\/|$)/, () => (e.PATH ?? '').split(':')[0])
  .replace(/^\$(?:\{([A-Za-z_]\w*)(?::-([^}]*))?\}|([A-Za-z_]\w*))(?=\/|$)/, (all, name, other, plain) => e[name ?? plain] || (other === undefined ? e[name ?? plain] ?? all : read(other)));
const file = read(process.argv[1]); process.stdout.write(file.startsWith('/') ? file : './' + file)`;

/** The file that the snapshot of Codex reads after the login files, and the way Codex reads it. */
const SNAPSHOT_FILES: Readonly<Record<string, { name: string; read: string }>> = {
  bash: { name: '~/.bashrc', read: 'if [ -z "${BASH_ENV-}" ] && [ -n "${HOME-}" ] && [ -r "$HOME/.bashrc" ]; then . "$HOME/.bashrc"; fi' },
  zsh: { name: '~/.zshrc', read: 'if [[ -r "${ZDOTDIR:-${HOME-}}/.zshrc" ]]; then . "${ZDOTDIR:-${HOME-}}/.zshrc"; fi' },
  sh: {
    name: 'the file that ENV names',
    read: `if [ -n "\${ENV-}" ]; then hsq_env=$(${nodeCommand(ENV_FILE)} -- "$ENV") || :; if [ -r "$hsq_env" ] && [ ! -d "$hsq_env" ]; then . "$hsq_env"; fi; fi`,
  },
};

/** `late` and `ended`: the start files did not come to their end. `unread`: they did, but the program of Squawk gave no answer. */
type Answer = Env | 'late' | 'ended' | 'unread';

/** The variables that decide, after the start files of one shell. The files have `filesMs`, and the whole answer has `limitMs`. */
function readShell({ spec, login, signal }: LoginShellCheck, shell: string, env: Env, limitMs: number, filesMs = limitMs, file = ''): Promise<Answer> {
  const [mark, end] = [randomUUID(), randomUUID()];
  const started = performance.now();
  const code = `const names=new Set(${JSON.stringify(login.variables)});process.stdout.write(${JSON.stringify(mark)}+JSON.stringify(Object.entries(process.env).filter(([name])=>names.has(name)||${DECIDES}.test(name)))+${JSON.stringify(mark)})`;
  return new Promise((resolve, reject) => {
    const child = spawnSessionLeader(shell, ['-lc', `${file}\nprintf %s ${end}\n${nodeCommand(code)}`], { cwd: spec.cwd, env: { ...env }, scope: spec.scope, timings: spec.timings });
    let settled = false;
    let filesEnded = false;
    let text = '';
    const release = (): void => {
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', ended);
    };
    // The answer is complete or it is too late, so nothing of the start files has to go on.
    const settle = (result: Answer): void => {
      if (settled) return;
      release();
      signalSession(child, 'SIGKILL');
      child.stdout.destroy();
      resolve(result);
    };
    const ended = (): void => settle(filesEnded ? 'unread' : 'ended');
    let timer = setTimeout(() => settle('late'), filesMs);
    signal?.addEventListener('abort', ended, { once: true });
    child.on('error', error => { release(); reject(error); });
    // A program in the background can keep the output open after the shell ended.
    child.once('exit', status => afterExitDrain(ended, exitDrainBudget(status)));
    // A prompt in a start file gets the end of the input.
    child.stdin.on('error', () => undefined);
    child.stdin.end();
    child.stderr.resume();
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      // The start files can print text around the answer, and a mark can arrive in two pieces.
      text += chunk;
      if (!filesEnded && text.includes(end)) {
        filesEnded = true;
        clearTimeout(timer);
        timer = setTimeout(() => settle('unread'), limitMs - (performance.now() - started));
      }
      const start = text.indexOf(mark);
      text = start === -1 ? text.slice(-mark.length) : text.slice(start);
      const [, answer, rest] = text.split(mark);
      if (rest === undefined) return;
      try { settle(Object.fromEntries(JSON.parse(answer!) as [string, string][])); } catch { /* Text of a program in the background is in it. */ }
    });
  });
}

/** The names that decide the route to GitHub, in the order in which Git looks for them. */
const ROUTE = [['https_proxy', 'HTTPS_PROXY', 'all_proxy', 'ALL_PROXY'], ['no_proxy', 'NO_PROXY']] as const;
/** Git takes the first name that is present, also when it is empty. `gh` takes the first of two that is not empty, the upper case before the lower. */
const taken = (variables: Env, names: typeof ROUTE[number]): string =>
  JSON.stringify([names.map(name => variables[name]).find(value => value !== undefined) ?? '', variables[names[1]] || variables[names[0]] || '']);
/** `gh` reads an empty value as not set, and Git does not. */
const valueOf = (variables: Env, name: string): string | undefined => name.startsWith('GIT_') ? variables[name] : variables[name] || '';

function changes({ login }: LoginShellCheck, before: Env, after: Env): string[] {
  const other = [...new Set([...login.variables, ...Object.keys(before), ...Object.keys(after)])]
    .filter(name => !PROXY.test(name) && (login.variables.includes(name) || DECIDES.test(name)) && valueOf(before, name) !== valueOf(after, name));
  // With this variable from the login itself, no proxy serves GitHub.
  const route = login.variables.includes('NO_PROXY') ? ROUTE.slice(1) : ROUTE;
  return [...other, ...route.filter(names => taken(before, names) !== taken(after, names)).flat().filter(name => before[name] !== after[name])];
}

/** Throws a refusal that names the variables, never their values. */
export async function checkCodexLoginShell(check: LoginShellCheck): Promise<void> {
  // Codex starts PowerShell there, and Squawk does not check its profile.
  if (process.platform === 'win32') return;
  const { login, session, set, removes, signal, limitMs = LIMIT_MS } = check;
  const shell = check.shell ?? codexShell();
  const example = kindOf(shell) === 'zsh' ? '~/.zshenv or ~/.zprofile' : '~/.profile';
  const file = SNAPSHOT_FILES[kindOf(shell)];
  const command = { ...check.command, ...ADDED };
  const [afterLogin, afterSnapshot] = await Promise.all([
    readShell(check, shell, command, limitMs),
    // When its files do not come to their end, the snapshot of Codex fails too, and each command uses the login files alone.
    file ? readShell(check, shell, session, limitMs, check.snapshotMs ?? SNAPSHOT_MS, file.read) : 'ended',
  ]);
  if (signal?.aborted) return;
  const refuse = (reason: string): never => { throw agentsLoginRefusal(login.login, reason); };
  if (afterLogin === 'late') return refuse(`the start files of your shell ${shell}, such as ${example}, did not finish in ${limitMs / 1000} seconds, so Squawk cannot check if they change the login. Make them faster, then start the task again`);
  if (afterLogin === 'ended') return refuse(`a start file of your shell ${shell}, such as ${example}, ended the shell, so Squawk cannot check if it changes the login. Correct that file, then start the task again`);
  const refuseUnread = (): never => refuse(`Squawk could not read the variables of your shell ${shell} after its start files, so it cannot check if they change the login. Correct a setting there that stops Node.js, then start the task again`);
  const refuseChanged = (name: string, names: string[]): void => {
    if (names.length > 0) refuse(`a start file of your shell ${shell}, such as ${name}, changes ${someNames(names)}. Start the task again after you put this in front of each line that sets such a variable: [ -n "\${HSQ_AGENTS_LOGIN-}" ] ||`);
  };
  if (afterLogin === 'unread') return refuseUnread();
  refuseChanged(example, changes(check, command, afterLogin));
  if (afterSnapshot === 'unread') return refuseUnread();
  if (file && typeof afterSnapshot === 'object') {
    // Codex puts the exports of the snapshot over the variables of a command, so a name that a file removes keeps its value.
    const kept = Object.entries(afterSnapshot).filter(([name]) => !set.has(name) && !removes(name));
    refuseChanged(file.name, changes(check, command, { ...command, ...Object.fromEntries(kept) }));
  }
}
