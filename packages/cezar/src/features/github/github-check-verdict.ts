/** What a GitHub check state means, before a reader translates it. */
export type CheckVerdict = 'passed' | 'skipped' | 'failed' | 'cancelled' | 'pending' | 'unknown';

const VERDICTS: ReadonlyMap<string, CheckVerdict> = new Map<string, CheckVerdict>([
  ['SUCCESS', 'passed'],
  ['SKIPPED', 'skipped'],
  ['NEUTRAL', 'skipped'],
  ['FAILURE', 'failed'],
  ['ERROR', 'failed'],
  ['TIMED_OUT', 'failed'],
  ['ACTION_REQUIRED', 'failed'],
  ['STARTUP_FAILURE', 'failed'],
  ['CANCELLED', 'cancelled'],
  ['PENDING', 'pending'],
  ['IN_PROGRESS', 'pending'],
  ['QUEUED', 'pending'],
  ['EXPECTED', 'pending'],
  ['WAITING', 'pending'],
  ['REQUESTED', 'pending'],
]);

/** The verdict of one upper-case GitHub conclusion, state or status. The reader picks which of them counts. */
export function checkVerdict(state: string): CheckVerdict {
  return VERDICTS.get(state) ?? 'unknown';
}
