/**
 * Multi-host task index benchmark (hearsay-tools/squawk#4541, slice S5a).
 *
 * Boots the real bundled `hosts` feature through `bootRuntime()` and `startServer()` (importing no
 * feature internals) against real loopback HTTP remote servers over a local TCP-forwarding `ssh`
 * shim, and measures 1, 3, and 8 connected hosts holding 1,000, 5,000, and 20,000 rows each:
 *   - First read of a host index (ms per host: loopback transfer + JSON parse + Zod + store load)
 *   - One SSE `run-summary` event applied (µs per event: loopback SSE + parse + Zod + store patch)
 *   - `GET /api/v1/hosts/runs-index` answer time (cold after mutation / warm cached, ms) and bytes
 *   - Retained V8 heap memory held per host (MiB, requires `--expose-gc`)
 *
 * Usage:
 *   node --expose-gc --import tsx packages/cezar/scripts/benchmark-hosts-runs-index.ts
 *   node --expose-gc --import tsx packages/cezar/scripts/benchmark-hosts-runs-index.ts --json
 */
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { parseArgs } from 'node:util';
import {
  HOSTS_CHANGED_EVENT,
  HOST_RUN_SUMMARY_EVENT,
  HOST_USAGE_EVENT,
} from '@open-mercato/cezar-contract/hosts';
import type { RunIndexEntry, RunSummary } from '@open-mercato/cezar-contract/runs';
import type { RunsIndexResponse } from '@open-mercato/cezar-contract/workspace-events';
import { bootRuntime } from '../src/boot.ts';
import { installWindowsIdentityStore } from '../src/delegation/windows-identity-store.ts';
import { Home } from '../src/home/home.ts';
import { projectPaths } from '../src/project-paths.ts';
import { RunStore } from '../src/runs/store.ts';
import { WorkspaceEventBus } from '../src/server/server.ts';
import { startServer } from '../src/server/start-server.ts';
import type { RunManager } from '../src/workflows/run.ts';
import {
  createEventLoopProbe,
  createIsolatedHttpClient,
  openSummarySseClient,
  type IsolatedHttpClient,
} from './benchmark-hosts-runs-index-probes.ts';

const BENCH_VERSION: string = (
  JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string }
).version;
const ARCHIVED_PER_PROJECT_LIMIT = 200;
const RUNNING_TASKS_PER_HOST = 5;

function projectCountForHost(rowsPerHost: number): number {
  return Math.max(10, Math.ceil(Math.max(0, rowsPerHost - RUNNING_TASKS_PER_HOST) / ARCHIVED_PER_PROJECT_LIMIT));
}

function projectIdForRow(rowIdx: number, rowsPerHost: number): string {
  if (rowIdx < RUNNING_TASKS_PER_HOST) return 'project-0';
  return `project-${(rowIdx - RUNNING_TASKS_PER_HOST) % projectCountForHost(rowsPerHost)}`;
}

interface BenchRowResult {
  hosts: number;
  rowsPerHost: number;
  totalRows: number;
  firstReadPerHostMs: number;
  snapshotInstallBlockMs: number;
  eventAppliedUs: number;
  getIndexColdMs: number;
  getIndexWarmMs: number;
  getIndexAfterUsageMs: number;
  getIndexAfterUsageBlockMs: number;
  getIndexBytes: number;
  memoryPerHostMb: number | null;
}

interface TenKEventsBenchResult {
  rowsPerHost: number;
  eventsApplied: number;
  memoryBeforeEventsMb: number | null;
  memoryAfterEventsMb: number | null;
  memoryDeltaMb: number | null;
}

interface RelayAndPerHostBenchResult {
  rowsPerHost: number;
  perHostGetMs: number;
  perHostGetBlockMs: number;
  perHostGetBytes: number;
  runningTasks: number;
  relayedEvents: number;
  relayEventsPerSec: number;
  relayPerEventUs: number;
}

interface RemoteStubHost {
  readonly hostId: string;
  readonly installId: string;
  readonly port: number;
  readonly server: Server;
  firstReadStartedAt: number | undefined;
  onLegacyFenceRequest: ((receivedAt: number, res: ServerResponse) => boolean) | undefined;
  releasePayload(): void;
  sendSse(event: string, data: unknown): void;
  close(): Promise<void>;
}

