/**
 * Multi-host task search fan-out (`GET /api/v1/hosts/runs-search`, spec § Architecture 5,
 * hearsay-tools/squawk#4541).
 *
 * Queries every connected saved host concurrently with one bounded per-host deadline, merges and
 * sorts matching rows stamped with `hostId`, and lists every saved host that did not answer with
 * its closed reason class (`not-connected`, `deadline`, `error`). Starts zero connection attempts.
 */
import type {
  HostEntry,
  HostRunIndexEntry,
  HostSearchUnanswered,
  HostState,
  HostTruncatedProject,
  HostsRunsSearchResponse,
} from '@open-mercato/cezar-contract/hosts';
import {
  runsSearchResponseSchema,
  type RunsSearchQuery,
} from '@open-mercato/cezar-contract/runs';
import type { Home } from '../../home/home.ts';
import {
  forwardToConnectedHost,
  readResponseTextBounded,
  type ConnectedHostRequestOptions,
} from './gateway.ts';
import { readHostsRegistry } from './registry.ts';
import type { HostRuntimeSnapshot } from './supervisor.ts';

/** Per-host deadline for `GET /api/v1/hosts/runs-search` (matches `HOST_PROJECTS_FETCH_TIMEOUT_MS`). */
export const HOST_RUNS_SEARCH_TIMEOUT_MS = 5_000;
export const HOST_RUNS_SEARCH_MAX_RESPONSE_BYTES = 16 * 1024 * 1024;

export interface HostSearchSupervisor {
  getState(hostId: string): HostRuntimeSnapshot | undefined;
  getTunnelPort?(hostId: string): number | undefined;
}

export type HostSearchFetcher = (
  localPort: number,
  upstreamPath: string,
  options: ConnectedHostRequestOptions,
) => Promise<Response>;

export interface SearchConnectedHostsDeps {
  home: Home;
  supervisorManager?: HostSearchSupervisor | undefined;
  requestSignal: AbortSignal;
  timeoutMs?: number | undefined;
  maxResponseBytes?: number | undefined;
  fetchHost?: HostSearchFetcher | undefined;
}

type SingleHostSearchResult =
  | {
      kind: 'ok';
      entry: HostEntry;
      runs: HostRunIndexEntry[];
      truncated: HostTruncatedProject[];
    }
  | {
      kind: 'unanswered';
      entry: HostEntry;
      unanswered: HostSearchUnanswered;
    };

function buildSearchUpstreamPath(query: RunsSearchQuery): string {
  const params = new URLSearchParams();
  params.set('q', query.q);
  if (query.limit !== undefined) params.set('limit', String(query.limit));
  return `/api/v1/workspace/runs-search?${params.toString()}`;
}

function sameEntryIdentity(saved: HostEntry, current: HostEntry | undefined): boolean {
  return current !== undefined
    && current.sshAlias === saved.sshAlias
    && current.port === saved.port
    && current.addedAt === saved.addedAt;
}

