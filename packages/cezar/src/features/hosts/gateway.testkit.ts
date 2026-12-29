// Shared testkit for host gateway unit and two-server integration tests (hearsay-tools/squawk#4540).
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import {
  createServer,
  request as httpRequest,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http';
import { createServer as createTcpServer, type AddressInfo, type Server as TcpServer, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, vi } from 'vitest';
import type { HostState } from '@open-mercato/cezar-contract/hosts';
import { projectsResponseSchema } from '@open-mercato/cezar-contract/projects';
import { acquireCiResources } from '../../ci-wait/resources.ts';
import { createRunner } from '../../core/runner-registry.ts';
import { Home } from '../../home/home.ts';
import { projectPaths } from '../../project-paths.ts';
import { RunStore } from '../../runs/store.ts';
import { createApp } from '../../server/server.ts';
import { startServer } from '../../server/start-server.ts';
import { RunManager } from '../../workflows/run.ts';
import { registerProject } from '../../workspace/projects.ts';
import { createHostGatewayHttpRoute } from './gateway-routes.ts';
import type { HostGatewaySupervisor } from './gateway.ts';
import { createHostsHttpRoute } from './index.ts';
import { addHost, getHostById } from './registry.ts';
import type { HostRoutesSupervisor } from './routes.ts';
import { openTestWorkspaceSse } from './runs-index.testkit.ts';
import { hostEntryFingerprint, type HostRuntimeSnapshot, type HostSupervisorManager } from './supervisor.ts';

/** 1x1 transparent PNG bytes for testing inline raw image serving headers. */
export const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
  'base64',
);

export const SAMPLE_REMOTE_PROJECT = {
  id: 'remote-app',
  name: 'Remote App',
  root: '/srv/remote-app',
  addedAt: '2026-11-30T12:00:00.000Z',
  lastOpenedAt: '2026-11-30T12:00:00.000Z',
  source: 'local' as const,
  status: 'ok' as const,
};

export interface FakeSupervisorState {
  state: HostState;
  previousState?: HostState | undefined;
  localPort?: number | undefined;
  reason?: string | undefined;
  onEnsure?: (() => Promise<HostRuntimeSnapshot | undefined>) | undefined;
}

export class FakeHostSupervisor implements HostGatewaySupervisor, HostRoutesSupervisor {
  readonly states = new Map<string, FakeSupervisorState>();
  readonly fingerprints = new Map<string, string>();
  readonly ensureCalls: string[] = [];
  private readonly home: Home | undefined;

  constructor(home?: Home) {
    this.home = home;
  }

  setHost(hostId: string, config: FakeSupervisorState): void {
    this.states.set(hostId, config);
    if (!this.fingerprints.has(hostId) && this.home) {
      const entry = getHostById(this.home, hostId).host;
      if (entry) this.fingerprints.set(hostId, hostEntryFingerprint(entry));
    }
  }

  trackFingerprint(hostId: string, fingerprint: string): void {
    this.fingerprints.set(hostId, fingerprint);
  }

  isRunning(): boolean {
    return true;
  }

  reconcile(): void {
    // No-op in fake stand-in.
  }

  getState(hostId: string): HostRuntimeSnapshot | undefined {
    const entry = this.states.get(hostId);
    if (!entry) return undefined;
    return {
      hostId,
      state: entry.state,
      ...(entry.previousState !== undefined ? { previousState: entry.previousState } : {}),
      ...(entry.reason !== undefined ? { reason: entry.reason } : {}),
      ...(entry.localPort !== undefined ? { localPort: entry.localPort } : {}),
      updatedAt: '2026-11-30T12:00:00.000Z',
    };
  }

  getTunnelPort(hostId: string): number | undefined {
    const entry = this.states.get(hostId);
    if (!entry || entry.state !== 'connected') return undefined;
    return entry.localPort;
  }

  getTrackedFingerprint(hostId: string): string | undefined {
    return this.fingerprints.get(hostId);
  }

  async ensureConnected(hostId: string): Promise<HostRuntimeSnapshot | undefined> {
    this.ensureCalls.push(hostId);
    const entry = this.states.get(hostId);
    if (!entry) return undefined;
    if (entry.onEnsure) return entry.onEnsure();
    return this.getState(hostId);
  }
}