function makeRealisticSummary(hostIdx: number, rowIdx: number, baseMs: number): RunSummary {
  const id = `00000000-0000-4000-8${String(hostIdx).padStart(3, '0')}-${String(rowIdx).padStart(12, '0')}`;
  const createdAt = new Date(baseMs - rowIdx * 60_000).toISOString();
  const archived = rowIdx >= RUNNING_TASKS_PER_HOST;
  const status = rowIdx < RUNNING_TASKS_PER_HOST ? 'running' : rowIdx < 15 ? 'review' : 'done';
  return {
    id,
    title: `Implement feature slice ${rowIdx} on host ${hostIdx} with multi-step verification`,
    titleOrigin: 'auto',
    status,
    createdAt,
    startedAt: createdAt,
    ...(archived ? { finishedAt: createdAt, seenAt: createdAt } : {}),
    archived,
    workflow: 'quick-task',
    workflowLabel: 'quick-task',
    branch: `cez/host-${hostIdx}-task-${rowIdx}`,
    ...(rowIdx % 3 === 0 ? { prNumber: 4000 + (rowIdx % 500) } : {}),
    runner: 'codex',
    model: 'gpt-5.4',
    tokensUsed: 12_500 + (rowIdx % 90_000),
    costUsd: 0.14,
    diffStat: { files: 4, adds: 120, dels: 35 },
    ...(status === 'review' ? { statePreview: { kind: 'review' as const, text: 'Ready for review with passing checks' } } : {}),
  };
}

function buildSnapshotJson(hostIdx: number, rowsPerHost: number): string {
  const baseMs = Date.parse('2026-12-01T00:00:00.000Z') - hostIdx * 1_000;
  const runs: RunIndexEntry[] = [];
  const archivedPerProject = new Map<string, number>();
  for (let i = 0; i < rowsPerHost; i += 1) {
    const projectId = projectIdForRow(i, rowsPerHost);
    const summary = makeRealisticSummary(hostIdx, i, baseMs);
    if (summary.archived) {
      archivedPerProject.set(projectId, (archivedPerProject.get(projectId) ?? 0) + 1);
    }
    runs.push({ projectId, ...summary });
  }
  // Every project respects the 200-archived-row window; mark projects at the limit as truncated.
  const truncated: string[] = [];
  for (const [projectId, count] of archivedPerProject) {
    if (count >= ARCHIVED_PER_PROJECT_LIMIT) truncated.push(projectId);
  }
  const snapshot: RunsIndexResponse = {
    runs,
    referenceStatuses: {},
    perProjectLimit: ARCHIVED_PER_PROJECT_LIMIT,
    truncated,
    generation: `gen-host-${hostIdx}`,
    eventSeq: 0,
  };
  return JSON.stringify(snapshot);
}

async function startRemoteStubHost(hostIdx: number, rowsPerHost: number): Promise<RemoteStubHost> {
  const hostId = `host-${hostIdx}`;
  const installId = `00000000-0000-4000-9000-${String(hostIdx).padStart(12, '0')}`;
  let snapshotPayload: Buffer | undefined = Buffer.from(buildSnapshotJson(hostIdx, rowsPerHost), 'utf8');
  const sseClients = new Set<ServerResponse>();

  const stub: RemoteStubHost = {
    hostId,
    installId,
    port: 0,
    server: undefined as unknown as Server,
    firstReadStartedAt: undefined,
    onLegacyFenceRequest: undefined,
    releasePayload() {
      snapshotPayload = undefined;
    },
    sendSse(event, data) {
      const frame = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
      for (const client of sseClients) client.write(frame);
    },
    async close() {
      for (const client of sseClients) client.destroy();
      sseClients.clear();
      await new Promise<void>((resolve) => {
        stub.server.close(() => resolve());
        stub.server.closeAllConnections();
      });
    },
  };

  const server = createServer((req, res) => {
    const url = req.url ?? '';
    if (url === '/api/v1/workspace/identity') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ installId, version: BENCH_VERSION }));
      return;
    }
    if (url === '/api/v1/health') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        ok: true,
        version: BENCH_VERSION,
        capabilities: { localHandoff: false, settingsAdmin: false },
      }));
      return;
    }
    if (url.startsWith('/api/v1/workspace/events')) {
      res.writeHead(200, {
        'content-type': 'text/event-stream',
        'cache-control': 'no-cache, no-transform',
      });
      res.write(`event: ready\ndata: ${JSON.stringify({ generation: `gen-host-${hostIdx}`, seq: 0 })}\n\n`);
      sseClients.add(res);
      res.on('close', () => { sseClients.delete(res); });
      return;
    }
    if (url === '/api/v1/workspace/runs-index') {
      const now = performance.now();
      if (stub.firstReadStartedAt === undefined) stub.firstReadStartedAt = now;
      if (stub.onLegacyFenceRequest?.(now, res)) return;
      // Rebuild on demand if released for heap measurement so a backstop/reconnect never wipes rows.
      const body = snapshotPayload ?? Buffer.from(buildSnapshotJson(hostIdx, rowsPerHost), 'utf8');
      res.writeHead(200, {
        'content-type': 'application/json',
        'content-length': String(body.byteLength),
      });
      res.end(body);
      return;
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end('{"error":"not found"}');
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  (stub as { server: Server }).server = server;
  (stub as { port: number }).port = (server.address() as AddressInfo).port;
  return stub;
}

