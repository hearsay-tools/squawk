import type { PreviewServerMessage } from '@hearsay-tools/squawk/plugin/contract';
import { downloadTarget, installCommand } from './chromium.ts';
import type { DownloadDemand } from './host-types.ts';

const PROGRESS_EVERY_MS = 250;

type Download = (opts: { signal: AbortSignal; onProgress(received: number, total: number): void }) => Promise<string>;
type Current<W> = { controller: AbortController; promise: Promise<string>; watchers: Map<W, DownloadDemand> };

/** The pane's state when no Chromium is found: the install command, and whether a download exists. */
export function chromiumMissingState(platform: string, arch: string, osRelease: () => string): PreviewServerMessage {
  return {
    t: 'state',
    stage: 'chromium-missing',
    installCommand: installCommand(platform, osRelease()),
    canDownload: downloadTarget(platform, arch) !== undefined,
  };
}

/** How one watcher's wait for the shared download ended; `latest` when no later join of it replaced this demand. */
export type DownloadOutcome = ({ ok: true } | { ok: false; aborted: boolean; error: unknown }) & { latest: boolean };

/**
 * One Chromium download at a time, shared by every pane that asked. Each watcher keeps the demand
 * it asked with; progress reaches only a watcher that `wanted` still accepts.
 */
export class SharedDownload<W> {
  private current: Current<W> | undefined;

  constructor(private readonly deps: {
    download: Download;
    wanted(watcher: W, demand: DownloadDemand): boolean;
    progress(watcher: W, received: number, total: number): void;
  }) {}

  /** Joins the running download, or starts one; `demand` is this watcher's. */
  async join(watcher: W, demand: DownloadDemand): Promise<DownloadOutcome> {
    const download = this.current ?? this.begin(watcher, demand);
    download.watchers.set(watcher, demand);
    try {
      await download.promise;
      return { ok: true, latest: download.watchers.get(watcher) === demand };
    } catch (error) {
      return { ok: false, aborted: download.controller.signal.aborted, error, latest: download.watchers.get(watcher) === demand };
    }
  }

  cancel(): void {
    this.current?.controller.abort();
  }

  forget(watcher: W): void {
    this.current?.watchers.delete(watcher);
  }

  /** `first` watches before the download starts, so no progress report is lost. */
  private begin(first: W, demand: DownloadDemand): Current<W> {
    const controller = new AbortController();
    const watchers = new Map<W, DownloadDemand>([[first, demand]]);
    let last = 0;
    const download: Current<W> = { controller, watchers, promise: Promise.resolve('') };
    this.current = download;
    download.promise = this.deps.download({
      signal: controller.signal,
      onProgress: (received, total) => {
        const now = Date.now();
        if (now - last < PROGRESS_EVERY_MS && received < total) return;
        last = now;
        for (const [watcher, wanted] of watchers) if (this.deps.wanted(watcher, wanted)) this.deps.progress(watcher, received, total);
      },
    });
    void download.promise.catch(() => {}).finally(() => {
      if (this.current === download) this.current = undefined;
    });
    return download;
  }
}
