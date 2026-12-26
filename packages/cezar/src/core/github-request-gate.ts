/**
 * The gates for GitHub requests (hearsay-tools/squawk#3127, hearsay-tools/squawk#5554). They share
 * one concurrency limit with interactive and background priority lanes. Each GitHub login has its own
 * gate, and a rate-limit reply on any lane pauses all callers of that login. Each caller keeps its
 * own interval, owner and storage. The gates need no setting.
 *
 * `ghCommand` is also here: every `gh` call for a project starts through it, with a login value
 * (hearsay-tools/squawk#5887).
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { promisify } from 'node:util';
import { ForgeRateLimitedError, type ForgeLoginEnvironment, type ForgeProjectLogin, type ForgeUsedToken } from './forge-registry.ts';

const exec = promisify(execFile);

// A caller can lose permission to dispatch while waiting for admission or
// resolving a login. Keep that check local to its own request chain.
const beforeDispatch = new AsyncLocalStorage<() => void>();

export function withGithubDispatchCheck<T>(check: () => void, operation: () => T): T {
  return beforeDispatch.run(check, operation);
}

/** How many GitHub requests run at once, process-wide. */
export const GITHUB_REQUEST_LIMIT = 4;
/** The first pause after a rate-limit reply. Each further reply doubles it, up to the maximum. */
export const GITHUB_PAUSE_MIN_MS = 60_000;
export const GITHUB_PAUSE_MAX_MS = 15 * 60_000;

export type GithubRequestPriority = 'interactive' | 'background';

/**
 * A rate-limit reply: HTTP 429, or GitHub's `rate limit` text. gh prints the primary limit as
 * `HTTP 403: API rate limit exceeded` and the secondary one as `... secondary rate limit`. A plain
 * 403 is an access error, not a rate limit.
 */
export function isGithubRateLimit(text: string): boolean {
  return /rate.?limit|\b429\b/i.test(text);
}

/**
 * GitHub refused the token of a `gh` call that ended by itself. `outcome` is the error of the call or
 * its reply. It reads the stderr of the call only: an error message repeats the arguments.
 */
export function isGithubUnauthorized(outcome: unknown): boolean {
  const failure = (outcome ?? {}) as { code?: unknown; killed?: unknown };
  return typeof failure.code === 'number' && failure.code !== 0 && failure.killed !== true && /\bHTTP 401\b/.test(failureText(outcome));
}

/** GitHub rate-limited the pollers. No request runs before `until` (epoch milliseconds). */
export class GithubRateLimitedError extends ForgeRateLimitedError {
  declare readonly until: number;
  constructor(until: number, options?: ErrorOptions) {
    super(`GitHub rate limit; next request after ${new Date(until).toISOString()}.`, until, options);
  }
}

type PermitWaiter = {
  readonly signal: AbortSignal;
  readonly wake: () => void;
};

/** Priority FIFO permits (`interactive` ahead of `background`); aborted queued requests never consume a slot. */
export class RequestPermits {
  private active = 0;
  private readonly interactiveQueue: PermitWaiter[] = [];
  private readonly backgroundQueue: PermitWaiter[] = [];
  constructor(private readonly limit: number) {}
  async acquire(signal: AbortSignal, priority: GithubRequestPriority = 'background'): Promise<() => void> {
    signal.throwIfAborted();
    if (this.active >= this.limit) {
      const lane = priority === 'interactive' ? this.interactiveQueue : this.backgroundQueue;
      await new Promise<void>((resolve, reject) => {
        const waiter: PermitWaiter = {
          signal,
          wake: () => { signal.removeEventListener('abort', abort); resolve(); },
        };
        const abort = () => {
          const i = lane.indexOf(waiter);
          if (i >= 0) lane.splice(i, 1);
          reject(signal.reason);
        };
        lane.push(waiter);
        signal.addEventListener('abort', abort, { once: true });
      });
    } else this.active++;
    // A slot is transferred directly to the next waiter, not released and raced for.
    if (signal.aborted) { this.release(); signal.throwIfAborted(); }
    let released = false;
    return () => { if (!released) { released = true; this.release(); } };
  }
  private release(): void {
    const next = this.dequeue();
    if (next) next();
    else this.active--;
  }
  private dequeue(): (() => void) | undefined {
    for (const lane of [this.interactiveQueue, this.backgroundQueue]) {
      while (lane.length > 0) {
        const waiter = lane.shift()!;
        if (!waiter.signal.aborted) return waiter.wake;
      }
    }
    return undefined;
  }
}

