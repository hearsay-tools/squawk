// Shared testkit for multi-host task index and search unit & integration tests (hearsay-tools/squawk#4541).
import { mkdirSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { HostEntry, HostState } from '@open-mercato/cezar-contract/hosts';
import type { RunIndexEntry, RunSummary } from '@open-mercato/cezar-contract/runs';
import type { RunsIndexResponse } from '@open-mercato/cezar-contract/workspace-events';
import type {
  ServerWorkspaceEventsPort,
  ServerWorkspaceSummaryFeedPort,
} from '../../core/server-hook-registry.ts';
import type { Home } from '../../home/home.ts';
import { projectPaths } from '../../project-paths.ts';
import { RunStore } from '../../runs/store.ts';
import { createApp } from '../../server/server.ts';
import type { RunManager } from '../../workflows/run.ts';
import type { ConnectedHostRequestOptions } from './gateway.ts';
import { createHostsHttpRoute, type HostsHttpRouteOptions } from './index.ts';
import { addHost, getHostById, readHostsRegistry } from './registry.ts';
import { HostRegistryReconciler } from './registry-reconciler.ts';
import type { HostRoutesSupervisor } from './routes.ts';
import { HostRunsIndexManager, type HostIndexFetcher, type HostIndexSupervisor } from './runs-index.ts';
import {
  hostEntryFingerprint,
  type HostRuntimeSnapshot,
  type HostStateChangeEvent,
  type HostStateChangeListener,
} from './supervisor.ts';

export function makeRunSummary(overrides: Partial<RunSummary> = {}): RunSummary {
  const id = overrides.id ?? 'run-1';
  return {
    id,
    title: overrides.title ?? `Task ${id}`,
    status: overrides.status ?? 'running',
    createdAt: overrides.createdAt ?? '2026-12-01T00:00:00.000Z',
    archived: overrides.archived ?? false,
    workflow: overrides.workflow ?? 'quick-task',
    workflowLabel: overrides.workflowLabel ?? 'quick-task',
    tokensUsed: overrides.tokensUsed ?? 100,
    ...overrides,
  };
}

export function makeRunIndexEntry(
  projectId: string,
  overrides: Partial<RunSummary> = {},
): RunIndexEntry {
  return { projectId, ...makeRunSummary(overrides) };
}

export function makeRunsIndexSnapshot(
  overrides: Partial<RunsIndexResponse> = {},
): RunsIndexResponse {
  return {
    runs: overrides.runs ?? [],
    referenceStatuses: overrides.referenceStatuses ?? {},
    perProjectLimit: overrides.perProjectLimit ?? 200,
    truncated: overrides.truncated ?? [],
    generation: overrides.generation ?? 'gen-1',
    eventSeq: overrides.eventSeq ?? 0,
  };
}

export class FakeReactiveSupervisor implements HostIndexSupervisor, HostRoutesSupervisor {
  private readonly snapshots = new Map<string, HostRuntimeSnapshot>();
  private readonly fingerprints = new Map<string, string>();
  private readonly listeners = new Set<HostStateChangeListener>();
  private readonly home: Home | undefined;
  readonly ensureCalls: string[] = [];

  constructor(home?: Home) {
    this.home = home;
  }

  onStateChange(listener: HostStateChangeListener): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  listenerCount(): number {
    return this.listeners.size;
  }

  getState(hostId: string): HostRuntimeSnapshot | undefined {
    return this.snapshots.get(hostId);
  }

  getTunnelPort(hostId: string): number | undefined {
    const snap = this.snapshots.get(hostId);
    return snap?.state === 'connected' ? snap.localPort : undefined;
  }

  getTrackedFingerprint(hostId: string): string | undefined {
    return this.fingerprints.get(hostId);
  }

  trackEntry(entry: HostEntry): void {
    this.fingerprints.set(entry.id, hostEntryFingerprint(entry));
  }

  clearHost(hostId: string): void {
    this.snapshots.delete(hostId);
    this.fingerprints.delete(hostId);
  }

  reconcile(): void {
    // No-op default for tests that override reconcile behavior per fixture.
  }

  setState(
    hostId: string,
    state: HostState,
    options: { localPort?: number | undefined; previousState?: HostState | undefined; reason?: string | undefined; silent?: boolean | undefined } = {},
  ): void {
    if (!this.fingerprints.has(hostId) && this.home) {
      const entry = getHostById(this.home, hostId).host;
      if (entry) this.fingerprints.set(hostId, hostEntryFingerprint(entry));
    }
    const prev = this.snapshots.get(hostId);
    const updatedAt = '2026-12-01T00:00:00.000Z';
    const next: HostRuntimeSnapshot = {
      hostId,
      state,
      ...(options.previousState !== undefined ? { previousState: options.previousState } : {}),
      ...(options.reason !== undefined ? { reason: options.reason } : {}),
      ...(state === 'connected' && options.localPort !== undefined ? { localPort: options.localPort } : {}),
      updatedAt,
    };
    this.snapshots.set(hostId, next);
    if (options.silent) return;
    const event: HostStateChangeEvent = {
      hostId,
      previousState: prev?.state,
      state,
      ...(next.reason !== undefined ? { reason: next.reason } : {}),
      ...(next.localPort !== undefined ? { localPort: next.localPort } : {}),
      updatedAt,
    };
    for (const listener of [...this.listeners]) listener(event);
  }

  async ensureConnected(hostId: string): Promise<HostRuntimeSnapshot | undefined> {
    this.ensureCalls.push(hostId);
    return this.snapshots.get(hostId);
  }
}

/**
 * Wrapper around `FakeReactiveSupervisor` that always exposes `getTrackedFingerprint` so tests
 * can exercise exact fingerprint admission matching production `HostSupervisorManager`.
 */
export function asFingerprintSupervisor(
  base: FakeReactiveSupervisor,
  trackedEntries: readonly HostEntry[],
): FakeReactiveSupervisor {
  for (const entry of trackedEntries) base.trackEntry(entry);
  return base;
}

export interface RecordedWorkspaceEvent {
  event: string;
  data: unknown;
}

export function createMemoryWorkspaceEvents(): {
  bus: ServerWorkspaceEventsPort;
  events: RecordedWorkspaceEvent[];
  clear: () => void;
} {
  const listeners = new Set<(event: string, data: unknown) => void>();
  const events: RecordedWorkspaceEvent[] = [];
  return {
    events,
    clear: () => { events.length = 0; },
    bus: {
      emit(event, data) {
        events.push({ event, data });
        for (const listener of [...listeners]) listener(event, data);
      },
      on(listener) {
        listeners.add(listener);
        return () => { listeners.delete(listener); };
      },
    },
  };
}

export function createMemorySummaryFeed(generation = 'main-gen-1'): {
  feed: ServerWorkspaceSummaryFeedPort;
  frames: Array<{ event: string; data: unknown }>;
  setSubscribers: (count: number) => void;
  clear: () => void;
} {
  const frames: Array<{ event: string; data: unknown }> = [];
  let subscribers = 1;
  return {
    frames,
    setSubscribers: (count) => { subscribers = count; },
    clear: () => { frames.length = 0; },
    feed: {
      generation,
      hasSummarySubscribers: () => subscribers > 0,
      emitSummary(event, raw) {
        if (subscribers <= 0) return;
        frames.push({ event, data: JSON.parse(raw) });
      },
    },
  };
}

export function createHostsTestApp(
  home: Home,
  repoRoot: string,
  stores: RunStore[],
  routeOptions: HostsHttpRouteOptions,
  bootProjectId?: string,
) {
  mkdirSync(projectPaths(repoRoot).write, { recursive: true });
  const store = RunStore.open(projectPaths(repoRoot).write);
  stores.push(store);
  const app = createApp({
    home,
    repoRoot,
    ...(bootProjectId !== undefined ? { bootProjectId } : {}),
    store,
    manager: {} as RunManager,
    version: '0.19.0-test',
    httpRoutes: [createHostsHttpRoute(routeOptions)],
  });
  return { app, store };
}

export interface MockSseConnection {
  send(event: string, data: unknown): void;
  sendRaw(chunk: string): void;
  close(): void;
  readonly aborted: boolean;
  readonly closed: Promise<void>;
}

export interface MockHostController {
  readonly port: number;
  readonly streams: MockSseConnection[];
  readonly indexRequests: Array<{ signal: AbortSignal | undefined; headers: Readonly<Record<string, string>> | undefined }>;
  readonly searchRequests: Array<{ path: string; signal: AbortSignal | undefined }>;
  setSnapshot(snapshot: RunsIndexResponse): void;
  setSnapshotHandler(fn: (signal: AbortSignal | undefined) => Promise<Response> | Response): void;
  setSearchHandler(fn: (path: string, signal: AbortSignal | undefined) => Promise<Response> | Response): void;
  setStreamHandler(fn: (conn: MockSseConnection) => void): void;
  latestStream(): MockSseConnection | undefined;
}

/** Deterministic in-memory transport implementing `HostIndexFetcher` for fake-timer unit tests. */
export class MockHostTransport {
  private readonly hosts = new Map<number, MockHostController & {
    handle: (path: string, options: ConnectedHostRequestOptions) => Promise<Response>;
  }>();

  registerHost(port: number, initialSnapshot?: RunsIndexResponse): MockHostController {
    let snapshot = initialSnapshot ?? makeRunsIndexSnapshot();
    const streams: MockSseConnection[] = [];
    const indexRequests: MockHostController['indexRequests'] = [];
    const searchRequests: MockHostController['searchRequests'] = [];
    let snapshotHandler: ((signal: AbortSignal | undefined) => Promise<Response> | Response) | undefined;
    let searchHandler: ((path: string, signal: AbortSignal | undefined) => Promise<Response> | Response) | undefined;
    let streamHandler: ((conn: MockSseConnection) => void) | undefined;
    const encoder = new TextEncoder();

    const openStream = (signal: AbortSignal | undefined): Response => {
      let controllerRef: ReadableStreamDefaultController<Uint8Array> | undefined;
      let closed = false;
      let resolveClosed!: () => void;
      const closedPromise = new Promise<void>((resolve) => { resolveClosed = resolve; });

      const finish = () => {
        if (closed) return;
        closed = true;
        resolveClosed();
        try { controllerRef?.close(); } catch { /* already closed */ }
      };

      const conn: MockSseConnection = {
        get aborted() { return Boolean(signal?.aborted); },
        closed: closedPromise,
        send(event, data) {
          if (closed || !controllerRef) return;
          const payload = typeof data === 'string' ? data : JSON.stringify(data);
          controllerRef.enqueue(encoder.encode(`event: ${event}\ndata: ${payload}\n\n`));
        },
        sendRaw(chunk) {
          if (closed || !controllerRef) return;
          controllerRef.enqueue(encoder.encode(chunk));
        },
        close: finish,
      };

      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controllerRef = controller;
          if (signal) {
            if (signal.aborted) {
              finish();
              return;
            }
            signal.addEventListener('abort', finish, { once: true });
          }
          streams.push(conn);
          if (streamHandler) {
            streamHandler(conn);
          } else {
            conn.send('ready', { generation: snapshot.generation, seq: snapshot.eventSeq });
          }
        },
        cancel() {
          finish();
        },
      });

      return new Response(body, {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      });
    };

    const controller: MockHostController & {
      handle: (path: string, options: ConnectedHostRequestOptions) => Promise<Response>;
    } = {
      port,
      streams,
      indexRequests,
      searchRequests,
      setSnapshot(next) { snapshot = next; },
      setSnapshotHandler(fn) { snapshotHandler = fn; },
      setSearchHandler(fn) { searchHandler = fn; },
      setStreamHandler(fn) { streamHandler = fn; },
      latestStream() { return streams[streams.length - 1]; },
      async handle(path, options) {
        if (path.startsWith('/api/v1/workspace/events')) {
          return openStream(options.signal);
        }
        if (path === '/api/v1/workspace/runs-index') {
          indexRequests.push({ signal: options.signal, headers: options.headers });
          if (snapshotHandler) return await snapshotHandler(options.signal);
          return Response.json(snapshot, { status: 200 });
        }
        if (path.startsWith('/api/v1/workspace/runs-search')) {
          searchRequests.push({ path, signal: options.signal });
          if (searchHandler) return await searchHandler(path, options.signal);
          return Response.json({ runs: [], truncated: [] }, { status: 200 });
        }
        return Response.json({ error: 'Not found' }, { status: 404 });
      },
    };
    this.hosts.set(port, controller);
    return controller;
  }

  readonly fetchHost: HostIndexFetcher = async (localPort, upstreamPath, options) => {
    const host = this.hosts.get(localPort);
    if (!host) {
      return Response.json({ code: 'host-unreachable', error: 'Host is unreachable.' }, { status: 502 });
    }
    return host.handle(upstreamPath, options);
  };
}

