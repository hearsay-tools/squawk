import type { RunRepoHandle } from './ports.ts';
import type { RepoHandle } from './store.ts';

/** What a forge answers when asked which repository a root is. */
export type RepoDiscovery =
  | { status: 'resolved'; handle: RepoHandle }
  | { status: 'unknown' }
  | { status: 'retryable' }
  | { status: 'cancelled' };
/** The forge client for one repository root, as far as this module uses it: the caller picks the
 *  forge. `remote`: the configured remote's own name, which no forge confirmed. Null, or a client
 *  without discovery, answers `unknown`. */
export type ResolveRepoForge = (repoRoot: string) => Promise<{ remote?: RepoHandle; discoverRepository?(signal?: AbortSignal): Promise<RepoDiscovery> } | null>;

const RETRY_DELAYS_MS = [1_000, 5_000] as const;

/**
 * Discover a live store's repository in the background, with at most two retries (#102).
 * Both project contexts and headless runs own an abort signal: shutdown cancels a pending
 * timer or gh process, and late results cannot repair a store whose ownership has ended.
 * The remote's own name counts from the first answer about it (hearsay-tools/squawk#6283): when
 * the forge cannot confirm it, it stays the only name. A project no forge can name is unscoped.
 * Successful discovery uses setRepoHandle's existing repair and reference-ownership rules.
 */
export function armRepoHandle(store: RunRepoHandle, repoRoot: string, resolveForge: ResolveRepoForge, signal?: AbortSignal): void {
  if (signal?.aborted) return;
  store.expectRepoHandle();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let retries = 0;
  const finish = () => {
    if (timer) clearTimeout(timer);
    timer = undefined;
    signal?.removeEventListener('abort', finish);
  };
  signal?.addEventListener('abort', finish, { once: true });
  const discover = async (startedAt: number): Promise<RepoDiscovery> => {
    const client = await resolveForge(repoRoot);
    if (signal?.aborted) return { status: 'cancelled' };
    if (client?.remote) store.setRepoHandle(client.remote, startedAt);
    const result = await client?.discoverRepository?.(signal) ?? { status: 'unknown' as const };
    if (result.status === 'unknown' && !client?.remote && !signal?.aborted) store.setRepoHandle(null, startedAt);
    return result;
  };

  const attempt = async () => {
    timer = undefined;
    if (signal?.aborted) return;
    // A future unexpected rejection must not become an unhandled boot failure either.
    const startedAt = Date.now();
    const result = await discover(startedAt).catch(() => ({ status: 'retryable' as const }));
    if (signal?.aborted) return;
    if (result.status === 'resolved' || result.status === 'unknown') {
      finish();
      if (result.status === 'resolved') store.setRepoHandle(result.handle, startedAt);
      return;
    }
    const delay = RETRY_DELAYS_MS[retries++];
    if (result.status === 'cancelled' || delay === undefined) {
      finish();
      return;
    }
    timer = setTimeout(() => { void attempt().catch(finish); }, delay);
    timer.unref();
  };
  void attempt().catch(finish);
}