function writeFakeSshBin(
  binDir: string,
  configPath: string,
  hosts: ReadonlyArray<{ hostId: string; port: number; installId: string }>,
): void {
  const map: Record<string, { port: number; installId: string; version: string }> = {};
  for (const h of hosts) {
    map[h.hostId] = { port: h.port, installId: h.installId, version: BENCH_VERSION };
  }
  writeFileSync(configPath, JSON.stringify(map), 'utf8');
  const scriptPath = join(binDir, 'ssh');
  const script = `#!${process.execPath}
const { readFileSync } = require('node:fs');
const { createConnection, createServer } = require('node:net');

const hosts = JSON.parse(readFileSync(${JSON.stringify(configPath)}, 'utf8'));
const argv = process.argv.slice(2);
let isTunnel = false;
let forwardSpec = '';
const positionals = [];
const withArg = new Set(['-o', '-F', '-L', '-i', '-p', '-l', '-J', '-W', '-b', '-c', '-D', '-E', '-I', '-m', '-O', '-Q', '-R', '-S', '-w']);
for (let i = 0; i < argv.length; i += 1) {
  const arg = argv[i];
  if (arg === '--') { positionals.push(...argv.slice(i + 1)); break; }
  if (arg === '-N') { isTunnel = true; continue; }
  if (arg === '-L') { forwardSpec = argv[i + 1] ?? ''; i += 1; continue; }
  if (withArg.has(arg)) { i += 1; continue; }
  if (arg.startsWith('-')) continue;
  positionals.push(arg);
}
const alias = positionals[0] ?? '';
const command = positionals.slice(1).join(' ');
const entry = hosts[alias];
if (!entry) {
  process.stderr.write('ssh: unknown host ' + alias + '\\n');
  process.exit(255);
}
if (isTunnel && forwardSpec) {
  const parts = forwardSpec.split(':');
  const localPort = Number(parts[1]);
  const remotePort = Number(parts[3]);
  const sockets = new Set();
  const srv = createServer((client) => {
    const up = createConnection({ host: '127.0.0.1', port: remotePort });
    sockets.add(client); sockets.add(up);
    client.pipe(up); up.pipe(client);
    const drop = () => { sockets.delete(client); sockets.delete(up); client.destroy(); up.destroy(); };
    client.on('error', drop); up.on('error', drop); client.on('close', drop); up.on('close', drop);
  });
  srv.on('error', (err) => { process.stderr.write(err.message + '\\n'); process.exit(255); });
  srv.listen(localPort, '127.0.0.1');
  const stop = () => { for (const s of sockets) s.destroy(); srv.close(() => process.exit(0)); };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
} else if (command.includes('NODE_BIN=')) {
  process.stdout.write(JSON.stringify({
    ok: true,
    nodePath: process.execPath,
    nodeVersion: '24.21.0',
    platform: 'linux',
    dataDir: '/tmp/bench-data',
    configDir: '/tmp/bench-config',
    runtimeDir: '/tmp/bench-data/runtime/' + entry.version,
    runtimeEntry: '/tmp/bench-data/runtime/' + entry.version + '/dist/hsq.js',
    runtimeInstalled: true,
    installId: entry.installId,
  }) + '\\n');
} else if (command.includes('host-server') && command.includes('ensure')) {
  process.stdout.write(JSON.stringify({
    status: 'ready',
    ownership: 'managed',
    port: entry.port,
    pid: process.pid,
    version: entry.version,
    installId: entry.installId,
  }) + '\\n');
} else if (command.includes('host-server') && command.includes('status')) {
  process.stdout.write(JSON.stringify({
    ok: true,
    version: entry.version,
    installId: entry.installId,
    dbPath: '/tmp/bench-data/host-server.db',
    paused: false,
    claim: null,
    leases: [{ pid: process.pid, port: entry.port, instance: 'bench', installId: entry.installId }],
    state: 'ready',
  }) + '\\n');
} else {
  process.stderr.write('unsupported fake ssh command: ' + command + '\\n');
  process.exit(1);
}
`;
  writeFileSync(scriptPath, script, 'utf8');
  chmodSync(scriptPath, 0o755);
}

function forceGc(): boolean {
  const gc = (globalThis as { gc?: (() => void) | undefined }).gc;
  if (!gc) return false;
  gc();
  gc();
  gc();
  return true;
}

async function measureHeapUsed(): Promise<number | null> {
  if (!forceGc()) return null;
  await new Promise<void>((resolve) => setImmediate(resolve));
  forceGc();
  return process.memoryUsage().heapUsed;
}

interface BenchHarness {
  readonly workspaceEvents: WorkspaceEventBus;
  readonly stubs: readonly RemoteStubHost[];
  readonly server: ReturnType<typeof startServer>;
  readonly mainOrigin: string;
  close(): Promise<void>;
}

