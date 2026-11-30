// real-clock: runs two real Squawk HTTP servers in one process tree with HSQ_DRY_RUN=1 mock agents
import '../../built-in-run-slots.testkit.ts';
import '../../built-in-wait-kinds.testkit.ts';
import { sealTestRunners } from '../../core/runner-registry.testkit.ts';
import { claudeRunner } from '../../runners/claude/definition.ts';
sealTestRunners(claudeRunner);

import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { healthResponseSchema } from '@open-mercato/cezar-contract/health';
import { hostsProjectsResponseSchema } from '@open-mercato/cezar-contract/hosts';
import { acquireCiResources } from '../../ci-wait/resources.ts';
import { createRunner } from '../../core/runner-registry.ts';
import { Home } from '../../home/home.ts';
import { projectPaths } from '../../project-paths.ts';
import { RunStore } from '../../runs/store.ts';
import { startServer } from '../../server/start-server.ts';
import { artifactDirectory, publishArtifact } from '../../task-files/artifact-kind.ts';
import { RunManager } from '../../workflows/run.ts';
import { registerProject } from '../../workspace/projects.ts';
import { createHostGatewayHttpRoute } from './gateway-routes.ts';
import type { HostGatewaySupervisor } from './gateway.ts';
import { createHostsHttpRoute } from './index.ts';
import { addHost } from './registry.ts';
import type { HostRoutesSupervisor } from './routes.ts';
import type { HostRuntimeSnapshot } from './supervisor.ts';

// 1x1 transparent PNG bytes for testing inline raw image serving headers.
const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
  'base64',
);

interface RunView {
  id: string;
  status: string;
  worktreePath?: string | null;
  waits?: Array<{
    kind: string;
    phase: string;
    questions?: Array<{ question: string }>;
  }>;
}

function makeStandInSupervisor(hostId: string, remotePort: number): HostGatewaySupervisor & HostRoutesSupervisor {
  const snapshot: HostRuntimeSnapshot = {
    hostId,
    state: 'connected',
    localPort: remotePort,
    updatedAt: '2026-11-30T12:00:00.000Z',
  };
  return {
    isRunning: () => true,
    reconcile: () => undefined,
    getState: (id) => (id === hostId ? snapshot : undefined),
    getTunnelPort: (id) => (id === hostId ? remotePort : undefined),
    ensureConnected: async (id) => (id === hostId ? snapshot : undefined),
  };
}

async function waitForRunCondition(
  url: string,
  predicate: (run: RunView) => boolean,
  timeoutMs = 20_000,
): Promise<RunView> {
  // bound: HSQ_DRY_RUN mock agent settles a turn well within 20 s even on a loaded CI runner.
  const deadline = Date.now() + timeoutMs;
  let last: RunView | undefined;
  while (Date.now() < deadline) {
    const res = await fetch(url);
    expect(res.status).toBe(200);
    last = (await res.json()) as RunView;
    if (predicate(last)) return last;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`Timed out waiting for run condition at ${url}; last state=${JSON.stringify(last)}`);
}