export interface GithubAdmission {
  signal?: AbortSignal | undefined;
  /** False: the request takes no permit (a long `--watch`). */
  permit?: boolean;
  /** `wait` sleeps until the pause ends; `throw` refuses at once with `GithubRateLimitedError`. */
  whenPaused?: 'wait' | 'throw';
  /** `interactive` waiters acquire released permits ahead of queued `background` waiters. Defaults to `'background'`. */
  priority?: GithubRequestPriority;
}

const never = new AbortController().signal;

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const done = () => { signal.removeEventListener('abort', abort); resolve(); };
    const timer = setTimeout(done, ms);
    const abort = () => { clearTimeout(timer); reject(signal.reason); };
    signal.addEventListener('abort', abort, { once: true });
  });
}

/** The stderr of a failed child process, never its message: the message repeats the command line. */
function failureText(error: unknown): string {
  const stderr = (error as { stderr?: unknown } | null)?.stderr;
  return typeof stderr === 'string' ? stderr : Buffer.isBuffer(stderr) ? stderr.toString() : '';
}

export class GithubRequestGate {
  private readonly permits: RequestPermits;
  private readonly now: () => number;
  private until = 0;
  private nextPause = GITHUB_PAUSE_MIN_MS;

  constructor(options: { limit?: number; permits?: RequestPermits; now?: () => number } = {}) {
    this.permits = options.permits ?? new RequestPermits(options.limit ?? GITHUB_REQUEST_LIMIT);
    this.now = options.now ?? (() => Date.now());
  }

  /** The end of the current pause in epoch milliseconds, or undefined when no pause holds. */
  pausedUntil(): number | undefined {
    return this.until > this.now() ? this.until : undefined;
  }

  /** Wait out any pause, then take a permit. The returned function releases it. */
  async admit(options: GithubAdmission = {}): Promise<() => void> {
    const signal = options.signal ?? never;
    const priority = options.priority ?? 'background';
    for (;;) {
      await this.waitOutPause(signal, options.whenPaused ?? 'wait');
      const release = options.permit === false ? () => undefined : await this.permits.acquire(signal, priority);
      // A pause can start while this request waits in the queue.
      if (this.pausedUntil() === undefined) return release;
      release();
    }
  }

  /** Record one reply. A rate limit starts or extends the pause for every poller; any other reply ends the escalation. */
  record(rateLimited: boolean): void {
    if (!rateLimited) { this.nextPause = GITHUB_PAUSE_MIN_MS; return; }
    // Replies to requests that were already in flight when the pause began do not extend it again.
    if (this.pausedUntil() !== undefined) return;
    this.until = this.now() + this.nextPause;
    this.nextPause = Math.min(GITHUB_PAUSE_MAX_MS, this.nextPause * 2);
  }

  /**
   * Run one request under the gate. A thrown error whose stderr is a rate-limit reply becomes
   * `GithubRateLimitedError`; `rateLimited` classifies a reply the request returns instead of throwing.
   */
  async run<T>(request: () => Promise<T>, options: GithubAdmission & { rateLimited?: (reply: T) => boolean } = {}): Promise<T> {
    const release = await this.admit(options);
    try {
      beforeDispatch.getStore()?.();
      let reply: T;
      try { reply = await request(); } catch (error) {
        if (!isGithubRateLimit(failureText(error))) { this.record(false); throw error; }
        this.record(true);
        throw new GithubRateLimitedError(this.until, { cause: error });
      }
      this.record(options.rateLimited?.(reply) ?? false);
      return reply;
    } finally { release(); }
  }

  private async waitOutPause(signal: AbortSignal, whenPaused: 'wait' | 'throw'): Promise<void> {
    for (let until = this.pausedUntil(); until !== undefined; until = this.pausedUntil()) {
      if (whenPaused === 'throw') throw new GithubRateLimitedError(until);
      await sleep(until - this.now(), signal);
    }
  }
}

