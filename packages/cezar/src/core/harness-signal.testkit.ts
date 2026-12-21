import { watch } from 'node:fs';
import { clearTimeout as nodeClearTimeout, setTimeout as nodeSetTimeout } from 'node:timers';

// Kept by value: fake timers replace the node:timers exports too (`syncBuiltinESMExports`
// republishes them), and a hang guard keeps real time.
const realSetTimeout = nodeSetTimeout;
const realClearTimeout = nodeClearTimeout;

/** A wait on fixture state that the run store does not publish: a spy, a mock's process, a file. */
export interface HarnessSignal {
  /** Check every open wait again. Call it from the place that records the change. */
  wake(): void;
  /** Resolves once `ready` holds: checked now and on each `wake`. Rejects when `ready` throws. */
  until(ready: () => boolean, what?: string, ms?: number): Promise<void>;
  /** Wake on each entry written, renamed or removed in `dir`; the returned function stops it. */
  watch(dir: string): () => void;
}

/** One signal for the waits of one cell: the code that changes the state calls `wake`. */
export function harnessSignal(): HarnessSignal {
  const checks = new Set<() => void>();
  const wake = () => { for (const check of [...checks]) check(); };
  return {
    wake,
    until(ready, what = `${ready}`, ms = 10_000) {
      return new Promise((resolve, reject) => {
        const end = () => { checks.delete(check); realClearTimeout(guard); };
        const check = () => {
          try { if (ready()) { end(); resolve(); } } catch (error) { end(); reject(error); }
        };
        checks.add(check);
        // bound: a hang guard only; each `wake` from the recording site checks the condition first.
        const guard = realSetTimeout(() => { end(); reject(new Error(`condition not met in ${ms} ms: ${what}`)); }, ms);
        check();
      });
    },
    watch(dir) {
      const watcher = watch(dir, wake);
      return () => watcher.close();
    },
  };
}
