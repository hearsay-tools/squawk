/**
 * Incremental transcript facts for delivery and delegation reconciliation. Keep history
 * authoritative and sidecars rebuildable; avoid whole-transcript reads on hot paths.
 */
import { renameSync, rmSync, writeFileSync } from 'node:fs';
import type { RunEvent } from '@open-mercato/cezar-contract';
import { historyPaths, historyStat } from './history-file.ts';

export { emptyFacts, foldEvent, foldText, hasProjectionId, stampOf, PROSE_HUMAN_GATE, workerOutcomeKey, type PendingAskFacts, type ArchiveStamp, type TranscriptFacts } from './transcript-facts-fold.ts';
import { emptyFacts, foldEvent, sameStamp, stampOf, type ArchiveStamp, type TranscriptFacts } from './transcript-facts-fold.ts';
import { readFactsSidecar, type FactsLoadResult } from './transcript-facts-load.ts';
import { tempSidecarPath, type SidecarCommit } from './transcript-facts-sidecar.ts';

import { REFRESH_FACTS, TranscriptFactsQueue } from './transcript-facts-queue.ts';

interface Entry { facts: TranscriptFacts; written: number }

/**
 * Per-run facts sidecar, updated on append and validated by plain byte length or archive
 * identity. Rebuild unreadable or stale cache state from history.
 */
export class TranscriptFactsIndex {
  private readonly entries = new Map<string, Entry>();
  private readonly warnedWrite = new Set<string>();
  /** Entries whose indexed facts changed since their last write; written once per event-loop turn. */
  private readonly dirty = new Map<string, Entry>();
  private dirtyWrite: NodeJS.Immediate | undefined;
  private stopped = false;

  private readonly queue: TranscriptFactsQueue<Entry | undefined>;

  constructor(private readonly dataDir: string, private readonly readOnly = false) {
    this.queue = new TranscriptFactsQueue(
      dataDir,
      (id, loaded, sidecar) => this.accept(id, loaded, sidecar),
      (id) => this.peek(id) ? this.entries.get(id) : undefined,
      readOnly ? undefined : (id) => historyPaths(dataDir, id).facts,
    );
  }

  /** Read only an already-current entry or exact sidecar; never decode/fold history. */
  peek(runId: string): Readonly<TranscriptFacts> | undefined {
    const cached = this.entries.get(runId);
    if (cached && this.current(runId, cached.facts)) return cached.facts;
    const stored = readFactsSidecar(historyPaths(this.dataDir, runId).facts);
    if (stored && this.current(runId, stored)) {
      this.entries.set(runId, { facts: stored, written: stored.bytes });
      return stored;
    }
    // No transcript at all (a run that has not emitted yet) has empty facts and nothing to
    // decode — the answer `loadTranscriptFacts` gives, settled here with one stat. Sending it to
    // the worker cost a whole Worker boot per run (hearsay-tools/cezarion#1059).
    if (!this.hasTranscript(runId)) {
      const facts = emptyFacts();
      this.entries.set(runId, { facts, written: 0 });
      return facts;
    }
    return undefined;
  }

  /** True when the run has a plain or archived transcript, or when that cannot be told. */
  private hasTranscript(runId: string): boolean {
    try {
      const { plainSize, archive } = historyStat(this.dataDir, runId);
      return plainSize !== undefined || archive !== undefined;
    } catch {
      return true;
    }
  }

  /** Reuse the on-demand worker without prefetching runs or changing their priority. */
  batch(prepare: () => Promise<void>): Promise<void> {
    return this.queue.batch(prepare);
  }

  async ready(runId: string): Promise<Readonly<TranscriptFacts> | undefined> {
    if (this.stopped) throw new Error('Transcript facts index stopped');
    // An in-flight owner remains authoritative even if a sidecar appears meanwhile.
    if (!this.queue.has(runId)) {
      const facts = this.peek(runId);
      if (facts) return facts;
    }
    return (await this.queue.request(runId))?.facts;
  }

  /** Undefined only when the transcript exists but cannot be read; that answer is not cached. */
  get(runId: string): Readonly<TranscriptFacts> | undefined {
    return this.entry(runId)?.facts;
  }

  /** After `line` (of `lineBytes` bytes) was appended to the plain transcript. */
  append(runId: string, event: RunEvent, lineBytes: number): void {
    const cached = this.entries.get(runId);
    // A first load reads the transcript, which already holds this line. So does a reload when
    // the transcript is not exactly the cached bytes plus this line: another writer got there.
    if (!cached || historyStat(this.dataDir, runId).plainSize !== cached.facts.bytes + lineBytes) {
      this.entries.delete(runId);
      this.entry(runId);
      return;
    }
    delete cached.facts.archive;
    const changed = foldEvent(cached.facts, event);
    cached.facts.bytes += lineBytes;
    if (changed) this.markDirty(runId, cached);
  }

  /** One sidecar write per run per event-loop turn, not one per event: each write serializes every
   *  projection ID, so a burst of projections cost O(n^2) bytes (hearsay-tools/squawk#4682). A write
   *  lost to a crash leaves an older sidecar, and the next load folds the transcript tail after it. */
  private markDirty(runId: string, entry: Entry): void {
    this.dirty.set(runId, entry);
    this.dirtyWrite ??= setImmediate(() => {
      this.dirtyWrite = undefined;
      this.writeDirty();
    });
  }