async function createBenchHarness(
  prefix: string,
  hostsCount: number,
  rowsPerHost: number,
): Promise<BenchHarness> {
  const tempRoot = mkdtempSync(join(tmpdir(), prefix));
  const homeDir = join(tempRoot, 'home');
  const repoRoot = join(tempRoot, 'repo');
  const binDir = join(tempRoot, 'bin');
  mkdirSync(projectPaths(repoRoot).write, { recursive: true });
  mkdirSync(binDir, { recursive: true });

  const prevPath = process.env.PATH ?? '';
  process.env.HSQ_HOME = process.env.CEZ_HOME = homeDir;
  const home = Home.sandbox(homeDir);
  const store = RunStore.open(projectPaths(repoRoot).write);
  const workspaceEvents = new WorkspaceEventBus();
  const stubs: RemoteStubHost[] = [];
  for (let h = 0; h < hostsCount; h += 1) {
    stubs.push(await startRemoteStubHost(h, rowsPerHost));
  }
  writeFakeSshBin(binDir, join(tempRoot, 'hosts-map.json'), stubs);
  process.env.PATH = `${binDir}:${prevPath}`;

  const server = startServer(
    {
      home,
      repoRoot,
      store,
      manager: { isActive: () => false } as unknown as RunManager,
      version: BENCH_VERSION,
      workspaceEvents,
      detectEnvironment: async () => [],
    },
    0,
  );
  if (!server.listening) {
    await new Promise<void>((resolve) => server.once('listening', resolve));
  }
  const mainOrigin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  return {
    workspaceEvents,
    stubs,
    server,
    mainOrigin,
    async close() {
      process.env.PATH = prevPath;
      if (server.listening) await server.shutdownForRestart();
      for (const stub of stubs) await stub.close();
      store.close();
      rmSync(tempRoot, { recursive: true, force: true });
    },
  };
}

function waitForHostIndexLoaded(workspaceEvents: WorkspaceEventBus, hostId: string): Promise<number> {
  return new Promise<number>((resolve) => {
    const off = workspaceEvents.on((event, data) => {
      if (event !== HOSTS_CHANGED_EVENT) return;
      const payload = data as { hostIds?: string[]; stateChanged?: boolean; indexChanged?: boolean } | null;
      if (!payload?.hostIds?.includes(hostId) || payload.stateChanged || !payload.indexChanged) return;
      off();
      resolve(performance.now());
    });
  });
}

async function addBenchHost(mainOrigin: string, hostId: string, label: string): Promise<void> {
  const addRes = await fetch(`${mainOrigin}/api/v1/hosts`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ id: hostId, sshAlias: hostId, label }),
  });
  if (addRes.status !== 201) throw new Error(`POST /api/v1/hosts failed: ${addRes.status}`);
}

async function sendAndAwaitAppliedBatch(
  stub: RemoteStubHost,
  mainOrigin: string,
  rowsPerHost: number,
  eventsCount: number,
  legacyMode: boolean,
  options: { verifyLegacyAfterHeap?: boolean } = {},
): Promise<{ elapsedMs: number; finishLegacyVerify: () => Promise<void> }> {
  const baseMs = Date.parse('2026-12-01T00:00:00.000Z');
  const sentinelRow = (eventsCount - 1) % rowsPerHost;
  const sentinelId = makeRealisticSummary(0, sentinelRow, baseMs).id;
  const sentinelTokens = 900_000_000 + eventsCount;
  const sseClient = legacyMode ? undefined : await openSummarySseClient(mainOrigin);
  try {
    const sentinelPromise = sseClient
      ? sseClient.waitForMatch(
          HOST_RUN_SUMMARY_EVENT,
          (data) => data.includes(sentinelId) && data.includes(String(sentinelTokens)),
          20_000,
        )
      : undefined;
    let legacyHeldRes: ServerResponse | undefined;
    const legacyFencePromise = legacyMode
      ? new Promise<number>((resolve, reject) => {
          const timer = setTimeout(() => {
            stub.onLegacyFenceRequest = undefined;
            reject(new Error('Timed out waiting for legacy batch fence'));
          }, 20_000);
          timer.unref();
          stub.onLegacyFenceRequest = (receivedAt, res) => {
            clearTimeout(timer);
            stub.onLegacyFenceRequest = undefined;
            legacyHeldRes = res;
            resolve(receivedAt);
            return true;
          };
        })
      : undefined;
    const t0 = performance.now();
    for (let i = 1; i <= eventsCount; i += 1) {
      const targetRow = (i - 1) % rowsPerHost;
      const summary = makeRealisticSummary(0, targetRow, baseMs);
      summary.tokensUsed = i === eventsCount ? sentinelTokens : summary.tokensUsed + i;
      stub.sendSse('run-summary', {
        project: projectIdForRow(targetRow, rowsPerHost),
        seq: i,
        run: summary,
        relationships: `rel-${i}`,
      });
    }
    if (sentinelPromise) {
      const t1 = await sentinelPromise;
      return { elapsedMs: Math.max(0.001, t1 - t0), finishLegacyVerify: async () => {} };
    }
    // Legacy commit 34923c5c emits no per-row SSE; queue a trailing `project-added` fence after
    // the sentinel so the reader processes events 1..N in FIFO order, then verify the sentinel
    // row in GET /api/v1/hosts/runs-index outside the timed window.
    stub.sendSse('project-added', { project: 'bench-fence-sentinel' });
    const t1 = await legacyFencePromise!;
    const finishLegacyVerify = async () => {
      try {
        const snap = await (await fetch(`${mainOrigin}/api/v1/hosts/runs-index`)).json() as {
          runs: Array<{ id: string; tokensUsed?: number }>;
        };
        if (!snap.runs.some((r) => r.id === sentinelId && r.tokensUsed === sentinelTokens)) {
          throw new Error(`Legacy fence fired before sentinel ${sentinelId}=${sentinelTokens} was applied.`);
        }
      } finally {
        if (legacyHeldRes && !legacyHeldRes.writableEnded) {
          legacyHeldRes.writeHead(500, { 'content-type': 'application/json' });
          legacyHeldRes.end('{"error":"fence-complete"}');
        }
      }
    };
    if (!options.verifyLegacyAfterHeap) await finishLegacyVerify();
    return {
      elapsedMs: Math.max(0.001, t1 - t0),
      finishLegacyVerify: options.verifyLegacyAfterHeap ? finishLegacyVerify : async () => {},
    };
  } finally {
    sseClient?.close();
  }
}

