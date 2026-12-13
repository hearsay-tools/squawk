import type { RunRecord } from './store.ts';
import { RunLifecycle, snapshotRun, type RunLifecycleHandlers } from './lifecycle.ts';

/** A lifecycle that counts its live subscriptions, so a test checks that each one is removed. */
export class CountedLifecycle extends RunLifecycle {
  subscriptions = 0;

  override subscribe(handlers: RunLifecycleHandlers): () => void {
    const off = super.subscribe(handlers);
    this.subscriptions++;
    let live = true;
    return () => {
      if (live) this.subscriptions--;
      live = false;
      off();
    };
  }

  /** Publish one write of `run` that changed nothing the test reads: `before` holds `run` itself. */
  changed(run: RunRecord): void {
    this.publish('run.updated', { run, before: snapshotRun(run) });
  }
}