export interface GatewayAppOptions {
  connectTimeoutMs?: number | undefined;
  uploadIdleTimeoutMs?: number | undefined;
  readHeadersTimeoutMs?: number | undefined;
  mutationHeadersTimeoutMs?: number | undefined;
  hostProjectsDeadline?: ((hostId: string) => AbortSignal) | undefined;
}

export interface RunView {
  id: string;
  status: string;
  worktreePath?: string | null;
  waits?: Array<{
    kind: string;
    phase: string;
    questions?: Array<{ question: string }>;
  }>;
}

async function closeHttpServer(server: Server): Promise<void> {
  await new Promise<void>((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections();
  });
}

async function waitListening(server: ReturnType<typeof startServer>): Promise<number> {
  if (!server.listening) {
    await new Promise<void>((resolve) => server.once('listening', resolve));
  }
  return (server.address() as AddressInfo).port;
}

/** Resolves when the server knows the `git` details of all its projects: a late `git` announces them. */
export async function waitForProjectDetails(origin: string): Promise<void> {
  const feed = await openTestWorkspaceSse(origin, false);
  const pendingIds = async () => {
    const response = await fetch(`${origin}/api/v1/projects`);
    const { projects } = projectsResponseSchema.parse(await response.json());
    return projects.filter((project) => project.detailsPending).map((project) => project.id);
  };
  try {
    for (const id of await pendingIds()) {
      await feed.waitFor((frame) => frame.event === 'project-updated' && JSON.parse(frame.data).id === id);
    }
    expect(await pendingIds(), 'projects without details after their project-updated event').toEqual([]);
  } finally {
    feed.close();
  }
}

/** Shared resource manager for gateway unit and integration tests. */
export class GatewayTestRig {
  readonly dirs: string[] = [];
  readonly rawServers: Server[] = [];
  readonly tcpServers: Array<{ server: TcpServer; destroySockets: () => void }> = [];
  readonly managers: HostSupervisorManager[] = [];
  readonly squawkServers: Array<ReturnType<typeof startServer>> = [];
  readonly stores: RunStore[] = [];
  private readonly prevHsqRemote = process.env.HSQ_REMOTE;

  resetRemoteEnv(): void {
    delete process.env.HSQ_REMOTE;
  }

  makeTempDir(prefix: string): string {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
    this.dirs.push(dir);
    return dir;
  }

  makeHomeAndStore(): { home: Home; repoRoot: string; store: RunStore } {
    const homeDir = this.makeTempDir('hsq-gw-home-');
    const repoRoot = this.makeTempDir('hsq-gw-repo-');
    mkdirSync(projectPaths(repoRoot).write, { recursive: true });
    const home = Home.sandbox(homeDir);
    const store = RunStore.open(projectPaths(repoRoot).write);
    this.stores.push(store);
    return { home, repoRoot, store };
  }

  makeGitRepo(name: string): string {
    const parent = this.makeTempDir('hsq-gw-int-repo-');
    const dir = join(parent, name);
    mkdirSync(dir, { recursive: true });
    execFileSync('git', ['init', '-q', '-b', 'main', dir]);
    writeFileSync(join(dir, 'README.md'), `# ${name}\n`, 'utf8');
    execFileSync('git', ['-C', dir, 'add', 'README.md']);
    execFileSync('git', [
      '-C', dir, '-c', 'user.email=test@example.com', '-c', 'user.name=Test',
      'commit', '-q', '-m', 'init',
    ]);
    return dir;
  }

  async startStubHttpServer(
    handler: (req: IncomingMessage, res: ServerResponse) => void,
  ): Promise<{ server: Server; port: number }> {
    const server = createServer(handler);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    this.rawServers.push(server);
    return { server, port: (server.address() as AddressInfo).port };
  }