const sharedPermits = new RequestPermits(GITHUB_REQUEST_LIMIT);

/** The gate of the host login. */
export const githubRequestGate = new GithubRequestGate({ permits: sharedPermits });

const loginGates = new Map<string, GithubRequestGate>();

/** The gate of one login. `loginKey` is the `key()` of a project's login: the login id, then `:` and
 *  the token. GitHub counts requests per account, so a new token keeps the pause. */
export function githubRequestGateFor(loginKey: string | undefined): GithubRequestGate {
  if (loginKey === undefined) return githubRequestGate;
  const login = loginKey.split(':', 1)[0]!;
  let gate = loginGates.get(login);
  if (!gate) loginGates.set(login, gate = new GithubRequestGate({ permits: sharedPermits }));
  return gate;
}

/** The login of the project cannot be used. The message is the reason to show. */
export class GithubLoginUnusableError extends Error {}

/** The setting or the token changed while a request was on its way. The next request uses the new login. */
export class GithubLoginChangedError extends GithubLoginUnusableError {}

function unusable(error: unknown): Error {
  // A caller reads the end of the pause from this error.
  if (error instanceof ForgeRateLimitedError) return error;
  return new GithubLoginUnusableError(error instanceof Error ? error.message : String(error), { cause: error });
}

/** The login of the host, for a call that no project makes and for a project without a setting. */
export const HOST_LOGIN: ForgeProjectLogin = { key: () => undefined, environment: async () => undefined };

/** The login of one operation. It is read once, so the data of the operation and its requests have one login. */
export interface GithubCallLogin {
  /** Tells the data of the login apart; undefined for the host login. */
  readonly key: string | undefined;
  /** False when the login cannot be read. Its `environment` rejects with the reason. */
  readonly usable: boolean;
  readonly gate: GithubRequestGate;
  /** The checked environment; undefined for the host login. Rejects when the login cannot be used. */
  environment(): Promise<ForgeLoginEnvironment | undefined>;
  /** Throws when the setting or the token is no longer the one of this operation. */
  assertCurrent(): void;
}

/** Runs nothing: the login that has it rejects before a request. */
const unusableGate = new GithubRequestGate({ permits: sharedPermits });

/** Never throws. A login that cannot be read gets a key of its own, so it never reads the data of another login. */
export function githubCallLogin(login: ForgeProjectLogin): GithubCallLogin {
  let key: string | undefined;
  try { key = login.key(); } catch (error) {
    const reason = createHash('sha256').update(String(error)).digest('hex').slice(0, 16);
    return { key: `unusable:${reason}`, usable: false, gate: unusableGate, environment: () => Promise.reject(unusable(error)), assertCurrent() { throw unusable(error); } };
  }
  if (key === undefined) return { key, usable: true, gate: githubRequestGate, environment: async () => undefined, assertCurrent() {} };
  const changed = () => new GithubLoginChangedError('The Cockpit login of this project changed during the request. Try again.');
  const assertCurrent = (): void => {
    let current: string | undefined;
    try { current = login.key(); } catch (error) { throw unusable(error); }
    if (current !== key) throw changed();
  };
  return {
    key,
    usable: true,
    gate: githubRequestGateFor(key),
    async environment() {
      let environment: ForgeLoginEnvironment | undefined;
      try { environment = await login.environment(); } catch (error) { throw unusable(error); }
      assertCurrent();
      if (environment === undefined) throw changed();
      return environment;
    },
    assertCurrent,
  };
}

/** The environment of the login for one caller. An abort ends only the wait of this caller: other callers can need the same check. */
async function environmentFor(login: GithubCallLogin, signal: AbortSignal = never): Promise<ForgeLoginEnvironment | undefined> {
  signal.throwIfAborted();
  // Identity checks can be shared and cached. Only this caller may be cancelled.
  beforeDispatch.getStore()?.();
  const environment = await new Promise<ForgeLoginEnvironment | undefined>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    void beforeDispatch.exit(() => login.environment()).then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
  beforeDispatch.getStore()?.();
  return environment;
}

