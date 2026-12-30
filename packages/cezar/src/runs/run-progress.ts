/** At most one signal per run in this time. */
export const PROGRESS_INTERVAL_MS = 5_000;

export type RunProgressListener = (runId: string, at: string) => void;

/** What activity reads of it. */
export interface RunProgressSource {
  subscribe(listener: RunProgressListener): () => void;
}

/**
 * Says that a run's agent works while it has nothing to show (hearsay-tools/squawk#6148). It is live
 * only and carries only the time. The run lifecycle reports what the store wrote or sent, and plugins
 * read it; this signal has no write, event or sequence number, so it does not go there.
 */
export class RunProgress implements RunProgressSource {
  private readonly listeners = new Set<RunProgressListener>();
  /** When each run's last signal went out, oldest first. The monotonic clock keeps the limit when the
   *  wall clock changes. */
  private readonly sent = new Map<string, number>();

  subscribe(listener: RunProgressListener): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  /** The first signal goes out at once. One inside the interval is dropped, never delayed. */
  note(runId: string): void {
    const now = performance.now();
    for (const [id, last] of this.sent) {
      if (now - last < PROGRESS_INTERVAL_MS) break;
      this.sent.delete(id);
    }
    if (this.sent.has(runId)) return;
    this.sent.set(runId, now);
    const at = new Date().toISOString();
    for (const listener of [...this.listeners]) listener(runId, at);
  }
}
