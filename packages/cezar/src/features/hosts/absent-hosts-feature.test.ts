import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RunManager } from '../../workflows/run.ts';

describe('bundled hosts feature registration and absent-feature boot (hearsay-tools/squawk#4537)', () => {
  let root: string;
  let emptyFeatures: string;
  let emptyHost: string;

  beforeEach(() => {
    vi.resetModules();
    root = mkdtempSync(join(tmpdir(), 'hsq-absent-hosts-'));
    emptyFeatures = mkdtempSync(join(root, 'features-'));
    emptyHost = mkdtempSync(join(root, 'host-'));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it('registers hosts as a bundled plugin and lists it in hsq plugins and hsq --help', async () => {
    const { bootRuntime } = await import('../../boot.ts');
    await bootRuntime({ pluginsDir: emptyHost });

    const { pluginLoadReport } = await import('../../plugin/loader.ts');
    const { formatPluginReport } = await import('../../plugin/cli.ts');
    const report = pluginLoadReport();
    expect(report.failed).toEqual([]);
    const hostsPlugin = report.loaded.find((entry) => entry.name === 'hosts');
    expect(hostsPlugin).toBeDefined();
    expect(hostsPlugin?.source).toBe('bundled');
    expect(hostsPlugin?.contributions.cliCommands).toEqual(['host', 'host-server']);
    expect(hostsPlugin?.contributions.httpRoutes).toEqual(['hosts', 'hosts-gateway']);
    expect(hostsPlugin?.contributions.serverHooks).toEqual(['hosts']);

    const formatted = formatPluginReport(report);
    expect(formatted).toContain('hosts');
    expect(formatted).toContain('bundled');

    const { testHome } = await import('../../home/test-home.testkit.ts');
    const { defaultCliDeps, main } = await import('../../cli-dispatch.ts');
    const log = vi.fn();
    const processStub = {
      argv: ['/bin/node', '/bin/hsq', '--help'],
      env: {},
      cwd: () => root,
      exitCode: undefined as number | undefined,
    };
    await main({
      ...defaultCliDeps,
      process: processStub as unknown as NodeJS.Process,
      console: { log, error: vi.fn(), warn: vi.fn() } as unknown as Console,
      resolveCliHome: () => testHome(),
      prepareOperatorHome: () => testHome(),
      getRepoInfo: vi.fn().mockResolvedValue(null),
      readOwnVersion: () => '0.0.0-test',
      serveCommand: vi.fn(),
      serverCommand: vi.fn(),
      runCommand: vi.fn(),
      initCommand: vi.fn(),
    });
    expect(log).toHaveBeenCalledWith(expect.stringContaining('hsq host'));
  });

  it('boots cleanly when features/hosts/ is absent, omits hosts from plugins and help, and serves identity without /api/v1/hosts', async () => {
    const { bootRuntime } = await import('../../boot.ts');
    await bootRuntime({ bundledFeaturesDir: emptyFeatures, pluginsDir: emptyHost });

    const { pluginLoadReport } = await import('../../plugin/loader.ts');
    const { formatPluginReport } = await import('../../plugin/cli.ts');
    const report = pluginLoadReport();
    expect(report.failed).toEqual([]);
    expect(report.loaded.map((entry) => entry.name)).not.toContain('hosts');
    expect(formatPluginReport(report)).not.toMatch(/^\s+hosts\s+/m);

    const { testHome } = await import('../../home/test-home.testkit.ts');
    const { defaultCliDeps, main } = await import('../../cli-dispatch.ts');
    const log = vi.fn();
    const error = vi.fn();
    const processStub = {
      argv: ['/bin/node', '/bin/hsq', 'host'],
      env: {},
      cwd: () => root,
      exitCode: undefined as number | undefined,
    };
    await main({
      ...defaultCliDeps,
      process: processStub as unknown as NodeJS.Process,
      console: { log, error, warn: vi.fn() } as unknown as Console,
      resolveCliHome: () => testHome(),
      prepareOperatorHome: () => testHome(),
      getRepoInfo: vi.fn().mockResolvedValue(null),
      readOwnVersion: () => '0.0.0-test',
      serveCommand: vi.fn(),
      serverCommand: vi.fn(),
      runCommand: vi.fn(),
      initCommand: vi.fn(),
    });
    expect(processStub.exitCode).toBe(1);
    expect(error).toHaveBeenCalledWith(expect.stringContaining('unknown command: host'));

    // Server still boots and answers /api/v1/workspace/identity while /api/v1/hosts is 404.
    const repoRoot = mkdtempSync(join(root, 'repo-'));
    mkdirSync(join(repoRoot, '.ai/squawk'), { recursive: true });
    const { RunStore } = await import('../../runs/store.ts');
    const { createApp } = await import('../../server/server.ts');
    const { apiRequest } = await import('../../server/loopback-request.testkit.ts');
    const store = RunStore.open(join(repoRoot, '.ai/squawk'));
    try {
      const app = createApp({
        home: testHome(),
        repoRoot,
        store,
        manager: {} as RunManager,
        version: '0.19.0-test',
      });
      expect((await apiRequest(app, '/api/v1/hosts')).status).toBe(404);
      expect((await apiRequest(app, '/api/v1/hosts/projects')).status).toBe(404);
      expect((await apiRequest(app, '/api/v1/hosts/runs-index')).status).toBe(404);
      expect((await apiRequest(app, '/api/v1/hosts/runs-search?q=ab')).status).toBe(404);
      expect((await apiRequest(app, '/api/v1/hosts/box1/api/v1/health')).status).toBe(404);
      const identity = await apiRequest(app, '/api/v1/workspace/identity');
      expect(identity.status).toBe(200);
      expect(await identity.json()).toMatchObject({ version: '0.19.0-test' });
    } finally {
      store.persistence.flush();
    }
  });
});