async function runCell(
  hostsCount: number,
  rowsPerHost: number,
  eventSamples: number,
  httpClient: IsolatedHttpClient,
  legacyMode: boolean,
): Promise<BenchRowResult> {
  const harness = await createBenchHarness('hsq-bench-hosts-', hostsCount, rowsPerHost);
  const { workspaceEvents, stubs, server, mainOrigin } = harness;

  try {
    const firstReadTimes: number[] = [];
    const installBlocks: number[] = [];

    for (const stub of stubs) {
      const probe = createEventLoopProbe();
      const loadedPromise = waitForHostIndexLoaded(workspaceEvents, stub.hostId);

      // Add one host at a time via the real HTTP route so each host's first read is measured cleanly.
      await probe.start();
      await addBenchHost(mainOrigin, stub.hostId, `Host ${stub.hostId}`);
      let loadTimer: ReturnType<typeof setTimeout> | undefined;
      const finishedAt = await Promise.race([
        loadedPromise,
        new Promise<never>((_, reject) => {
          loadTimer = setTimeout(() => {
            reject(new Error(`Timed out waiting for ${stub.hostId} to load.`));
          }, 15_000);
          loadTimer.unref();
        }),
      ]).finally(() => {
        if (loadTimer !== undefined) clearTimeout(loadTimer);
      });
      installBlocks.push(await probe.stopMs());
      const startedAt = stub.firstReadStartedAt ?? finishedAt;
      firstReadTimes.push(Math.max(0, finishedAt - startedAt));
      stub.releasePayload();
    }

    const heapWithHosts = await measureHeapUsed();

    // Measure GET /api/v1/hosts/runs-index cold (first read, builds merged sorted array) and warm
    // (cached merged array, JSON serialization only) from an isolated child HTTP client.
    const expectedTotalRows = hostsCount * rowsPerHost;
    const { getIndexColdMs, getIndexWarmMs, getIndexBytes } = await (async () => {
      const cold = await httpClient.get(`${mainOrigin}/api/v1/hosts/runs-index`, { countRuns: true });
      if (cold.status !== 200) throw new Error(`GET /api/v1/hosts/runs-index failed: ${cold.status}`);
      if (cold.runsCount !== expectedTotalRows) {
        throw new Error(`Expected ${expectedTotalRows} runs on cold GET, got ${cold.runsCount}`);
      }
      const warm = await httpClient.get(`${mainOrigin}/api/v1/hosts/runs-index`);
      if (warm.status !== 200) throw new Error(`GET /api/v1/hosts/runs-index warm failed: ${warm.status}`);
      return { getIndexColdMs: cold.elapsedMs, getIndexWarmMs: warm.elapsedMs, getIndexBytes: cold.bytes };
    })();

    // Measure GET /api/v1/hosts/runs-index right after a single live `usage` tick on host-0.
    // Wait on either the `?runs=summary` `host-usage` delta event (current) or `hosts-changed`
    // (baseline commit 34923c5c) so this exact script runs unmodified on both commits.
    const stub0 = stubs[0]!;
    const sseClient = await openSummarySseClient(mainOrigin);
    try {
      let offLegacy: (() => void) | undefined;
      const legacyUsage = new Promise<number>((resolve) => {
        offLegacy = workspaceEvents.on((event, data) => {
          if (event !== HOSTS_CHANGED_EVENT) return;
          const payload = data as { hostIds?: string[]; indexChanged?: boolean } | null;
          if (!payload?.hostIds?.includes(stub0.hostId) || !payload.indexChanged) return;
          offLegacy?.();
          resolve(performance.now());
        });
      });
      const usageRelayed = sseClient.waitForEvent(HOST_USAGE_EVENT, 1, 10_000);
      const firstRowId = makeRealisticSummary(0, 0, Date.parse('2026-12-01T00:00:00.000Z')).id;
      stub0.sendSse('usage', {
        project: 'project-0',
        usage: { [firstRowId]: { cpuPct: 12.5, rssBytes: 128 * 1024 * 1024, procCount: 2 } },
      });
      await Promise.race([usageRelayed, legacyUsage]);
      offLegacy?.();
    } finally {
      sseClient.close();
    }
    const usageGetProbe = createEventLoopProbe();
    await usageGetProbe.start();
    const usageRes = await httpClient.get(`${mainOrigin}/api/v1/hosts/runs-index`, { countRuns: true });
    if (usageRes.status !== 200) throw new Error(`GET after usage failed: ${usageRes.status}`);
    if (usageRes.runsCount !== expectedTotalRows) {
      throw new Error(`Expected ${expectedTotalRows} runs after usage GET, got ${usageRes.runsCount}`);
    }
    const getIndexAfterUsageMs = usageRes.elapsedMs;
    const getIndexAfterUsageBlockMs = await usageGetProbe.stopMs();

    // Measure one SSE `run-summary` event applied via a batch fenced on the final sentinel event.
    const { elapsedMs: batchElapsedMs } = await sendAndAwaitAppliedBatch(
      stub0, mainOrigin, rowsPerHost, eventSamples, legacyMode,
    );
    const eventAppliedUs = (batchElapsedMs * 1_000) / eventSamples;

    // Delete every saved host and read runs-index once to flush any stale merged-cache reference,
    // then measure the retained heap delta cleanly without cross-cell drift.
    for (const stub of stubs) {
      await fetch(`${mainOrigin}/api/v1/hosts/${stub.hostId}`, { method: 'DELETE' });
    }
    await (await fetch(`${mainOrigin}/api/v1/hosts/runs-index`)).text();
    const heapAfterDelete = await measureHeapUsed();
    const memoryPerHostMb = heapWithHosts !== null && heapAfterDelete !== null
      ? Math.max(0, (heapWithHosts - heapAfterDelete) / (1024 * 1024) / hostsCount)
      : null;

    await server.shutdownForRestart();

    return {
      hosts: hostsCount,
      rowsPerHost,
      totalRows: hostsCount * rowsPerHost,
      firstReadPerHostMs: firstReadTimes.reduce((a, b) => a + b, 0) / firstReadTimes.length,
      snapshotInstallBlockMs: Math.max(...installBlocks),
      eventAppliedUs,
      getIndexColdMs,
      getIndexWarmMs,
      getIndexAfterUsageMs,
      getIndexAfterUsageBlockMs,
      getIndexBytes,
      memoryPerHostMb,
    };
  } finally {
    await harness.close();
  }
}

