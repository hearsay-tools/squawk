/** The GitHub activity an automation reacts to. Four events, all bounded polls — never a webhook. */
export const AUTOMATION_EVENTS = [
  'pull_request.opened',
  'issue.opened',
  'issue.labeled',
  'issue.unlabeled',
] as const;
export type AutomationEvent = (typeof AUTOMATION_EVENTS)[number];

/** The longest `lastError` the scheduler stores. */
export const AUTOMATION_LAST_ERROR_MAX = 1_000;

/** Consecutive failed checks after which the cockpit and `hsq automation list` show the error. */
export const AUTOMATION_FAILURE_NOTICE_AFTER = 3;

type FailureState = {
  consecutiveFailures?: number | undefined;
  lastError?: string | undefined;
  lastErrorAt?: string | undefined;
  backoffUntil?: string | undefined;
};

export interface AutomationFailureNotice {
  consecutiveFailures: number;
  lastError: string;
  lastErrorAt?: string;
  /** When the scheduler tries again. */
  retryAt?: string;
}

/** The failure a GitHub automation shows, or undefined while fewer checks than the threshold failed in a row. */
export function automationFailureNotice(state: FailureState | undefined): AutomationFailureNotice | undefined {
  const failures = state?.consecutiveFailures ?? 0;
  if (failures < AUTOMATION_FAILURE_NOTICE_AFTER || !state?.lastError) return undefined;
  return {
    consecutiveFailures: failures,
    lastError: state.lastError,
    ...(state.lastErrorAt ? { lastErrorAt: state.lastErrorAt } : {}),
    ...(state.backoffUntil ? { retryAt: state.backoffUntil } : {}),
  };
}

/** What one poll decided about one candidate. `baseline` and `preview` are bookkeeping rows: no
 *  task was launched and none was meant to be. */
export const AUTOMATION_LOG_RESULTS = [
  'launched',
  'no-match',
  'duplicate',
  'rate-limited',
  'error',
  'baseline',
  'preview',
  'skipped',
  // schedule kind: a Run now launch, a missed occurrence fired once after a gap, a launch that threw.
  'manual',
  'catch-up',
  'failed',
  // once schedule: Squawk started after its latest start, so nothing launched.
  'missed',
] as const;
export type AutomationLogResult = (typeof AUTOMATION_LOG_RESULTS)[number];
