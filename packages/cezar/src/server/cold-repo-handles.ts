import { configuredRepoHandle, hostedRepoHandle, isCurrentProjectForge, projectForgeKey, type ProjectForgeResolver } from './project-forge.ts';
import { REPOSITORY_NOT_READ } from '../runs/run-references.ts';
import type { RepoHandle } from '../runs/store.ts';

const MAX_ACTIVE = 4;
const LOOKUP_TIMEOUT_MS = 5_000;
const RETRY_AFTER_MS = 60_000;
const REMOTE_WAIT_MS = 1_000;

type Entry = {
  /** Undefined until the remote is read; null when no forge can confirm the project's name. */
  handle?: RepoHandle | null;
  retryAt: number;
  pending: boolean;
  /** Ends when the remote was read, or could not be. */
  remoteRead: Promise<void>;
  controller?: AbortController | undefined;
};

/**
 * Demand-driven, bounded repository-handle discovery for cold projects. Reads must not construct
 * project contexts or start recovery.
 */
export class ColdRepoHandles {
  private readonly entries = new Map<string, Entry>();
  private readonly queue = new Map<string, Entry>();
  private active = 0;

  constructor(private readonly projectForge: ProjectForgeResolver) {}

  retainRoots(roots: ReadonlySet<string>): void {
    for (const [root, entry] of this.entries) {
      if (roots.has(root)) continue;
      this.entries.delete(root);
      this.queue.delete(root);
      entry.controller?.abort();
    }
  }

  /** The names known now, as a live store has them: the remote's own until the forge confirms them. */
  get(root: string): RepoHandle | null {
    let entry = this.entries.get(root);
    if (!entry) {
      const created: Entry = { retryAt: 0, pending: false, remoteRead: Promise.resolve() };
      created.remoteRead = this.readRemote(root, created);
      this.entries.set(root, created);
      entry = created;
    }
    if ((!entry.handle || entry.handle.unconfirmed) && !entry.pending && Date.now() >= entry.retryAt) {
      entry.pending = true;
      this.queue.set(root, entry);
      this.drain();
    }
    return entry.handle === undefined ? REPOSITORY_NOT_READ : entry.handle;
  }

  /** Wait until the remotes of `roots` are read, a local Git read, but at most a second. */
  async readRemotes(roots: readonly string[]): Promise<void> {
    for (const root of roots) this.get(root);
    if (!roots.some((root) => this.entries.get(root)?.handle === undefined)) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<void>((resolve) => { timer = setTimeout(resolve, REMOTE_WAIT_MS); });
    await Promise.race([Promise.all(roots.map((root) => this.entries.get(root)?.remoteRead)), late]);
    clearTimeout(timer);
  }

  private async readRemote(root: string, entry: Entry): Promise<void> {
    try {
      const projectForge = await this.projectForge(root);
      if (entry.handle === undefined) entry.handle = projectForge?.client.resolveRepository ? configuredRepoHandle(projectForge) : null;
    } catch {
      // The lookup retries.
    }
  }

  private drain(): void {
    while (this.active < MAX_ACTIVE) {
      const next = this.queue.entries().next().value;
      if (!next) return;
      const [root, entry] = next;
      this.queue.delete(root);
      this.active++;
      void this.discover(root, entry);
    }
  }

  /** The forge's repository of a root; null when no forge serves it or the forge cannot say. */
  private async resolveRepository(root: string, entry: Entry, signal: AbortSignal): Promise<RepoHandle | null> {
    const projectForge = await this.projectForge(root);
    if (signal.aborted) return null;
    const resolve = projectForge?.client.resolveRepository;
    entry.handle = projectForge && resolve ? configuredRepoHandle(projectForge) : null;
    if (!projectForge || !resolve) return null;
    const key = projectForgeKey(projectForge);
    const handle = await resolve.call(projectForge.client, signal);
    return handle && await isCurrentProjectForge(this.projectForge, root, key) ? hostedRepoHandle(projectForge, handle) : null;
  }

  private async discover(root: string, entry: Entry): Promise<void> {
    const controller = new AbortController();
    entry.controller = controller;
    const timer = setTimeout(() => controller.abort(), LOOKUP_TIMEOUT_MS);
    timer.unref();
    let onAbort = () => {};
    // Even a lookup that settles late cannot hold the queue or adopt a stale identity. The
    // resolver passes the signal to execFile too, so the underlying gh process is terminated.
    const aborted = new Promise<null>((resolve) => {
      onAbort = () => resolve(null);
      controller.signal.addEventListener('abort', onAbort, { once: true });
    });
    try {
      const handle = await Promise.race([this.resolveRepository(root, entry, controller.signal), aborted]);
      if (!controller.signal.aborted && this.entries.get(root) === entry && handle) {
        entry.handle = handle;
      }
    } catch {
      // Unknown identity leaves every reference untouched; a later request can retry.
    } finally {
      clearTimeout(timer);
      controller.signal.removeEventListener('abort', onAbort);
      entry.controller = undefined;
      entry.pending = false;
      entry.retryAt = Date.now() + RETRY_AFTER_MS;
      this.active--;
      this.drain();
    }
  }
}
