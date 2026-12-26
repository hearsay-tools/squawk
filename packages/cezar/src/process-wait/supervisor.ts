import { watch, type FSWatcher } from 'node:fs';
import { basename, dirname } from 'node:path';
import { jobNameFromExitFile } from './job-exit-file.ts';
import type { ProcessWaitResult } from '@open-mercato/cezar-contract';
import { recordedProcessLive } from '../core/process-stat.ts';
import { readExitCode, type ExitFileRoots } from './exit-file.ts';

/**
 * Watches a background command for a process wait (hearsay-tools/cezarion#1446). Shaped like
 * `CiWatcherSupervisor`: `watch` settles once with the first outcome, and an aborted watch never
 * settles. Node has no pidfd and the command is not Squawk's child, so it polls: the exit file
 * first (a finished command's code wins even if its PID was since reused), then the process
 * incarnation, with the exit file read again after an exit, then the deadline.
 */
export const PROCESS_POLL_MS = 5_000;
const DIAGNOSTIC_MAX = 512;

export type ProcessWatchRequest = { pid: number; startToken?: string | undefined; exitFile?: string; deadline: string; roots: ExitFileRoots };

/** One check, or undefined while the process still runs before its deadline. Never throws. */
export function probeProcessWait(request: ProcessWatchRequest, now: number): ProcessWaitResult | undefined {
  const observedAt = new Date(now).toISOString();
  try {
    const fromExitFile = () => {
      const read = request.exitFile === undefined ? { present: false as const } : readExitCode(request.exitFile, request.roots, request.pid);
      return read.present ? { outcome: 'exit_file' as const, observedAt, ...(read.exitCode === undefined ? { exitFileNote: 'not-an-exit-code' as const } : { exitCode: read.exitCode }) } : undefined;
    };
    const written = fromExitFile();
    if (written) return written;
    // A command writes its exit file just before it ends: read it once more after the exit.
    if (!recordedProcessLive({ pid: request.pid, ...(request.startToken === undefined ? {} : { startToken: request.startToken }) })) return fromExitFile() ?? { outcome: 'exited', observedAt };
    if (now >= Date.parse(request.deadline)) return { outcome: 'deadline', observedAt };
    return undefined;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { outcome: 'error', observedAt, diagnostic: message.slice(0, DIAGNOSTIC_MAX) };
  }
}

// Jobs rename a complete exit file into place. A directory event is only a hint: the normal
// probe still checks confinement and the contents. A missed event never delays the next poll.
function watchJobExit({ exitFile, pid }: ProcessWatchRequest, probe: () => void): FSWatcher | undefined {
  if (!exitFile || !jobNameFromExitFile(exitFile, pid)) return undefined;
  const file = basename(exitFile);
  try {
    const watcher = watch(dirname(exitFile), { persistent: false }, (event, name) => {
      if (event === 'rename' && name === file) probe();
    });
    watcher.on('error', () => watcher.close());
    return watcher;
  } catch { return undefined; } // Unsupported filesystem or no watch slots: keep polling.
}

export class ProcessWaitSupervisor {
  private readonly pollMs: number;
  private readonly now: () => number;
  private readonly watches = new Set<AbortController>();

  constructor(options: { pollMs?: number; now?: () => number } = {}) {
    this.pollMs = options.pollMs ?? PROCESS_POLL_MS;
    this.now = options.now ?? Date.now;
  }

  watch(request: ProcessWatchRequest, signal: AbortSignal): Promise<ProcessWaitResult> {
    return new Promise(resolve => {
      if (signal.aborted) return;
      const local = new AbortController();
      this.watches.add(local);
      const stopped = AbortSignal.any([signal, local.signal]);
      let timer: NodeJS.Timeout | undefined;
      let watcher: FSWatcher | undefined;
      const stop = () => {
        clearTimeout(timer);
        watcher?.close();
        stopped.removeEventListener('abort', stop);
        this.watches.delete(local);
      };
      stopped.addEventListener('abort', stop, { once: true });
      const probe = (now: number) => {
        if (!this.watches.has(local)) return true;
        const result = probeProcessWait(request, now);
        if (!result) return false;
        stop();
        resolve(result);
        return true;
      };
      const tick = () => {
        const now = this.now();
        if (probe(now)) return;
        // The deadline is honoured on time, not up to one poll late.
        timer = setTimeout(tick, Math.max(0, Math.min(this.pollMs, Date.parse(request.deadline) - now)));
        timer.unref?.();
      };
      // Subscribe before the first probe so a rename cannot fall between them.
      watcher = watchJobExit(request, () => probe(this.now()));
      tick();
    });
  }

  close(): void {
    for (const watch of this.watches) watch.abort();
    this.watches.clear();
  }
}