async function searchSingleHost(
  entry: HostEntry,
  upstreamPath: string,
  deps: {
    supervisorManager?: HostSearchSupervisor | undefined;
    requestSignal: AbortSignal;
    timeoutMs: number;
    maxResponseBytes: number;
    fetchHost: HostSearchFetcher;
  },
): Promise<SingleHostSearchResult> {
  const state: HostState = deps.supervisorManager?.getState(entry.id)?.state ?? 'unreachable';
  const tunnelPort = deps.supervisorManager?.getTunnelPort?.(entry.id);
  if (state !== 'connected' || tunnelPort === undefined) {
    return {
      kind: 'unanswered',
      entry,
      unanswered: { hostId: entry.id, label: entry.label, state, reason: 'not-connected' },
    };
  }

  const deadlineController = new AbortController();
  const combinedController = new AbortController();
  const abortCombined = (reason: unknown) => {
    if (!combinedController.signal.aborted) combinedController.abort(reason);
  };
  const onRequestAbort = () => abortCombined(deps.requestSignal.reason);
  if (deps.requestSignal.aborted) {
    abortCombined(deps.requestSignal.reason);
  } else {
    deps.requestSignal.addEventListener('abort', onRequestAbort, { once: true });
  }
  const timer = setTimeout(() => {
    deadlineController.abort(new DOMException('Host search deadline expired.', 'TimeoutError'));
    abortCombined(deadlineController.signal.reason);
  }, deps.timeoutMs);
  timer.unref();

  try {
    const res = await deps.fetchHost(tunnelPort, upstreamPath, {
      signal: combinedController.signal,
      headers: { accept: 'application/json' },
      readHeadersTimeoutMs: deps.timeoutMs,
    });
    if (deadlineController.signal.aborted) {
      await res.body?.cancel().catch(() => undefined);
      return unansweredResult(entry, deps.supervisorManager, state, 'deadline');
    }
    if (!res.ok) {
      await res.body?.cancel().catch(() => undefined);
      return unansweredResult(entry, deps.supervisorManager, state, 'error');
    }
    const text = await readResponseTextBounded(res, deps.maxResponseBytes);
    if (deadlineController.signal.aborted) {
      return unansweredResult(entry, deps.supervisorManager, state, 'deadline');
    }
    if (text === undefined) {
      return unansweredResult(entry, deps.supervisorManager, state, 'error');
    }
    let decoded: unknown;
    try {
      decoded = JSON.parse(text);
    } catch {
      return unansweredResult(entry, deps.supervisorManager, state, 'error');
    }
    const parsed = runsSearchResponseSchema.safeParse(decoded);
    if (!parsed.success) {
      return unansweredResult(entry, deps.supervisorManager, state, 'error');
    }
    return {
      kind: 'ok',
      entry,
      runs: parsed.data.runs.map((run) => ({ ...run, hostId: entry.id })),
      truncated: parsed.data.truncated.map((projectId) => ({ hostId: entry.id, projectId })),
    };
  } catch {
    const reason = deadlineController.signal.aborted ? 'deadline' : 'error';
    return unansweredResult(entry, deps.supervisorManager, state, reason);
  } finally {
    clearTimeout(timer);
    deps.requestSignal.removeEventListener('abort', onRequestAbort);
  }
}

function unansweredResult(
  entry: HostEntry,
  supervisorManager: HostSearchSupervisor | undefined,
  fallbackState: HostState,
  reason: 'deadline' | 'error',
): SingleHostSearchResult {
  const latestState = supervisorManager?.getState(entry.id)?.state ?? fallbackState;
  return {
    kind: 'unanswered',
    entry,
    unanswered: { hostId: entry.id, label: entry.label, state: latestState, reason },
  };
}

/** Query every connected saved host concurrently and merge the results. */
export async function searchConnectedHosts(
  query: RunsSearchQuery,
  deps: SearchConnectedHostsDeps,
): Promise<HostsRunsSearchResponse> {
  const loaded = readHostsRegistry(deps.home);
  if (loaded.hosts.length === 0) {
    return {
      runs: [],
      truncated: [],
      unanswered: [],
      ...(loaded.httpWarning !== undefined ? { warning: loaded.httpWarning } : {}),
    };
  }

  const upstreamPath = buildSearchUpstreamPath(query);
  const timeoutMs = deps.timeoutMs ?? HOST_RUNS_SEARCH_TIMEOUT_MS;
  const maxResponseBytes = deps.maxResponseBytes ?? HOST_RUNS_SEARCH_MAX_RESPONSE_BYTES;
  const fetchHost = deps.fetchHost ?? forwardToConnectedHost;

  const settled = await Promise.all(
    loaded.hosts.map((entry) =>
      searchSingleHost(entry, upstreamPath, {
        supervisorManager: deps.supervisorManager,
        requestSignal: deps.requestSignal,
        timeoutMs,
        maxResponseBytes,
        fetchHost,
      }),
    ),
  );

  // Recheck host membership once after all host reads settle so a host removed or replaced
  // during the search is omitted from the response.
  const currentById = new Map(readHostsRegistry(deps.home).hosts.map((entry) => [entry.id, entry]));
  const runs: HostRunIndexEntry[] = [];
  const truncated: HostTruncatedProject[] = [];
  const unanswered: HostSearchUnanswered[] = [];

  for (const outcome of settled) {
    if (!sameEntryIdentity(outcome.entry, currentById.get(outcome.entry.id))) continue;
    if (outcome.kind === 'ok') {
      runs.push(...outcome.runs);
      truncated.push(...outcome.truncated);
    } else {
      unanswered.push(outcome.unanswered);
    }
  }

  runs.sort((a, b) => b.createdAt.localeCompare(a.createdAt));

  return {
    runs,
    truncated,
    unanswered,
    ...(loaded.httpWarning !== undefined ? { warning: loaded.httpWarning } : {}),
  };
}