/** The login after its check. `gh` then starts without a wait; the start compares the token again. */
export async function checkedCallLogin(login: GithubCallLogin, signal?: AbortSignal): Promise<GithubCallLogin> {
  if (login.key === undefined) return login;
  const environment = await environmentFor(login, signal);
  return {
    ...login,
    async environment() {
      login.assertCurrent();
      return environment;
    },
  };
}

/**
 * Run one `gh` call with the checked login. When GitHub refuses the token of the call, and refuses it
 * again when Squawk asks about it, the call runs once more with a new token. GitHub did nothing for
 * the refused call, so this is safe for a write too. `run` starts at most one `gh`.
 */
export async function repeatRefused<T>(login: GithubCallLogin, run: (checked: GithubCallLogin) => Promise<T>, signal?: AbortSignal): Promise<T> {
  const checked = await checkedCallLogin(login, signal);
  let used: ForgeUsedToken | undefined;
  const first = await settled(() => run({
    ...checked,
    async environment() {
      const environment = await checked.environment();
      used = environment?.usedToken?.();
      return environment;
    },
  }));
  if (!used || !isGithubUnauthorized('error' in first ? first.error : first.reply)) return answerOf(first);
  // Other callers can also be waiting for this replacement.
  const token = used;
  beforeDispatch.getStore()?.();
  let replaced: boolean;
  try { replaced = await beforeDispatch.exit(() => token.replaceRefused()); } catch (error) { throw unusable(error); }
  beforeDispatch.getStore()?.();
  if (!replaced) return answerOf(first);
  // The check of the new token reads the setting again.
  return run(await checkedCallLogin(login, signal));
}

type Settled<T> = { reply: T } | { error: unknown };
async function settled<T>(run: () => Promise<T>): Promise<Settled<T>> {
  try { return { reply: await run() }; } catch (error) { return { error }; }
}
function answerOf<T>(outcome: Settled<T>): T {
  if ('error' in outcome) throw outcome.error;
  return outcome.reply;
}

/**
 * Run `request` under the gate of the login. The check of the login takes a permit of its own, so it
 * comes before the permit of the request. `gh` reads the token from the folder when it starts, and the
 * wait for the permit or for the end of a pause can be long, so the start compares the token again.
 */
export async function runGithubRequest<T>(
  login: GithubCallLogin,
  request: (checked: GithubCallLogin) => Promise<T>,
  options: GithubAdmission & { rateLimited?: (reply: T) => boolean } = {},
): Promise<T> {
  if (login.key === undefined) return login.gate.run(() => request(login), options);
  return repeatRefused(login, checked => login.gate.run(() => request(checked), options), options.signal);
}

/** `overrides` over `base`; an undefined value removes the variable. */
export function overlaidEnv(base: NodeJS.ProcessEnv, overrides: Readonly<Record<string, string | undefined>>): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries({ ...base, ...overrides }).filter(([, value]) => value !== undefined));
}

/** The program and the environment of one `gh` call. */
export async function ghCommand(login: GithubCallLogin, base: NodeJS.ProcessEnv = process.env, signal?: AbortSignal): Promise<{ file: string; env: NodeJS.ProcessEnv }> {
  const environment = login.key === undefined ? undefined : await environmentFor(login, signal);
  return { file: 'gh', env: overlaidEnv(base, environment?.env ?? {}) };
}

export interface GhOptions { cwd: string; timeout: number; maxBuffer?: number | undefined; signal?: AbortSignal | undefined; env?: NodeJS.ProcessEnv | undefined }

/** Run `gh` and answer its stdout. A failure is the error of `execFile`, with `stdout` and `stderr`. */
export async function runGh(login: GithubCallLogin, args: readonly string[], options: GhOptions): Promise<string> {
  const { file, env } = await ghCommand(login, options.env, options.signal);
  beforeDispatch.getStore()?.();
  const { stdout } = await exec(file, [...args], {
    cwd: options.cwd,
    env,
    timeout: options.timeout,
    maxBuffer: options.maxBuffer ?? 50 * 1024 * 1024,
    ...(options.signal ? { signal: options.signal } : {}),
  });
  return stdout;
}
