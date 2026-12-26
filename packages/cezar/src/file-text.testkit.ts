import { readFileSync, watch } from 'node:fs';
import { dirname } from 'node:path';

/**
 * Resolves once the file at `path` holds `text`: read now, then after each change its directory
 * reports. A fixture process that logs a line to a file is the writer, and its write is the signal,
 * so the test reads no clock. The file may not exist yet; its directory must. The test's own
 * timeout is the hang guard: a writer that never writes fails the test there.
 */
export function fileIncludes(path: string, text: string, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(signal.reason ?? new Error('aborted')); return; }
    const holds = (): boolean => {
      try { return readFileSync(path, 'utf8').includes(text); } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
        throw error;
      }
    };
    const onAbort = (): void => { settle(signal!.reason ?? new Error('aborted')); };
    const settle = (error?: unknown): void => {
      watcher.close();
      signal?.removeEventListener('abort', onAbort);
      if (error === undefined) resolve(); else reject(error);
    };
    const check = (): void => {
      try { if (holds()) settle(); } catch (error) { settle(error); }
    };
    // Watch before the first read: a write between the read and the watch would go unseen.
    const watcher = watch(dirname(path), check);
    watcher.on('error', settle);
    signal?.addEventListener('abort', onAbort, { once: true });
    check();
  });
}
