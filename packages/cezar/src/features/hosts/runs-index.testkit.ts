// Shared testkit for multi-host task index and search unit & integration tests (hearsay-tools/squawk#4541).
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { HostState } from '@open-mercato/cezar-contract/hosts';
import type { RunIndexEntry, RunSummary } from '@open-mercato/cezar-contract/runs';
import type { RunsIndexResponse } from '@open-mercato/cezar-contract/workspace-events';
import type { ServerWorkspaceEventsPort } from '../../core/server-hook-registry.ts';
import type { ConnectedHostRequestOptions } from './gateway.ts';
import type { HostRoutesSupervisor } from './routes.ts';
import type { HostIndexFetcher, HostIndexSupervisor } from './runs-index.ts';
import type { HostRuntimeSnapshot, HostStateChangeEvent, HostStateChangeListener } from './supervisor.ts';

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
  private readonly listeners = new Set<HostStateChangeListener>();
  readonly ensureCalls: string[] = [];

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

  setState(
    hostId: string,
    state: HostState,
    options: { localPort?: number | undefined; reason?: string | undefined; silent?: boolean | undefined } = {},
  ): void {
    const prev = this.snapshots.get(hostId);
    const updatedAt = '2026-12-01T00:00:00.000Z';
    const next: HostRuntimeSnapshot = {
      hostId,
      state,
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

/** Start a minimal real HTTP server tracking open SSE connections and received headers. */
export async function startTrackedRemoteHttpServer(snapshot: RunsIndexResponse): Promise<{
  server: Server;
  port: number;
  receivedHeaders: Array<{ url: string; headers: IncomingMessage['headers'] }>;
  openSseCount: () => number;
  waitAllSseClosed: (timeoutMs?: number) => Promise<void>;
  closeAllSse: () => void;
  close: () => Promise<void>;
}> {
  const receivedHeaders: Array<{ url: string; headers: IncomingMessage['headers'] }> = [];
  const sseResponses = new Set<ServerResponse>();
  const closeWaiters = new Set<() => void>();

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