describe('two-server host gateway integration (hearsay-tools/squawk#4540)', () => {
  const dirs: string[] = [];
  const servers: Array<ReturnType<typeof startServer>> = [];
  const stores: RunStore[] = [];

  const makeTempDir = (prefix: string): string => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
    dirs.push(dir);
    return dir;
  };

  const makeGitRepo = (name: string): string => {
    const parent = makeTempDir('hsq-gw-int-repo-');
    const dir = join(parent, name);
    mkdirSync(dir, { recursive: true });
    execFileSync('git', ['init', '-q', '-b', 'main', dir]);
    writeFileSync(join(dir, 'README.md'), `# ${name}\n`, 'utf8');
    execFileSync('git', ['-C', dir, 'add', 'README.md']);
    execFileSync('git', [
      '-C',
      dir,
      '-c',
      'user.email=test@example.com',
      '-c',
      'user.name=Test',
      'commit',
      '-q',
      '-m',
      'init',
    ]);
    return dir;
  };

  afterEach(async () => {
    vi.unstubAllEnvs();
    while (servers.length > 0) {
      await servers.pop()!.shutdownForRestart();
    }
    while (stores.length > 0) {
      stores.pop()!.close();
    }
    while (dirs.length > 0) {
      rmSync(dirs.pop()!, { recursive: true, force: true });
    }
  });

  it(
    'runs the full task flow (create -> ask -> answer -> diff + sandboxed files) on server B through server A gateway without touching server A task routes',
    { timeout: 45_000 },
    async () => {
      vi.stubEnv('HSQ_DRY_RUN', '1');
      vi.stubEnv('CEZ_DRY_RUN', '1');
      vi.stubEnv('CEZ_AUTONAME', '0');
      vi.stubEnv('HSQ_REMOTE', '1');

      const mainHome = Home.sandbox(makeTempDir('hsq-gw-main-home-'));
      const remoteHome = Home.sandbox(makeTempDir('hsq-gw-remote-home-'));
      const localRepo = makeGitRepo('local-repo');
      const remoteRepo = makeGitRepo('remote-repo');

      // Server B: hosted mode (`HSQ_REMOTE=1`), `--no-project` (no boot project), with one registered project.
      const remoteProject = await registerProject(remoteRepo, 'local', remoteHome);
      const remoteServer = startServer(
        {
          home: remoteHome,
          version: '0.19.0-test',
          createRunner,
          createManager: (store, root, options) =>
            new RunManager(store, root, { ...options, acquireCiResources }),
          detectEnvironment: async () => [],
        },
        0,
      );
      servers.push(remoteServer);
      if (!remoteServer.listening) {
        await new Promise<void>((resolve) => remoteServer.once('listening', resolve));
      }
      const remotePort = (remoteServer.address() as AddressInfo).port;

      // Server A: main server with its own local project + spy RunManager + stand-in tunnel port to Server B.
      const localProject = await registerProject(localRepo, 'local', mainHome);
      mkdirSync(projectPaths(localRepo).write, { recursive: true });
      const localStore = RunStore.open(projectPaths(localRepo).write);
      stores.push(localStore);
      const localStartRun = vi.fn(() => {
        throw new Error('Server A startRun must never be invoked for a remote host task');
      });
      const localManager = {
        startRun: localStartRun,
        isActive: () => false,
        sendMessage: vi.fn(() => false),
      } as unknown as RunManager;

      addHost(mainHome, { id: 'remote-b', sshAlias: 'remote-b.internal', label: 'Remote B' });
      const supervisor = makeStandInSupervisor('remote-b', remotePort);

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
      servers.push(mainServer);
      if (!mainServer.listening) {
        await new Promise<void>((resolve) => mainServer.once('listening', resolve));
      }
      const mainPort = (mainServer.address() as AddressInfo).port;
      const mainOrigin = `http://127.0.0.1:${mainPort}`;
      const gwBase = `${mainOrigin}/api/v1/hosts/remote-b/api/v1`;

      // Record every HTTP request path hitting Server A so we can prove zero hit its own task routes.
      const mainRequestPaths: string[] = [];
      mainServer.on('request', (req) => {
        mainRequestPaths.push(req.url ?? '');
      });

      // 1. Remote health through gateway: hosted mode, no boot project, and CORS header dropped.
      const healthRes = await fetch(`${gwBase}/health`);
      expect(healthRes.status).toBe(200);
      expect(healthRes.headers.get('access-control-allow-origin')).toBeNull();
      const health = healthResponseSchema.parse(await healthRes.json());
      expect(health.bootProject).toBeNull();
      expect(health.capabilities.localHandoff).toBe(false);
      expect(health.capabilities.settingsAdmin).toBe(false);

      // 2. GET /api/v1/hosts/projects returns both local and remote projects (works without settingsAdmin).
      const hostsProjectsRes = await fetch(`${mainOrigin}/api/v1/hosts/projects`);
      expect(hostsProjectsRes.status).toBe(200);
      const rawHostsProjects = await hostsProjectsRes.json() as { hosts: Array<Record<string, unknown>> };
      const hostsProjects = hostsProjectsResponseSchema.parse(rawHostsProjects);
      expect(hostsProjects.local.projects.map((p) => p.id)).toContain(localProject.id);
      expect(hostsProjects.hosts).toHaveLength(1);
      expect(hostsProjects.hosts[0]?.id).toBe('remote-b');
      expect(hostsProjects.hosts[0]?.state).toBe('connected');
      expect(hostsProjects.hosts[0]?.projects?.map((p) => p.id)).toEqual([remoteProject.id]);
      expect(Object.keys(rawHostsProjects.hosts[0]!).sort()).toEqual(['id', 'label', 'projects', 'state']);

      // 3. Create task on Server B through the gateway (mock:cezar-ask + mock:resume-cezar-done).
      const createRes = await fetch(`${gwBase}/p/${remoteProject.id}/runs`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: mainOrigin,
          cookie: 'session=must-not-cross',
          authorization: 'Bearer must-not-cross',
        },
        body: JSON.stringify({
          workflow: 'quick-task',
          task: 'mock:cezar-ask mock:resume-cezar-done',
          runner: 'claude',
        }),
      });
      const createText = await createRes.text();
      expect(createRes.status, createText).toBe(201);
      const created = JSON.parse(createText) as { id: string };
      const runId = created.id;
      expect(runId).toBeTruthy();

      // 4. Open SSE stream on the run through the gateway and confirm anti-buffering headers pass through.
      const sseAbort = new AbortController();
      const sseRes = await fetch(`${gwBase}/p/${remoteProject.id}/runs/${runId}/events`, {
        signal: sseAbort.signal,
      });
      expect(sseRes.status).toBe(200);
      expect(sseRes.headers.get('content-type')).toContain('text/event-stream');
      expect(sseRes.headers.get('cache-control')).toBe('no-cache, no-transform');
      expect(sseRes.headers.get('x-accel-buffering')).toBe('no');
      const sseReader = sseRes.body!.getReader();
      const firstSse = await sseReader.read();
      expect(firstSse.done).toBe(false);
      sseAbort.abort();
      await sseReader.cancel().catch(() => undefined);

      // 5. Wait until the mock agent asks its question on Server B.
      const waitingRun = await waitForRunCondition(
        `${gwBase}/p/${remoteProject.id}/runs/${runId}`,
        (run) =>
          run.status === 'waiting'
          && Boolean(run.waits?.some((w) => w.kind === 'human' && w.phase === 'open' && (w.questions?.length ?? 0) > 0)),
      );
      const humanWait = waitingRun.waits?.find((w) => w.kind === 'human' && w.phase === 'open');
      expect(humanWait?.questions?.[0]?.question).toContain('Which test library?');

      // 6. Deliver the answer through the gateway.
      const answerRes = await fetch(`${gwBase}/p/${remoteProject.id}/runs/${runId}/messages`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: mainOrigin },
        body: JSON.stringify({ text: 'Library: Vitest' }),
      });
      expect(answerRes.status).toBe(200);
      expect(await answerRes.json()).toEqual({ delivered: true });

      // 7. Wait until the run completes into review on Server B.
      const finishedRun = await waitForRunCondition(
        `${gwBase}/p/${remoteProject.id}/runs/${runId}`,
        (run) => run.status === 'review' || run.status === 'done',
      );
      expect(finishedRun.worktreePath).toBeTruthy();

      // 8. Read the diff through the gateway: contains notes.md written on Server B.
      const diffRes = await fetch(`${gwBase}/p/${remoteProject.id}/runs/${runId}/diff`);
      expect(diffRes.status).toBe(200);
      const diffText = await diffRes.text();
      expect(diffText).toContain('notes.md');

      // 9. Read a worktree image file AND a published HTML artifact through the gateway:
      // exact sandbox CSP and X-Content-Type-Options security headers must arrive intact.
      writeFileSync(join(finishedRun.worktreePath!, 'shot.png'), TINY_PNG);
      const rawFileRes = await fetch(
        `${gwBase}/p/${remoteProject.id}/runs/${runId}/files?path=shot.png&raw=1`,
      );
      expect(rawFileRes.status).toBe(200);
      expect(rawFileRes.headers.get('content-type')).toBe('image/png');
      expect(rawFileRes.headers.get('x-content-type-options')).toBe('nosniff');
      expect(rawFileRes.headers.get('content-security-policy')).toBe(
        "default-src 'none'; style-src 'unsafe-inline'; sandbox",
      );

      const htmlSource = join(makeTempDir('hsq-gw-artifact-'), 'report.html');
      writeFileSync(htmlSource, '<!doctype html><script>alert(1)</script>', 'utf8');
      const published = await publishArtifact(
        artifactDirectory(projectPaths(remoteRepo).write, runId),
        runId,
        htmlSource,
      );
      const artifactRes = await fetch(
        `${gwBase}/p/${remoteProject.id}/runs/${runId}/artifacts/${published.id}/download`,
      );
      expect(artifactRes.status).toBe(200);
      expect(artifactRes.headers.get('x-content-type-options')).toBe('nosniff');
      expect(artifactRes.headers.get('content-security-policy')).toBe("default-src 'none'; sandbox");
      expect(await artifactRes.text()).toContain('<script>alert(1)</script>');

      // 10. Prove zero requests reached Server A's own task routes.
      expect(localStartRun).not.toHaveBeenCalled();
      expect(localStore.queries.listRuns()).toEqual([]);
      expect(
        mainRequestPaths.filter((p) => p.startsWith('/api/v1/runs') || p.startsWith('/api/v1/p/')),
      ).toEqual([]);
    },
  );
});
