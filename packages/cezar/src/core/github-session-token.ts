/**
 * The timer that keeps the token of a GitHub App valid while a session runs (spec
 * 2026-12-23-github-logins). Sessions with one token folder share one timer, and the last one that
 * ends stops it. A login folder of the user has no timer.
 */

/** Between two runs. A run without work reads one file. */
const RUN_EVERY_MS = 60_000;

/** The folder needs a new token and got none. `endsAt` is absent when GitHub no longer accepts the saved one. */
export interface SessionTokenFailure { reason: string; endsAt?: number }

export interface SessionTokenNote { message: string; warning: boolean }

export interface SessionToken {
  /** The same for each session that uses the folder. */
  readonly key: string;
  /** The account to name in a note. */
  readonly account: string;
  /** `unknown`: GitHub did not answer, which changes nothing. */
  refresh(): Promise<SessionTokenFailure | 'valid' | 'unknown'>;
}

interface KeptToken { listeners: Set<(note: SessionTokenNote) => void>; failure: SessionTokenFailure | undefined; stop(): void }

const kept = new Map<string, KeptToken>();

export function clearSessionTokens(): void {
  for (const entry of kept.values()) entry.stop();
  kept.clear();
}

function warningOf(account: string, { reason, endsAt }: SessionTokenFailure): SessionTokenNote {
  const left = endsAt === undefined ? 0 : endsAt - Date.now();
  const minutes = Math.ceil(left / 60_000);
  const saved = left > 0
    ? `The saved token works for ${minutes} more ${minutes === 1 ? 'minute' : 'minutes'}.`
    : 'The saved token has ended. GitHub calls fail until Squawk gets a new one.';
  return { warning: true, message: `The GitHub token of ${account} could not be renewed: ${reason.replace(/\.$/, '')}. ${saved} Squawk tries again each minute.` };
}

/** The task of a listener can be gone. That is no concern of the other sessions. */
function tell(listener: (note: SessionTokenNote) => void, note: SessionTokenNote): void {
  try { listener(note); } catch { /* No task to tell. */ }
}

function start({ key, account, refresh }: SessionToken): KeptToken {
  const entry: KeptToken = { listeners: new Set(), failure: undefined, stop: () => clearInterval(timer) };
  const tellAll = (note: SessionTokenNote): void => { for (const listener of entry.listeners) tell(listener, note); };
  let running = false;
  const run = async (): Promise<void> => {
    if (running) return;
    running = true;
    try {
      const answer = await refresh();
      if (answer === 'unknown') return;
      const before = entry.failure;
      entry.failure = answer === 'valid' ? undefined : answer;
      if (entry.failure && !before) tellAll(warningOf(account, entry.failure));
      if (before && !entry.failure) tellAll({ warning: false, message: `The GitHub token of ${account} is renewed.` });
    } catch (error) {
      console.warn(`[hsq] the GitHub token of a session could not be checked: ${error instanceof Error ? error.message : String(error)}`);
    } finally { running = false; }
  };
  const timer = setInterval(() => { void run(); }, RUN_EVERY_MS);
  timer.unref();
  kept.set(key, entry);
  return entry;
}

/** Keep the token valid until the returned function runs. A session that starts during a failure gets the warning at once. */
export function keepSessionToken(token: SessionToken, listener: (note: SessionTokenNote) => void): () => void {
  const entry = kept.get(token.key) ?? start(token);
  // One listener for each call, also when two sessions give the same function.
  const own = (note: SessionTokenNote): void => listener(note);
  entry.listeners.add(own);
  if (entry.failure) tell(own, warningOf(token.account, entry.failure));
  return () => {
    if (!entry.listeners.delete(own) || entry.listeners.size) return;
    entry.stop();
    if (kept.get(token.key) === entry) kept.delete(token.key);
  };
}
