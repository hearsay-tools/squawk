import { PrWaitError, type ForgeCheck } from '../../core/forge-pr-wait.ts';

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
   * Records which required names `rows` do not show yet, after the one successful `read` of the
   * names. A name counts as shown only on a row the forge marks required: a rule can require one
   * app's check, and another app's check of that name stays optional. A transient read failure
   * leaves the names unknown and is retried at the next call; any other failure counts as no
   * required check.
   */
  async observe(rows: readonly ForgeCheck[], read: (signal: AbortSignal) => Promise<string[]>, signal: AbortSignal): Promise<void> {
    const names = this.names ??= await this.load(read, signal);
    if (names) this.missing = names.filter(name => !rows.some(row => row.required && row.name === name));
  }

  /** The required names once read and not empty; undefined while they are unknown or the base requires none. */
  knownNames(): readonly string[] | undefined {
    return this.names?.length ? this.names : undefined;
  }

  /** True while a required check is missing or the names are still unknown: `passed` and `skipped` may not settle. */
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