  async startSilentTcpServer(): Promise<{ port: number; destroySockets: () => void }> {
    const sockets = new Set<Socket>();
    const server = createTcpServer((sock) => {
      sock.pause();
      sockets.add(sock);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const destroySockets = () => {
      for (const sock of sockets) sock.destroy();
    };
    this.tcpServers.push({ server, destroySockets });
    return {
      port: (server.address() as AddressInfo).port,
      destroySockets,
    };
  }

  makeApp(
    home: Home,
    repoRoot: string,
    store: RunStore,
    supervisor: HostGatewaySupervisor & HostRoutesSupervisor,
    options: GatewayAppOptions = {},
  ) {
    return createApp({
      home,
      repoRoot,
      store,
      manager: {} as RunManager,
      version: '0.19.0-test',
      httpRoutes: [
        createHostsHttpRoute({
          supervisorManager: supervisor,
          hostProjectsDeadline: options.hostProjectsDeadline,
        }),
        createHostGatewayHttpRoute({
          supervisor,
          connectTimeoutMs: options.connectTimeoutMs,
          uploadIdleTimeoutMs: options.uploadIdleTimeoutMs,
          readHeadersTimeoutMs: options.readHeadersTimeoutMs,
          mutationHeadersTimeoutMs: options.mutationHeadersTimeoutMs,
        }),
      ],
    });
  }

  async makeHostApp(
    hostId: string,
    supervisorState: FakeSupervisorState,
    options: GatewayAppOptions & { sshAlias?: string; label?: string } = {},
  ) {
    const { home, repoRoot, store } = this.makeHomeAndStore();
    const supervisor = new FakeHostSupervisor(home);
    addHost(home, { id: hostId, sshAlias: options.sshAlias ?? hostId, label: options.label ?? hostId });
    supervisor.setHost(hostId, supervisorState);
    const app = this.makeApp(home, repoRoot, store, supervisor, options);
    return { home, repoRoot, store, supervisor, app };
  }

  async makeConnectedApp(
    handler: (req: IncomingMessage, res: ServerResponse) => void,
    options: GatewayAppOptions & { hostId?: string } = {},
  ) {
    const hostId = options.hostId ?? 'box-1';
    const upstream = await this.startStubHttpServer(handler);
    const ctx = await this.makeHostApp(hostId, { state: 'connected', localPort: upstream.port }, options);
    return { ...ctx, upstream };
  }

  async startGatewayHttpServer(
    home: Home,
    repoRoot: string,
    store: RunStore,
    supervisor: HostGatewaySupervisor & HostRoutesSupervisor,
  ): Promise<{ server: ReturnType<typeof startServer>; port: number }> {
    const server = startServer(
      {
        home,
        repoRoot,
        store,
        manager: {} as RunManager,
        version: '0.19.0-test',
        httpRoutes: [
          createHostsHttpRoute({ supervisorManager: supervisor }),
          createHostGatewayHttpRoute({ supervisor }),
        ],
      },
      0,
    );
    this.squawkServers.push(server);
    return { server, port: await waitListening(server) };
  }

  async startTwoServerGatewayFixture(options: { localRemote?: string; remoteRemote?: string } = {}) {
    const mainHome = Home.sandbox(this.makeTempDir('hsq-gw-main-home-'));
    const remoteHome = Home.sandbox(this.makeTempDir('hsq-gw-remote-home-'));
    const localRepo = this.makeGitRepo('local-repo');
    const remoteRepo = this.makeGitRepo('remote-repo');
    if (options.localRemote) {
      execFileSync('git', ['remote', 'add', 'origin', options.localRemote], { cwd: localRepo });
    }
    if (options.remoteRemote) {
      execFileSync('git', ['remote', 'add', 'origin', options.remoteRemote], { cwd: remoteRepo });
    }

    const remoteProject = await registerProject(remoteRepo, 'local', remoteHome);
    let remoteStore: RunStore | undefined;
    const remoteServer = startServer(
      {
        home: remoteHome,
        version: '0.19.0-test',
        createRunner,
        createManager: (store, root, options) => {
          if (root === remoteRepo) remoteStore = store;
          return new RunManager(store, root, { ...options, acquireCiResources });
        },
        detectEnvironment: async () => [],
      },
      0,
    );
    this.squawkServers.push(remoteServer);
    const remotePort = await waitListening(remoteServer);

    const localProject = await registerProject(localRepo, 'local', mainHome);
    mkdirSync(projectPaths(localRepo).write, { recursive: true });
    const localStore = RunStore.open(projectPaths(localRepo).write);
    this.stores.push(localStore);
    const localStartRun = vi.fn(() => {
      throw new Error('Server A startRun must never be invoked for a remote host task');
    });
    const localManager = {
      startRun: localStartRun,
      isActive: () => false,
      sendMessage: vi.fn(() => false),
    } as unknown as RunManager;

    addHost(mainHome, { id: 'remote-b', sshAlias: 'remote-b.internal', label: 'Remote B' });
    const supervisor = new FakeHostSupervisor(mainHome);
    supervisor.setHost('remote-b', { state: 'connected', localPort: remotePort });

    const mainServer = startServer(
      {
        home: mainHome,
        repoRoot: localRepo,
        bootProjectId: localProject.id,
        store: localStore,
        manager: localManager,
        version: '0.19.0-test',
        httpRoutes: [
          createHostsHttpRoute({ supervisorManager: supervisor }),
          createHostGatewayHttpRoute({ supervisor }),
        ],
        detectEnvironment: async () => [],
      },
      0,
    );
    this.squawkServers.push(mainServer);
    const mainPort = await waitListening(mainServer);
    const mainOrigin = `http://127.0.0.1:${mainPort}`;
    const mainRequestPaths: string[] = [];
    mainServer.on('request', (req) => { mainRequestPaths.push(req.url ?? ''); });

    return {
      mainOrigin,
      remoteOrigin: `http://127.0.0.1:${remotePort}`,
      gwBase: `${mainOrigin}/api/v1/hosts/remote-b/api/v1`,
      localProject,
      remoteProject,
      remoteRepo,
      remoteStore: () => {
        if (!remoteStore) throw Error('Open the remote project first');
        return remoteStore;
      },
      localStartRun,
      localStore,
      mainRequestPaths,
    };
  }

  async cleanup(): Promise<void> {
    while (this.managers.length > 0) await this.managers.pop()!.stop();
    while (this.squawkServers.length > 0) await this.squawkServers.pop()!.shutdownForRestart();
    while (this.rawServers.length > 0) await closeHttpServer(this.rawServers.pop()!);
    while (this.tcpServers.length > 0) {
      const entry = this.tcpServers.pop()!;
      entry.destroySockets();
      await new Promise<void>((resolve) => entry.server.close(() => resolve()));
    }
    while (this.stores.length > 0) this.stores.pop()!.close();
    while (this.dirs.length > 0) rmSync(this.dirs.pop()!, { recursive: true, force: true });
    if (this.prevHsqRemote === undefined) delete process.env.HSQ_REMOTE;
    else process.env.HSQ_REMOTE = this.prevHsqRemote;
  }
}

export function streamChunkedUpload(
  port: number,
  path: string,
  totalBytes: number,
  firstChunkReceivedByRemote: Promise<void>,
): Promise<{ status: number; body: string }> {
  const chunk = Buffer.alloc(256 * 1024, 0x61);
  return new Promise<{ status: number; body: string }>((resolve, reject) => {
    const req = httpRequest(
      {
        hostname: '127.0.0.1',
        port,
        method: 'POST',
        path,
        headers: { 'content-type': 'application/octet-stream', 'transfer-encoding': 'chunked' },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (buf: Buffer) => chunks.push(buf));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }));
      },
    );
    req.on('error', reject);
    req.write(Buffer.alloc(64 * 1024, 0x61));
    void firstChunkReceivedByRemote.then(() => {
      let sent = 64 * 1024;
      const pump = () => {
        while (sent < totalBytes) {
          const remaining = totalBytes - sent;
          const slice = remaining >= chunk.byteLength ? chunk : chunk.subarray(0, remaining);
          sent += slice.byteLength;
          if (!req.write(slice)) {
            req.once('drain', pump);
            return;
          }
        }
        req.end();
      };
      pump();
    });
  });
}

export function waitForSupervisorSignal(
  manager: HostSupervisorManager,
  predicate: (state: HostState) => boolean,
  errorMessage: string,
  timeoutMs = 2_000,
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    // bound: stubbed fake-SSH or 250 ms backoff signal settles well within timeoutMs.
    let off: () => void = () => undefined;
    const limit = setTimeout(() => {
      off();
      reject(new Error(errorMessage));
    }, timeoutMs);
    off = manager.onStateChange((ev) => {
      if (predicate(ev.state)) {
        clearTimeout(limit);
        off();
        resolve();
      }
    });
  });
}