async function runTenKEventsMemoryBench(
  rowsPerHost: number,
  eventsCount: number,
  legacyMode: boolean,
): Promise<TenKEventsBenchResult> {
  const harness = await createBenchHarness('hsq-bench-10k-', 1, rowsPerHost);
  const { workspaceEvents, server, mainOrigin } = harness;
  const stub = harness.stubs[0]!;

  try {
    const loadedPromise = waitForHostIndexLoaded(workspaceEvents, stub.hostId);
    await addBenchHost(mainOrigin, stub.hostId, 'Host 0');
    await loadedPromise;
    stub.releasePayload();

    const heapLoaded = await measureHeapUsed();
    const { finishLegacyVerify } = await sendAndAwaitAppliedBatch(
      stub, mainOrigin, rowsPerHost, eventsCount, legacyMode, { verifyLegacyAfterHeap: true },
    );

    const heapAfterEvents = await measureHeapUsed();
    await finishLegacyVerify();
    await fetch(`${mainOrigin}/api/v1/hosts/${stub.hostId}`, { method: 'DELETE' });
    await (await fetch(`${mainOrigin}/api/v1/hosts/runs-index`)).text();
    const heapAfterDelete = await measureHeapUsed();

    const memoryBeforeEventsMb = heapLoaded !== null && heapAfterDelete !== null
      ? Math.max(0, (heapLoaded - heapAfterDelete) / (1024 * 1024))
      : null;
    const memoryAfterEventsMb = heapAfterEvents !== null && heapAfterDelete !== null
      ? Math.max(0, (heapAfterEvents - heapAfterDelete) / (1024 * 1024))
      : null;
    const memoryDeltaMb = memoryBeforeEventsMb !== null && memoryAfterEventsMb !== null
      ? memoryAfterEventsMb - memoryBeforeEventsMb
      : null;

    await server.shutdownForRestart();
    return { rowsPerHost, eventsApplied: eventsCount, memoryBeforeEventsMb, memoryAfterEventsMb, memoryDeltaMb };
  } finally {
    await harness.close();
  }
}