/** Flush queued microtasks so async reader steps settle deterministically under fake timers. */
export async function flushMicrotasks(rounds = 32): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve();
  }
}

/** Flush microtasks until `predicate()` returns true (deterministic under fake timers). */
export async function flushUntil(predicate: () => boolean, maxRounds = 100): Promise<void> {
  for (let i = 0; i < maxRounds; i += 1) {
    if (predicate()) return;
    await Promise.resolve();
  }
}

/** Create a hanging response promise that settles only when `signal` aborts. */
export function hangingUntilAbort(signal: AbortSignal | undefined): Promise<Response> {
  return new Promise<Response>((_resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
      return;
    }
    signal?.addEventListener(
      'abort',
      () => reject(signal.reason ?? new DOMException('Aborted', 'AbortError')),
      { once: true },
    );
  });
}

/** Start a minimal real HTTP server tracking open SSE connections, received headers, and optional search stalls. */
export async function startTrackedRemoteHttpServer(
  snapshot: RunsIndexResponse,
  options: { stallSearchBody?: boolean } = {},
): Promise<{
  server: Server;
  port: number;
  receivedHeaders: Array<{ url: string; headers: IncomingMessage['headers'] }>;
  openSseCount: () => number;
  waitAllSseClosed: (timeoutMs?: number) => Promise<void>;
  waitSearchBodyStarted: () => Promise<void>;
  closeAllSse: () => void;
  close: () => Promise<void>;
}> {
  const receivedHeaders: Array<{ url: string; headers: IncomingMessage['headers'] }> = [];
  const sseResponses = new Set<ServerResponse>();
  const closeWaiters = new Set<() => void>();
  let markSearchBodyStarted!: () => void;
  const searchBodyStarted = new Promise<void>((resolve) => { markSearchBodyStarted = resolve; });

  const notifyIfEmpty = () => {
    if (sseResponses.size > 0) return;
    for (const notify of [...closeWaiters]) notify();
    closeWaiters.clear();
  };

  const server = createServer((req, res) => {
    receivedHeaders.push({ url: req.url ?? '', headers: req.headers });
    if (req.url?.startsWith('/api/v1/workspace/events')) {
      res.writeHead(200, {
        'content-type': 'text/event-stream',
        'cache-control': 'no-cache, no-transform',
      });
      res.write(`event: ready\ndata: ${JSON.stringify({ generation: snapshot.generation, seq: snapshot.eventSeq })}\n\n`);
      sseResponses.add(res);
      res.on('close', () => {
        sseResponses.delete(res);
        notifyIfEmpty();
      });
      return;
    }
    if (req.url === '/api/v1/workspace/runs-index') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(snapshot));
      return;
    }
    if (req.url?.startsWith('/api/v1/workspace/runs-search')) {
      if (options.stallSearchBody) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.write('{"runs":[');
        sseResponses.add(res);
        res.on('close', () => {
          sseResponses.delete(res);
          notifyIfEmpty();
        });
        markSearchBodyStarted();
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ runs: snapshot.runs, truncated: snapshot.truncated }));
      return;
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'Not found' }));
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    server,
    port: (server.address() as AddressInfo).port,
    receivedHeaders,
    openSseCount: () => sseResponses.size,
    waitSearchBodyStarted: () => searchBodyStarted,
    waitAllSseClosed: (timeoutMs = 5_000) => new Promise<void>((resolve, reject) => {
      if (sseResponses.size === 0) { resolve(); return; }
      // bound: loopback socket close settles well within 5 s.
      const limit = setTimeout(() => {
        closeWaiters.delete(onClosed);
        reject(new Error(`Timed out with ${sseResponses.size} SSE socket(s) still open`));
      }, timeoutMs);
      const onClosed = () => {
        clearTimeout(limit);
        resolve();
      };
      closeWaiters.add(onClosed);
    }),
    closeAllSse: () => {
      for (const res of sseResponses) res.destroy();
      sseResponses.clear();
      notifyIfEmpty();
    },
    close: async () => {
      for (const res of sseResponses) res.destroy();
      sseResponses.clear();
      notifyIfEmpty();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
    },
  };
}

