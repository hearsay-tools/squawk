import { assertProjectWritable } from '../project-fence.ts';
import type { RunCodes } from './ports.ts';
import type { RunColdReadsTopic } from './run-cold-reads.ts';
import type { RunDatabase } from './run-database.ts';
import type { RunRecord } from './run-decode.ts';

export class RunCodesTopic implements RunCodes {
  constructor(private readonly dataDir: string, private readonly db: () => RunDatabase | null,
    private readonly held: ReadonlyMap<string, RunRecord>, private readonly rows: RunColdReadsTopic) {}

  squawkCode(id: string): string | undefined {
    return this.rows.hasRun(id) ? this.db()?.squawkCode(id) : undefined;
  }

  // A new root may not have reached disk yet. Conversely, an optimistic delete immediately
  // hides its still-persisted row, and a crash before the first save leaves only a reservation.
  private owner(code: string) {
    const owner = this.db()?.codeOwner(code);
    return owner && this.rows.hasRun(owner.id) ? owner : undefined;
  }

  resolveSquawkCode(code: string): string | undefined { return this.owner(code)?.id; }
  squawkCodeAssignedAt(code: string): string | undefined { return this.db()?.codeAssignedAt(code); }

  ensureSquawkCode(id: string): string {
    const db = this.db();
    if (!db || !this.rows.hasRun(id)) throw new Error(`Unknown run: ${id}`);
    assertProjectWritable(this.dataDir);
    const assigned = db.ensureCodes(id);
    for (const [runId, code] of assigned) {
      this.rows.coldReads.forget(runId);
      const held = this.held.get(runId);
      if (held) held.squawkCode = code;
    }
    return assigned.get(id)!;
  }
}
