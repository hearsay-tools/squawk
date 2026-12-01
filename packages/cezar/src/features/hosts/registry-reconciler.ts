/**
 * Single owner for synchronizing `<config>/hosts.json` changes made outside this process (for
 * example `hsq host add|update|remove` from the CLI while `hsq serve` is running) into both the
 * host supervisor manager and the in-memory host task index (`hearsay-tools/squawk#4541`).
 *
 * - Watches `<config>` via a best-effort non-persistent `fs.watch` (debounced 50 ms) when the
 *   directory exists, backed by a bounded `HOST_REGISTRY_SYNC_INTERVAL_MS` (2 s) `statSync` check
 *   that catches newly created config directories and dropped watcher events on every OS.
 * - Zero-host rule: when `<config>/hosts.json` is absent, each 2 s check performs a single
 *   `statSync` returning `ENOENT` (~5 µs), reads zero files, creates zero supervisors/readers,
 *   and emits zero workspace events.
 */
import { existsSync, statSync, watch, type FSWatcher } from 'node:fs';
import { dirname } from 'node:path';
import type { ServerPluginContext } from '../../core/server-hook-registry.ts';
import type { Home } from '../../home/home.ts';
import { getHostRunsIndexManager } from './runs-index.ts';
import { getHostSupervisorManager } from './supervisor.ts';

/** Bounded interval for detecting external `<config>/hosts.json` changes without HTTP polls. */
export const HOST_REGISTRY_SYNC_INTERVAL_MS = 2_000;
const HOST_REGISTRY_WATCH_DEBOUNCE_MS = 50;

export interface HostRegistryReconcileTarget {
  reconcile(): void;
}

export interface HostRegistryReconcilerOptions {
  intervalMs?: number | undefined;
  watchDebounceMs?: number | undefined;
  enableWatch?: boolean | undefined;
}

function hostsFileSignature(path: string): string {
  try {
    const st = statSync(path, { bigint: true });
    return `${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return 'absent';
    return `err:${code ?? 'unknown'}`;
  }
}

export class HostRegistryReconciler {
  private readonly home: Home;
  private readonly supervisor: HostRegistryReconcileTarget;
  private readonly runsIndex: HostRegistryReconcileTarget;
  private readonly intervalMs: number;
  private readonly watchDebounceMs: number;
  private readonly enableWatch: boolean;

  private running = false;
  private signatureCaptured = false;
  private lastSignature = 'absent';
  private pollTimer: ReturnType<typeof setInterval> | undefined;
  private debounceTimer: ReturnType<typeof setTimeout> | undefined;
  private watcher: FSWatcher | undefined;

  constructor(
    home: Home,
    supervisor: HostRegistryReconcileTarget,
    runsIndex: HostRegistryReconcileTarget,
    options: HostRegistryReconcilerOptions = {},
  ) {
    this.home = home;
    this.supervisor = supervisor;
    this.runsIndex = runsIndex;
    this.intervalMs = options.intervalMs ?? HOST_REGISTRY_SYNC_INTERVAL_MS;
    this.watchDebounceMs = options.watchDebounceMs ?? HOST_REGISTRY_WATCH_DEBOUNCE_MS;
    this.enableWatch = options.enableWatch ?? true;
  }

  /** Capture `<config>/hosts.json` metadata before startup reads so mid-startup writes trigger a sync. */
  captureSignature(): void {
    this.lastSignature = hostsFileSignature(this.home.hosts);
    this.signatureCaptured = true;
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    if (!this.signatureCaptured) {
      this.captureSignature();
    }
    this.tryAttachWatcher();
    this.syncIfChanged();
    if (this.intervalMs > 0) {
      this.pollTimer = setInterval(() => {
        this.checkForExternalChange();
      }, this.intervalMs);
      this.pollTimer.unref();
    }
  }

  stop(): void {
    this.running = false;
    this.signatureCaptured = false;
    if (this.pollTimer !== undefined) {
      clearInterval(this.pollTimer);
      this.pollTimer = undefined;
    }
    if (this.debounceTimer !== undefined) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = undefined;
    }
    if (this.watcher) {
      try { this.watcher.close(); } catch { /* already closed */ }
      this.watcher = undefined;
    }
  }

  /** Synchronize supervisors and index tracking immediately (used by HTTP routes and watcher). */
  reconcileNow(): void {
    this.lastSignature = hostsFileSignature(this.home.hosts);
    this.supervisor.reconcile();
    this.runsIndex.reconcile();
    if (this.running && !this.watcher) {
      this.tryAttachWatcher();
    }
  }

  /** Reconcile only when `<config>/hosts.json` metadata changed since the last sync (fast path for read routes). */
  syncIfChanged(): boolean {
    if (this.running && !this.watcher) this.tryAttachWatcher();
    const current = hostsFileSignature(this.home.hosts);
    if (current === this.lastSignature) return false;
    this.lastSignature = current;
    this.supervisor.reconcile();
    this.runsIndex.reconcile();
    return true;
  }

  /** Inspect `<config>/hosts.json` metadata while running and reconcile when the file changed on disk. */
  checkForExternalChange(): boolean {
    if (!this.running) return false;
    return this.syncIfChanged();
  }

  private tryAttachWatcher(): void {
    if (!this.enableWatch || this.watcher) return;
    const dir = dirname(this.home.hosts);
    if (!existsSync(dir)) return;
    try {
      const watcher = watch(dir, { persistent: false }, (_eventType, filename) => {
        if (!this.running) return;
        if (filename && typeof filename === 'string' && !filename.startsWith('hosts.json')) return;
        this.scheduleDebouncedCheck();
      });
      watcher.on('error', () => {
        try { watcher.close(); } catch { /* already closed */ }
        if (this.watcher === watcher) this.watcher = undefined;
      });
      this.watcher = watcher;
    } catch {
      // Directory unreadable or platform lacks fs.watch; the bounded stat interval covers it.
    }
  }

  private scheduleDebouncedCheck(): void {
    if (this.debounceTimer !== undefined) return;
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = undefined;
      this.checkForExternalChange();
    }, this.watchDebounceMs);
    this.debounceTimer.unref();
  }
}

const reconcilersByServer = new WeakMap<ServerPluginContext, HostRegistryReconciler>();

/** Return the single `HostRegistryReconciler` owned by a `ServerPluginContext`. */
export function getHostRegistryReconciler(
  context: ServerPluginContext,
  options?: HostRegistryReconcilerOptions,
): HostRegistryReconciler {
  let reconciler = reconcilersByServer.get(context);
  if (!reconciler) {
    reconciler = new HostRegistryReconciler(
      context.home,
      getHostSupervisorManager(context),
      getHostRunsIndexManager(context),
      options,
    );
    reconcilersByServer.set(context, reconciler);
  }
  return reconciler;
}
