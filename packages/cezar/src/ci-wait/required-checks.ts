import { PrWaitError, type ForgeCheck } from '../core/forge-pr-wait.ts';

/**
 * The checks the PR's base branch requires, read once per armed wait (hearsay-tools/squawk#4736).
 * GitHub marks a check required only once it exists, so before CI starts a head shows no required
 * check; these names keep a checks wait open until each one appears on the head.
 */
export class RequiredChecks {
  private names: readonly string[] | undefined;
  /** The required names the last read of the head did not show. */
  missing: string[] = [];

  /**
   * `rows` with each required name marked required, after the one `read` of the names. A transient
   * failure throws, so the wait retries it before anything settles; any other failure counts as no
   * required check, the behaviour before the read existed.
   */
  async mark(rows: ForgeCheck[], read: (signal: AbortSignal) => Promise<string[]>, signal: AbortSignal): Promise<ForgeCheck[]> {
    const names = this.names ??= await load(read, signal);
    this.missing = names.filter(name => !rows.some(row => row.name === name));
    return names.length ? rows.map(row => !row.required && names.includes(row.name) ? { ...row, required: true } : row) : rows;
  }

  /** The missing names as pending rows, for the activity progress. */
  pendingRows(): ForgeCheck[] {
    return this.missing.map(name => ({ name, state: 'EXPECTED', link: '', bucket: 'pending', required: true }));
  }
}

/** The required names, without repeats; see `RequiredChecks.mark` for the failures. */
async function load(read: (signal: AbortSignal) => Promise<string[]>, signal: AbortSignal): Promise<readonly string[]> {
  try {
    return [...new Set(await read(signal))];
  } catch (error) {
    if (signal.aborted || (error instanceof PrWaitError && (error.code === 'command_failed' || error.code === 'query_timeout'))) throw error;
    return [];
  }
}