/** Open a real HTTP SSE client to `/api/v1/workspace/events[?runs=summary]` and collect parsed frames. */
export async function openTestWorkspaceSse(origin: string, summary: boolean): Promise<{
  frames: Array<{ event: string; data: string }>;
  waitFor: (predicate: (frame: { event: string; data: string }) => boolean, timeoutMs?: number) => Promise<{ event: string; data: string }>;
  close: () => void;
}> {
  const abort = new AbortController();
  const res = await fetch(`${origin}/api/v1/workspace/events${summary ? '?runs=summary' : ''}`, {
    headers: { accept: 'text/event-stream' },
    signal: abort.signal,
  });
  if (!res.ok || !res.body) throw new Error(`Workspace SSE failed: ${res.status}`);
  const frames: Array<{ event: string; data: string }> = [];
  const waiters: Array<{
    predicate: (frame: { event: string; data: string }) => boolean;
    resolve: (frame: { event: string; data: string }) => void;
  }> = [];
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  let eventName = '';
  let dataLines: string[] = [];

  const pump = async () => {
    try {
      for (;;) {
        const next = await reader.read();
        if (next.done) break;
        buf += decoder.decode(next.value, { stream: true });
        for (;;) {
          const nl = buf.indexOf('\n');
          if (nl === -1) break;
          const line = buf.slice(0, nl).replace(/\r$/, '');
          buf = buf.slice(nl + 1);
          if (line.length === 0) {
            if (dataLines.length > 0) {
              const frame = { event: eventName || 'message', data: dataLines.join('\n') };
              frames.push(frame);
              for (let i = waiters.length - 1; i >= 0; i -= 1) {
                if (waiters[i]!.predicate(frame)) {
                  const matched = waiters.splice(i, 1)[0]!;
                  matched.resolve(frame);
                }
              }
            }
            eventName = '';
            dataLines = [];
          } else if (line.startsWith('event:')) {
            eventName = line.slice(6).trim();
          } else if (line.startsWith('data:')) {
            dataLines.push(line.slice(5).trimStart());
          }
        }
      }
    } catch {
      // Closed on abort.
    } finally {
      reader.releaseLock();
    }
  };
  void pump();

  const waitFor = (
    predicate: (frame: { event: string; data: string }) => boolean,
    timeoutMs = 15_000,
  ) => {
    const existing = frames.find(predicate);
    if (existing) return Promise.resolve(existing);
    return new Promise<{ event: string; data: string }>((resolve, reject) => {
      const waiter = {
        predicate,
        resolve: (frame: { event: string; data: string }) => {
          clearTimeout(limit);
          resolve(frame);
        },
      };
      // bound: loopback SSE event settles well within 15 s on CI.
      const limit = setTimeout(() => {
        const idx = waiters.indexOf(waiter);
        if (idx >= 0) waiters.splice(idx, 1);
        reject(new Error('Timed out waiting for workspace SSE frame'));
      }, timeoutMs);
      waiters.push(waiter);
    });
  };
  try {
    // bound: loopback SSE ready frame arrives well within 5 s.
    await waitFor((f) => f.event === 'ready', 5_000);
  } catch (err) {
    abort.abort();
    throw err;
  }
  return { frames, waitFor, close: () => { abort.abort(); } };
}

