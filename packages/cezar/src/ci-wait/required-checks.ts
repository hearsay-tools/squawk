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
  /** The transient failure of the last read of the names, while they are still unknown. */
  readError: PrWaitError | undefined;

  /**
   * `rows` with each required name marked required, after the one successful `read` of the names.
   * A name GitHub already marks required on one row stays its own: another row of that name keeps
   * `required: false`, since a required check can name one app. A transient read failure leaves the
   * names unknown and is retried at the next call; any other failure counts as no required check.
   */
  async mark(rows: ForgeCheck[], read: (signal: AbortSignal) => Promise<string[]>, signal: AbortSignal): Promise<ForgeCheck[]> {
    const names = this.names ??= await this.load(read, signal);
    if (!names) return rows;
    this.missing = names.filter(name => !rows.some(row => row.name === name));
    const flagged = new Set(rows.filter(row => row.required).map(row => row.name));
    return names.length ? rows.map(row => !row.required && !flagged.has(row.name) && names.includes(row.name) ? { ...row, required: true } : row) : rows;
  }

  /** True while a required check is missing or the names are still unknown: no success may settle. */
  holds(): boolean {
    return this.missing.length > 0 || this.readError !== undefined;
  }

  /** The missing names as pending rows, for the activity progress. */
  pendingRows(): ForgeCheck[] {
    return this.missing.map(name => ({ name, state: 'EXPECTED', link: '', bucket: 'pending', required: true }));
  }

  private async load(read: (signal: AbortSignal) => Promise<string[]>, signal: AbortSignal): Promise<readonly string[] | undefined> {
    try {
      const names = [...new Set(await read(signal))];
      this.readError = undefined;
      return names;
    } catch (error) {
      if (signal.aborted) throw error;
      if (error instanceof PrWaitError && (error.code === 'command_failed' || error.code === 'query_timeout')) { this.readError = error; return undefined; }
      this.readError = undefined;
      return [];
    }
  }
}
