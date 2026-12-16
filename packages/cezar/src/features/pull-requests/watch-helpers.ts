import { ciWaitResultSchema, type CiWaitResult } from '@hearsay-tools/squawk/plugin/contract/ci-wait';
import { PrWaitError, type ForgeCheck, type ForgeRunFailure, type ForgeWorkflowRuns } from '../../core/forge-pr-wait.ts';
import { stripTerminal } from '../../ci-wait/text.ts';

/** Shared check-outcome, link sanitization, and bounded-result helpers for one-shot and standing PR watches. */

export const CI_RESULT_LIMIT = 32 * 1024;

export type CiWaitResultExtra = Partial<Omit<CiWaitResult, 'outcome' | 'headSha' | 'observedAt' | 'checks' | 'totalChecks' | 'truncated'>>;

export function cleanCheckText(value: string, max: number): string {
  return stripTerminal(value).slice(0, max);
}

export function safeCheckLink(value: string): string {
  if (value.length > 2048 || /[\x00-\x20\x7f]/.test(value)) return '';
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) return '';
    return url.href.length <= 2048 ? url.href : '';
  } catch { return ''; }
}

export function isTransientPrQuery(error: unknown): error is PrWaitError {
  return error instanceof PrWaitError && (error.code === 'command_failed' || error.code === 'query_timeout');
}

export function prWatchFailureDiagnostic(error: unknown, fallback: string): string {
  return error instanceof PrWaitError ? `${error.code}: ${error.message}` : fallback;
}

/**
 * The checks that decide a cancellation or an early failure (hearsay-tools/squawk#3972): the
 * required ones. A head with no required check (no branch protection or ruleset) counts every check.
 */
export function decidingChecks(checks: ForgeCheck[]): ForgeCheck[] {
  const required = checks.filter(c => c.required);
  return required.length ? required : checks;
}

/**
 * The checks that decide a cancellation (hearsay-tools/squawk#5425). Once a row is marked required,
 * only required rows decide. Before any is, with the base branch's required names known, only a row of
 * a required name decides, so an optional cancel never does. While the names are unknown or empty, the
 * rule of `decidingChecks` holds.
 */
export function decidingCancellations(checks: ForgeCheck[], requiredNames?: readonly string[]): ForgeCheck[] {
  if (!requiredNames?.length || checks.some(c => c.required)) return decidingChecks(checks);
  return checks.filter(c => requiredNames.includes(c.name));
}

/** The outcome of settled checks. Only a cancelled check that `decidingCancellations` selects decides it. */
export function settledChecksOutcome(checks: ForgeCheck[], requiredNames?: readonly string[]): 'failed' | 'cancelled' | 'passed' | 'skipped' {
  if (checks.some(c => c.bucket === 'fail')) return 'failed';
  if (decidingCancellations(checks, requiredNames).some(c => c.bucket === 'cancel')) return 'cancelled';
  if (checks.some(c => c.bucket === 'pass')) return 'passed';
  return 'skipped';
}

/**
 * What to do about a startup_failure (hearsay-tools/squawk#5075). No forge API returns its cause;
 * the run page's Annotations do.
 */
export function startupFailureCause(url: string | undefined): string {
  const page = url
    ? `No GitHub API returns the cause: read the Annotations on ${cleanCheckText(url, 512)}. `
    : 'No GitHub API returns the cause: read the Annotations on the run page. ';
  return `${page}A message about an Actions policy needs a repository or organization admin to change Actions settings; a re-run or a close and reopen does not help. Otherwise inspect the workflow file and its trigger.`;
}

/** The outcome the workflow runs of the head force on settled checks, with its diagnostic and failing run record. */
export function workflowRunsOutcome(runs: ForgeWorkflowRuns): { outcome: 'startup_failure' | 'failed'; diagnostic: string; failure: ForgeRunFailure } | undefined {
  const failure = runs.failures.find(run => run.conclusion === 'startup_failure') ?? runs.failures[0];
  if (!failure) return undefined;
  const workflow = `Workflow "${cleanCheckText(failure.workflow, 256)}" run ${failure.id}`;
  return failure.conclusion === 'startup_failure'
    ? { outcome: 'startup_failure', failure, diagnostic: `${workflow} ended in startup_failure and created no job, so its checks never appeared. ${startupFailureCause(failure.url)}` }
    : { outcome: 'failed', failure, diagnostic: `${workflow} concluded failure on this head.` };
}

function shrinkWatchSnapshot(value: CiWaitResult): void {
  const snapshot = value.watchSnapshot;
  if (!snapshot?.newFeedback) return;
  const fb = {
    ...snapshot.newFeedback,
    reviews: [...snapshot.newFeedback.reviews],
    reviewThreads: [...snapshot.newFeedback.reviewThreads],
    comments: [...snapshot.newFeedback.comments],
  };
  value.watchSnapshot = { ...snapshot, newFeedback: fb };
  while (Buffer.byteLength(JSON.stringify(value)) > CI_RESULT_LIMIT && (fb.reviewThreads.length || fb.comments.length || fb.reviews.length)) {
    if (fb.reviewThreads.length) fb.reviewThreads.pop();
    else if (fb.comments.length) fb.comments.pop();
    else fb.reviews.pop();
    value.truncated = true;
  }
  if (Buffer.byteLength(JSON.stringify(value)) > CI_RESULT_LIMIT) {
    const { newFeedback: _dropped, ...slim } = value.watchSnapshot;
    value.watchSnapshot = slim;
    value.truncated = true;
  }
}

/** Build and schema-validate a bounded `CiWaitResult` under `CI_RESULT_LIMIT`. */
export function buildBoundedCiWaitResult(
  headSha: string,
  outcome: CiWaitResult['outcome'],
  rows: ForgeCheck[],
  observedAt: string,
  extra: CiWaitResultExtra = {},
): CiWaitResult {
  const checks = rows.slice(0, 100).map(row => ({
    name: cleanCheckText(row.name, 256),
    state: cleanCheckText(row.state, 256),
    link: safeCheckLink(row.link),
  }));
  const value: CiWaitResult = {
    outcome, headSha, observedAt, checks, totalChecks: rows.length,
    truncated: rows.length > checks.length || rows.some((row, i) => i < checks.length && (
      row.name !== checks[i]!.name || row.state !== checks[i]!.state || row.link !== checks[i]!.link
    )),
    ...extra,
  };
  while (Buffer.byteLength(JSON.stringify(value)) > CI_RESULT_LIMIT && checks.length) {
    checks.pop();
    value.truncated = true;
  }
  if (Buffer.byteLength(JSON.stringify(value)) > CI_RESULT_LIMIT) shrinkWatchSnapshot(value);
  return ciWaitResultSchema.parse(value);
}