/** Fixture wiring `HostRegistryReconciler` to a tracking supervisor double and `HostRunsIndexManager`. */
export function createExternalReconcileFixture(home: Home, portForNewHost = 10099) {
  const supervisor = new FakeReactiveSupervisor(home);
  const reconciledHostIds: string[] = [];
  supervisor.reconcile = () => {
    for (const entry of readHostsRegistry(home).hosts) {
      if (!reconciledHostIds.includes(entry.id)) {
        reconciledHostIds.push(entry.id);
        supervisor.setState(entry.id, 'connected', { localPort: portForNewHost });
      }
    }
  };
  const workspace = createMemoryWorkspaceEvents();
  const transport = new MockHostTransport();
  transport.registerHost(portForNewHost, makeRunsIndexSnapshot({
    runs: [makeRunIndexEntry('cli-proj', { id: 'cli-run-1', title: 'From CLI host' })],
  }));
  const manager = new HostRunsIndexManager(home, supervisor, workspace.bus, {
    fetchHost: transport.fetchHost,
    coalesceMs: 0,
    streamIdleTimeoutMs: 0,
    backstopMs: 0,
  });
  const reconciler = new HostRegistryReconciler(home, supervisor, manager, { enableWatch: false });
  return {
    supervisor,
    workspace,
    manager,
    reconciler,
    reconciledHostIds,
    addExternalHost: (id: string, sshAlias: string) => addHost(home, { id, sshAlias, label: id }),
  };
}
