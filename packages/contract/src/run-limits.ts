/**
 * Page bounds the run-summary routes share with their callers.
 *
 * No runtime import, so a consumer of these loads no schema (hearsay-tools/cezarion#1237).
 */

/** The archived roots `GET /run-summaries/archived` answers per page by default, and at most (#864). */
export const ARCHIVED_RUNS_PAGE_DEFAULT = 50;
export const ARCHIVED_RUNS_PAGE_MAX = 200;

/** A project-local task address. Keep the leading zeroes; suffixes follow supervisors. */
export const SQUAWK_CODE_PATTERN = /^(?:[0-9]{4}|[1-9][0-9]{4,})(?:\.[1-9][0-9]*)*$/;

/** Accept the exact address copied from a task or an explicit mention, never a prefix. */
export function parseSquawkCode(value: string): string | undefined {
  const code = value.startsWith('@') ? value.slice(1) : value;
  return SQUAWK_CODE_PATTERN.test(code) ? code : undefined;
}