  /** No caller waits on this turn's writes, so no error may escape them. A write that failed and
   *  left its temp file drops the entry, as `recordWrite` does: the next read rebuilds it. */
  private writeDirty(): void {
    for (const [runId, entry] of this.dirty) {
      if (this.entries.get(runId) !== entry) continue;
      try {
        this.persist(runId, entry);
      } catch (error) {
        this.entries.delete(runId);
        this.warnWrite(runId, (error as Error).message);
      }
    }
    this.dirty.clear();
  }

  /** The compressor archived `plain` as a `.br` with `stamp`. */
  adoptArchive(runId: string, plain: Buffer, stamp: ArchiveStamp): void {
    if (this.stopped) return;
    const entry = this.entries.get(runId);
    if (!entry || entry.facts.bytes !== plain.length) {
      this.entries.delete(runId);
      // The compressor callback runs on the parent loop. Keep an active job's ownership:
      // its old snapshot will fail validation and refresh from the newly committed archive.
      // Without an owner, queue the rebuild too; never decode/fold the compressor's buffer here.
      void this.queue.request(runId, false).catch(() => undefined);
      return;
    }
    entry.facts.archive = stamp;
    this.persist(runId, entry);
  }

  /** Persist every entry whose byte count moved since its last write. */
  flush(): void {
    this.cancelDirtyWrite();
    for (const [runId, entry] of this.entries) if (entry.written !== entry.facts.bytes) this.persist(runId, entry);
  }

  forget(runId: string): void {
    this.dirty.delete(runId);
    this.entries.delete(runId);
    this.queue.forget(runId);
  }

  /** Register all IDs without reading history; requested runs can overtake background work. */
  async warm(runIds: Iterable<string>): Promise<void> {
    if (this.stopped) return;
    await Promise.all([...new Set(runIds)].map((id) => this.queue.request(id, false)));
  }

  /** Stop warming (store close). */
  stop(): void {
    this.stopped = true;
    this.queue.stop();
    // The store's close flushes what is still dirty; a later turn must not write after it.
    this.cancelDirtyWrite();
  }

  private cancelDirtyWrite(): void {
    if (this.dirtyWrite) clearImmediate(this.dirtyWrite);
    this.dirtyWrite = undefined;
    this.dirty.clear();
  }

  private entry(runId: string): Entry | undefined {
    const cached = this.entries.get(runId);
    if (cached && this.current(runId, cached.facts)) return cached;
    // Another process may have written the transcript since: reload from the sidecar and tail.
    if (cached) this.entries.delete(runId);
    if (this.stopped) return undefined;
    return this.queue.join(runId);
  }

  /** `sidecar` is the worker's commit; without one, a load that needs a sidecar writes it here. */
  private accept(runId: string, loaded: FactsLoadResult | undefined, sidecar?: SidecarCommit): Entry | undefined | typeof REFRESH_FACTS {
    const newer = this.entries.get(runId);
    if (newer && this.current(runId, newer.facts)) return newer;
    if (!loaded) return undefined;
    if (!this.current(runId, loaded.facts)) return REFRESH_FACTS;
    const entry = { facts: loaded.facts, written: loaded.written };
    if (loaded.needsWrite && !this.recordWrite(runId, entry, sidecar)) return undefined;
    this.entries.set(runId, entry);
    return entry;
  }

  /** False when a failed write left a temp file behind: do not cache that entry. */
  private recordWrite(runId: string, entry: Entry, sidecar: SidecarCommit | undefined): boolean {
    if (!sidecar) {
      try { this.persist(runId, entry); } catch { return false; }
      return true;
    }
    if ('error' in sidecar) {
      this.warnWrite(runId, sidecar.error);
      return sidecar.cleaned;
    }
    if (sidecar.written) entry.written = entry.facts.bytes;
    return true;
  }

  /** A cache hit costs one stat (two once archived): the run may have changed hands (a second
   *  process on the project, an adopted family) since these facts were cached. */
  private current(runId: string, facts: TranscriptFacts): boolean {
    try {
      const { plainSize, archive } = historyStat(this.dataDir, runId);
      if (plainSize !== undefined) return plainSize === facts.bytes;
      if (archive) return sameStamp(facts.archive, stampOf(archive));
      return facts.bytes === 0;
    } catch {
      return false;
    }
  }

  private persist(runId: string, entry: Entry): void {
    if (this.dirty.get(runId) === entry) this.dirty.delete(runId);
    if (this.readOnly) { entry.written = entry.facts.bytes; return; }
    // A worker load of this run must not rename its older snapshot over this write.
    this.queue.revoke(runId);
    const path = historyPaths(this.dataDir, runId).facts;
    const tmp = tempSidecarPath(path);
    try {
      writeFileSync(tmp, JSON.stringify(entry.facts), { mode: 0o600 });
      renameSync(tmp, path);
      entry.written = entry.facts.bytes;
    } catch (error) {
      rmSync(tmp, { force: true });
      this.warnWrite(runId, (error as Error).message);
    }
  }

  private warnWrite(runId: string, message: string): void {
    if (this.warnedWrite.has(runId)) return;
    this.warnedWrite.add(runId);
    console.warn(`[hsq] could not save transcript facts for ${runId}: ${message}`);
  }
}