async function runRelayAndPerHostBench(
  rowsPerHost: number,
  httpClient: IsolatedHttpClient,
  runningTasks = 5,
  bursts = 100,
): Promise<RelayAndPerHostBenchResult> {
  const harness = await createBenchHarness('hsq-bench-relay-', 2, rowsPerHost);
  const { workspaceEvents, stubs, mainOrigin } = harness;

  try {
    for (const stub of stubs) {
      const loadedPromise = waitForHostIndexLoaded(workspaceEvents, stub.hostId);
      await addBenchHost(mainOrigin, stub.hostId, `Host ${stub.hostId}`);
      await loadedPromise;
      stub.releasePayload();
    }

    // Measure single-host GET /api/v1/hosts/runs-index?hostId=host-0 at 20,000 rows from the isolated client.
    const perHostProbe = createEventLoopProbe();
    await perHostProbe.start();
    const perHostRes = await httpClient.get(`${mainOrigin}/api/v1/hosts/runs-index?hostId=host-0`);
    const perHostGetMs = perHostRes.elapsedMs;
    const perHostGetBlockMs = await perHostProbe.stopMs();
    if (perHostRes.status !== 200) throw new Error(`GET ?hostId=host-0 failed: ${perHostRes.status}`);
    const perHostGetBytes = perHostRes.bytes;

    // Measure relaying a live workload for 1 host with `runningTasks` running tasks
    // (`bursts` rounds x (`runningTasks` run-summary updates + 1 usage tick across all 5 running tasks)).
    const sseClient = await openSummarySseClient(mainOrigin);
    try {
      const baseMs = Date.parse('2026-12-01T00:00:00.000Z');
      const stub0 = stubs[0]!;
      const totalSummaryEvents = bursts * runningTasks;
      const totalUsageEvents = bursts;
      const totalEvents = totalSummaryEvents + totalUsageEvents;
      const allSummariesDone = sseClient.waitForEvent(HOST_RUN_SUMMARY_EVENT, totalSummaryEvents, 20_000);
      const allUsageDone = sseClient.waitForEvent(HOST_USAGE_EVENT, totalUsageEvents, 20_000);

      const t0 = performance.now();
      let seq = 0;
      for (let b = 0; b < bursts; b += 1) {
        const usageMap: Record<string, { cpuPct: number; rssBytes: number; procCount: number }> = {};
        for (let t = 0; t < runningTasks; t += 1) {
          seq += 1;
          const summary = makeRealisticSummary(0, t, baseMs);
          summary.tokensUsed += seq;
          stub0.sendSse('run-summary', {
            project: 'project-0',
            seq,
            run: summary,
            relationships: `rel-${seq}`,
          });
          usageMap[summary.id] = { cpuPct: 10 + ((b + t) % 40), rssBytes: (100 + b + t) * 1024 * 1024, procCount: 2 };
        }
        stub0.sendSse('usage', { project: 'project-0', usage: usageMap });
      }
      const [tSum, tUse] = await Promise.all([allSummariesDone, allUsageDone]);
      const elapsedMs = Math.max(0.001, Math.max(tSum, tUse) - t0);
      return {
        rowsPerHost,
        perHostGetMs,
        perHostGetBlockMs,
        perHostGetBytes,
        runningTasks,
        relayedEvents: totalEvents,
        relayEventsPerSec: (totalEvents / elapsedMs) * 1_000,
        relayPerEventUs: (elapsedMs * 1_000) / totalEvents,
      };
    } finally {
      sseClient.close();
    }
  } finally {
    await harness.close();
  }
}

