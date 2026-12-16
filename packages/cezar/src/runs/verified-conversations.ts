import { createHash } from 'node:crypto';
import { runDataDir } from '../legacy-runs.ts';
import { join } from 'node:path';
import { z } from 'zod';
import { projectWriteRefused } from '../project-fence.ts';
import { recoveryHistoryStamp, fileStamp } from './history-file.ts';
import type { QueriesState } from './run-queries.ts';
import { isLiveRecord } from './run-row.ts';
import type { RunRecord } from './store.ts';

// Disposable evidence only. Bump when a pass gains a new repair or dependency.
const KEY = 'conversation-recovery-v1';

/** A startup-local view of the last clean passes. A stale writer can only cost another pass:
 * every hit checks the full member list, current revisions and file identities again. */
export class VerifiedConversations {
  private readonly saved = new Map<string, string>();
  private readonly next = new Map<string, string>();

  constructor(private readonly state: QueriesState, private readonly familyIds: (root: string) => string[]) {
    try {
      const entries = z.record(z.string(), z.string()).parse(JSON.parse(state.db()?.getMeta(KEY) ?? '{}'));
      for (const [id, stamp] of Object.entries(entries)) this.saved.set(id, stamp);
    } catch { /* Missing or damaged evidence means a full pass. */ }
  }

  private stamp(ids: readonly string[]): string | undefined {
    try {
      const hash = createHash('sha256');
      for (const id of ids) {
        if (this.state.held.has(id) || this.state.deleted.has(id) || this.state.unreadable.has(id)) return undefined;
        const revision = this.state.db()?.revisionOf(id);
        if (revision === undefined) return undefined;
        const history = recoveryHistoryStamp(this.state.dataDir, id);
        if (!history) return undefined;
        const execution = fileStamp(join(runDataDir(this.state.dataDir, id), 'runs', `${id}.execution.json`));
        hash.update(JSON.stringify([id, revision, history, execution]));
      }
      return hash.digest('hex');
    } catch { return undefined; }
  }

  skip(root: string, active: (id: string) => boolean): boolean {
    const saved = this.saved.get(root);
    if (!saved) return false;
    const ids = this.familyIds(root);
    if (ids.some(active) || this.stamp(ids) !== saved) return false;
    this.next.set(root, saved);
    return true;
  }

  /** Take both snapshots in the synchronous turn, after readiness. A repair that writes files
   * or rows needs one clean pass before we can skip it. Never stamp a partial decode. */
  begin(root: string): (family: readonly RunRecord[]) => void {
    const ids = this.familyIds(root);
    const before = this.stamp(ids);
    return family => {
      if (!before || family.length !== ids.length) return;
      if (family.some(run => isLiveRecord(run) || !['done', 'failed', 'cancelled'].includes(run.status))) return;
      if (before === this.stamp(this.familyIds(root))) this.next.set(root, before);
    };
  }

  flush(): void {
    if (this.saved.size === this.next.size && [...this.next].every(([id, value]) => this.saved.get(id) === value)) return;
    if (projectWriteRefused(this.state.dataDir)) return;
    try { this.state.db()?.transaction({ upserts: [], deletes: [], meta: { [KEY]: JSON.stringify(Object.fromEntries(this.next)) } }); }
    catch { /* Busy or read-only: repeat the pass next startup. */ }
  }
}