function formatMarkdownTable(results: readonly BenchRowResult[]): string {
  const header = [
    '| Hosts | Rows / host | Total rows | First read / host (ms) | Snapshot install block (ms) | Event applied (µs) | GET runs-index cold / warm (ms) | GET after usage tick (ms / block ms) | GET runs-index size | Memory / host (MiB) |',
    '| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |',
  ];
  const rows = results.map((r) => {
    const sizeText = r.getIndexBytes >= 1024 * 1024
      ? `${(r.getIndexBytes / (1024 * 1024)).toFixed(2)} MiB (${r.getIndexBytes.toLocaleString('en-US')} B)`
      : `${(r.getIndexBytes / 1024).toFixed(1)} KiB (${r.getIndexBytes.toLocaleString('en-US')} B)`;
    const memText = r.memoryPerHostMb !== null ? r.memoryPerHostMb.toFixed(2) : 'n/a (--expose-gc)';
    return `| ${r.hosts} | ${r.rowsPerHost.toLocaleString('en-US')} | ${r.totalRows.toLocaleString('en-US')} | ${r.firstReadPerHostMs.toFixed(1)} | ${r.snapshotInstallBlockMs.toFixed(1)} | ${r.eventAppliedUs.toFixed(1)} | ${r.getIndexColdMs.toFixed(1)} / ${r.getIndexWarmMs.toFixed(1)} | ${r.getIndexAfterUsageMs.toFixed(1)} / ${r.getIndexAfterUsageBlockMs.toFixed(1)} | ${sizeText} | ${memText} |`;
  });
  return [...header, ...rows].join('\n');
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    args: process.argv.slice(2),
    options: {
      json: { type: 'boolean', default: false },
      events: { type: 'string', default: '200' },
      'skip-relay': { type: 'boolean', default: false },
    },
  });
  const eventSamples = Number(values.events);
  if (!Number.isInteger(eventSamples) || eventSamples <= 0) {
    throw new Error('--events must be a positive integer');
  }

  const emptyPlugins = mkdtempSync(join(tmpdir(), 'hsq-bench-plugins-'));
  const bootHome = mkdtempSync(join(tmpdir(), 'hsq-bench-boot-home-'));
  const httpClient = createIsolatedHttpClient();
  delete process.env.HSQ_REMOTE;
  delete process.env.CEZ_REMOTE;
  process.env.HSQ_HOME = process.env.CEZ_HOME = bootHome;
  process.env.HSQ_DRY_RUN = process.env.CEZ_DRY_RUN = '1';
  process.env.HSQ_PROJECT_WARMUP = process.env.CEZ_PROJECT_WARMUP = '0';
  installWindowsIdentityStore();
  try {
    await bootRuntime({ pluginsDir: emptyPlugins });
    const legacyMode = Boolean(values['skip-relay']);
    // Brief warmup cell to settle JIT, plugin paths, and the child HTTP client before timed cells.
    await runCell(1, 200, 20, httpClient, legacyMode);

    const hostCounts = [1, 3, 8] as const;
    const rowCounts = [1_000, 5_000, 20_000] as const;
    const results: BenchRowResult[] = [];
    // Run smallest row counts first so V8 old-space growth from 20,000-row cells does not mask
    // heapUsed deltas of 1,000-row cells, then sort output by (hosts, rowsPerHost).
    for (const rowsPerHost of rowCounts) {
      for (const hosts of hostCounts) {
        results.push(await runCell(hosts, rowsPerHost, eventSamples, httpClient, legacyMode));
      }
    }
    results.sort((a, b) => a.hosts - b.hosts || a.rowsPerHost - b.rowsPerHost);

    const tenKEvents = await runTenKEventsMemoryBench(20_000, 10_000, legacyMode);
    const relayAndPerHost = legacyMode
      ? null
      : await runRelayAndPerHostBench(20_000, httpClient, 5, 100);

    if (values.json) {
      console.log(JSON.stringify({ node: process.version, results, tenKEvents, relayAndPerHost }, null, 2));
    } else {
      console.log(`Node ${process.version}, event samples=${eventSamples}`);
      console.log(formatMarkdownTable(results));
      const beforeText = tenKEvents.memoryBeforeEventsMb !== null ? `${tenKEvents.memoryBeforeEventsMb.toFixed(2)} MiB` : 'n/a';
      const afterText = tenKEvents.memoryAfterEventsMb !== null ? `${tenKEvents.memoryAfterEventsMb.toFixed(2)} MiB` : 'n/a';
      const deltaText = tenKEvents.memoryDeltaMb !== null ? `${tenKEvents.memoryDeltaMb >= 0 ? '+' : ''}${tenKEvents.memoryDeltaMb.toFixed(2)} MiB` : 'n/a';
      console.log(
        `\n10,000 applied events (1 host x ${tenKEvents.rowsPerHost.toLocaleString('en-US')} rows): `
        + `before=${beforeText}, after=${afterText}, delta=${deltaText}`,
      );
      if (relayAndPerHost) {
        console.log(
          `Per-host GET ?hostId=host-0 (${relayAndPerHost.rowsPerHost.toLocaleString('en-US')} rows): `
          + `${relayAndPerHost.perHostGetMs.toFixed(1)} ms (block ${relayAndPerHost.perHostGetBlockMs.toFixed(1)} ms), `
          + `${(relayAndPerHost.perHostGetBytes / (1024 * 1024)).toFixed(2)} MiB (${relayAndPerHost.perHostGetBytes.toLocaleString('en-US')} B)`,
        );
        console.log(
          `Relayed delta events (1 host, ${relayAndPerHost.runningTasks} running tasks, ${relayAndPerHost.relayedEvents} events): `
          + `${relayAndPerHost.relayEventsPerSec.toFixed(0)} events/s, ${relayAndPerHost.relayPerEventUs.toFixed(1)} µs/event`,
        );
      }
    }
  } finally {
    httpClient.close();
    rmSync(emptyPlugins, { recursive: true, force: true });
    rmSync(bootHome, { recursive: true, force: true });
  }
}

await main();
