import { builtinModules } from 'node:module';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { parse } from '@babel/parser';
import { build } from 'esbuild';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { registerCapability, registeredCapabilities, sealCapabilities, type CapabilityContext } from '../core/capability-registry.ts';
import { sealCockpitPlaces, createCockpitPlaces } from '../core/cockpit-places/index.ts';
import { registeredHttpRoutes, sealHttpRoutes } from '../core/http-route-registry.ts';
import { registeredLiveTopics, sealLiveTopics } from '../core/live-topic-registry.ts';
import { registeredServerHooks, sealServerHooks } from '../core/server-hook-registry.ts';
import { testHome } from '../home/test-home.testkit.ts';
import { repoRoot } from '../lint/source-rule.ts';
import type { RunLifecycleHandlers } from '../runs/lifecycle.ts';
import { registerRunLifecycleListener, sealRunLifecycleListeners } from '../runs/lifecycle-registry.ts';
import reports from '../../../../plugins/reports/src/index.ts';
import { createApp } from '../server/server.ts';
import type { SquawkPlugin, SquawkPluginApi } from './api.ts';
import { RUN_STATUS } from '@open-mercato/cezar-contract/test-factories.testkit';
import { createPluginTestHost, type PluginTestHost, type PluginTestLiveTopic } from './test-kit.ts';

// The real server seals every process-wide registry at boot. The kit must work beside it and add nothing to it.
sealHttpRoutes();
sealServerHooks();
sealLiveTopics();
const processWideContexts: CapabilityContext[] = [];
registerCapability({ name: 'process-wide', evaluate: context => { processWideContexts.push(context); return true; } });
sealCapabilities();
sealCockpitPlaces();
const processWideRuns: string[] = [];
registerRunLifecycleListener({ 'run.created': ({ run }) => { processWideRuns.push(run.id); } });
sealRunLifecycleListeners();

const hosts: PluginTestHost[] = [];
async function host(plugin = reports): Promise<PluginTestHost> {
  const created = await createPluginTestHost(plugin);
  hosts.push(created);
  return created;
}
afterEach(async () => { vi.restoreAllMocks(); for (const item of hosts.splice(0)) await item.close(); });

const report = (title: string) => `<!doctype html><title>${title}</title><p>report</p>`;

async function frameOf(topic: PluginTestLiveTopic, type: string): Promise<Record<string, unknown>> {
  for (;;) {
    const frame = await topic.next() as Record<string, unknown>;
    if (frame.type === type) return frame;
  }
}

/** Every file and its size below `root`, for a before/after comparison. */
function tree(root: string): Record<string, number> {
  const files: Record<string, number> = {};
  if (!existsSync(root)) return files;
  for (const entry of readdirSync(root, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const path = join(entry.parentPath, entry.name);
    files[relative(root, path)] = statSync(path).size;
  }
  return files;
}

describe('createPluginTestHost with the bundled Reports plugin', () => {
  it('serves its project routes from the staged route bundle', async () => {
    const kit = await host();
    const project = await kit.createProject();
    const run = await kit.seedRun({ title: 'Source task' });
    const artifact = await kit.publishArtifact(run.id, { name: 'analysis.html', content: report('Quarterly results') });
    await kit.publishArtifact(run.id, { name: 'notes.txt', content: 'not a report' });
    await kit.setRunStatus(run.id, 'done');

    const listed = await kit.request(`/api/v1/p/${project.id}/reports`);
    expect(listed.status).toBe(200);
    expect(await listed.json()).toEqual({
      reports: [expect.objectContaining({ id: artifact.id, runId: run.id, title: 'Quarterly results', taskTitle: 'Source task', taskStatus: 'done' })],
      total: 1,
      nextCursor: null,
    });
    const state = await kit.request('/api/v1/p/default/reports/state');
    expect(state.status).toBe(200);
    expect(await state.json()).toEqual({ epoch: expect.any(String), generation: expect.any(Number), metadataGeneration: expect.any(Number) });
    expect((await kit.request('/api/v1/p/default/reports?limit=0')).status).toBe(400);
    expect((await kit.request('/api/v1/p/another-project/reports')).status).toBe(404);
  });

  it('groups republished versions of one file name', async () => {
    const kit = await host();
    await kit.createProject();
    const run = await kit.seedRun();
    const first = await kit.publishArtifact(run.id, { name: 'plan.html', content: report('Plan v1') });
    const second = await kit.publishArtifact(run.id, { name: 'plan.html', content: report('Plan v2') });
    const keyed = await kit.publishArtifact(run.id, { name: 'other.html', content: report('Keyed'), key: 'release' });
    const body = await (await kit.request(`/api/v1/p/default/reports?runId=${run.id}`)).json() as { reports: Array<Record<string, unknown>> };
    expect(body.reports).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: second.id, title: 'Plan v2', versionCount: 2, versionIds: [first.id, second.id] }),
      expect.objectContaining({ id: keyed.id, groupKey: 'key:release', versionCount: 1 }),
    ]));
  });

  it('publishes the snapshot, content and metadata frames of its live topic', async () => {
    const kit = await host();
    const project = await kit.createProject();
    const topic = await kit.subscribeLiveTopic(`reports:project:${project.id}`);
    const snapshot = await topic.next();
    expect(snapshot).toEqual({ type: 'snapshot', epoch: expect.any(String), generation: 0, metadataGeneration: 0 });

    const run = await kit.seedRun({ title: 'Live task' });
    await kit.publishArtifact(run.id, { name: 'live.html', content: report('Live report') });
    await kit.setRunStatus(run.id, 'done');
    expect(await frameOf(topic, 'content')).toMatchObject({ epoch: (snapshot as { epoch: string }).epoch, generation: 1 });

    await kit.updateRunTitle(run.id, 'Renamed task');
    expect(await frameOf(topic, 'metadata')).toMatchObject({ runs: [{ runId: run.id, taskTitle: 'Renamed task', taskStatus: 'done' }] });
    topic.close();
    await expect(kit.subscribeLiveTopic('reports:project:another-project')).rejects.toThrow('does not serve');
    await expect(kit.subscribeLiveTopic('unknown:workspace')).rejects.toThrow('no live topic');
  });

  it('evaluates its task tab, navigation, screen, components and capability', async () => {
    const kit = await host();
    await kit.createProject();
    const run = await kit.seedRun();
    const artifact = await kit.publishArtifact(run.id, { name: 'tab.html', content: report('Tab report') });
    expect(await kit.taskTabs(run.id)).toEqual([{
      id: 'reports', label: 'Reports', icon: 'file-text', targetKind: 'artifact',
      tabs: [{ id: artifact.id, title: 'Tab report', matchIds: [artifact.id], target: { kind: 'artifact', artifactId: artifact.id } }],
    }]);
    const empty = await kit.seedRun();
    expect(await kit.taskTabs(empty.id)).toEqual([{ id: 'reports', label: 'Reports', icon: 'file-text', targetKind: 'artifact', tabs: [] }]);
    expect(kit.navigation()).toEqual([{ id: 'reports', label: 'Reports', icon: 'file-text', scope: 'project', order: 80, target: { kind: 'page', path: '/reports' } }]);
    expect(kit.screens()).toEqual([expect.objectContaining({ id: 'reports', scope: 'project', route: '/reports', title: 'Reports' })]);
    expect(existsSync(kit.screens()[0]!.entryPath)).toBe(true);
    expect(kit.components()).toEqual([]);
    expect(kit.capabilities()).toEqual({ reports: true });
  });

  it('evaluates task tabs with the product rules: an invalid tab marks its group incomplete', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const kit = await host(api => {
      api.registerCockpitTaskTab({ id: 'broken', order: 1, groupLabel: 'Broken', targetKind: 'artifact', tabs: () => [{ id: 'no-target' } as never] });
      api.registerCockpitTaskTab({ id: 'hidden', order: 2, enabled: () => false, tabs: () => [] });
    });
    await kit.createProject();
    const run = await kit.seedRun();
    expect(await kit.taskTabs(run.id)).toEqual([{ id: 'broken', label: 'Broken', targetKind: 'artifact', incomplete: true, tabs: [] }]);
    expect(warn).toHaveBeenCalled();
  });

  it('runs server-hook shutdown on close() and removes its temp folders', async () => {
    const calls: string[] = [];
    const kit = await createPluginTestHost(api => reports({
      ...api,
      registerServerHook: hook => api.registerServerHook({
        ...hook,
        onProjectContextBuilt(project, context) { calls.push(`built:${project.id}`); hook.onProjectContextBuilt?.(project, context); },
        onProjectContextDisposed(project, context) { calls.push(`disposed:${project.id}`); hook.onProjectContextDisposed?.(project, context); },
        onServerStop() { calls.push('stop'); },
      }),
    } satisfies SquawkPluginApi));
    const project = await kit.createProject();
    expect(calls).toEqual([`built:${project.id}`]);
    const topic = await kit.subscribeLiveTopic('reports:project:default');
    await topic.next();
    expect(existsSync(project.root)).toBe(true);

    await kit.close();
    expect(calls).toEqual([`built:${project.id}`, 'stop', `disposed:${project.id}`]);
    expect(existsSync(project.root)).toBe(false);
    await kit.close();
    expect(calls).toHaveLength(3);
    await expect(kit.request('/api/v1/p/default/reports')).rejects.toThrow('closed');
  });
});

describe('plugin test host server parity', () => {
  afterEach(() => { vi.unstubAllEnvs(); });

  it('gives route handlers and the kit one capability value, read from process.env', async () => {
    const kit = await host(api => {
      api.registerCapability({ name: 'gated', evaluate: ({ env }) => env.KIT_GATED_CAPABILITY === '1' });
      api.registerCapability({ name: 'faulty', evaluate: () => { throw new Error('faulty capability'); } });
      api.registerHttpRoute({ id: 'gated', method: 'GET', path: '/api/v1/gated', handle: (_request, context) => Response.json(context.server!.capabilities()) });
    });
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    expect(() => kit.capabilities()).toThrow("Capability 'faulty' failed in the cockpit server");
    await kit.createProject();
    const served = async () => (await kit.request('/api/v1/gated')).json() as Promise<Record<string, unknown>>;
    expect(await served()).toMatchObject({ gated: false });
    expect(await served()).not.toHaveProperty('faulty');

    vi.stubEnv('KIT_GATED_CAPABILITY', '1');
    expect(await served()).toMatchObject({ gated: true });
  });

  it("checks the host with the kit's capabilities, and with the process-wide ones when createApp gets no list", async () => {
    let own = 0;
    const kit = await host(api => api.registerCapability({ name: 'own', evaluate: () => { own += 1; return true; } }));
    await kit.createProject();
    own = 0;
    processWideContexts.length = 0;
    // No route answers this path, so only the host check evaluates capabilities.
    expect((await kit.request('/api/v1/no-such-route')).status).toBe(404);
    expect(own).toBe(1);
    expect(processWideContexts).toEqual([]);

    const app = createApp({ home: testHome(), version: '0.0.0-test' });
    expect((await app.request('/api/v1/no-such-route', { headers: { host: '127.0.0.1' } })).status).toBe(404);
    expect(processWideContexts).toEqual([{ env: process.env, bindHost: undefined, port: undefined, home: undefined }]);
    expect((await app.request('/api/v1/no-such-route', { headers: { host: 'example.com' } })).status).toBe(403);
  });

  it('shares one publisher between subscriptions to one topic and stops it after the last close', async () => {
    let builds = 0;
    let starts = 0;
    let stops = 0;
    let publish: ((data: unknown) => void) | undefined;
    const kit = await host(api => api.registerLiveTopic({
      id: 'counter',
      scope: 'workspace',
      publisher: () => {
        builds += 1;
        return {
          snapshot: async () => ({ starts }),
          start(send) { starts += 1; publish = send; return () => { stops += 1; }; },
        };
      },
    }));
    const first = await kit.subscribeLiveTopic('counter:workspace');
    const second = await kit.subscribeLiveTopic('counter:workspace');
    expect([await first.next(), await second.next()]).toEqual([{ starts: 1 }, { starts: 1 }]);
    publish!({ n: 1 });
    expect([await first.next(), await second.next()]).toEqual([{ n: 1 }, { n: 1 }]);

    first.close();
    expect(stops).toBe(0);
    second.close();
    expect([starts, stops]).toEqual([1, 1]);
    const third = await kit.subscribeLiveTopic('counter:workspace');
    expect(await third.next()).toEqual({ starts: 2 });
    expect(builds).toBe(1);
  });

  it('resolves an idle project topic again, as the socket hub does for a topic family', async () => {
    let builds = 0;
    const kit = await host(api => api.registerLiveTopic({
      id: 'per-project',
      scope: 'project',
      publisher: () => {
        builds += 1;
        return { snapshot: async () => ({ builds }), start: () => () => undefined };
      },
    }));
    await kit.createProject();
    const first = await kit.subscribeLiveTopic('per-project:project:default');
    expect(await first.next()).toEqual({ builds: 1 });
    first.close();
    const second = await kit.subscribeLiveTopic('per-project:project:default');
    expect(await second.next()).toEqual({ builds: 2 });
  });

  it('copies a publish when it arrives, so a later mutation does not reach a subscriber still waiting for its snapshot', async () => {
    let publish: ((data: unknown) => void) | undefined;
    let resolveSnapshot: ((data: unknown) => void) | undefined;
    const kit = await host(api => api.registerLiveTopic({
      id: 'mutable',
      scope: 'workspace',
      publisher: () => ({
        snapshot: () => new Promise(resolve => { resolveSnapshot = resolve; }),
        start(send) { publish = send; return () => undefined; },
      }),
    }));
    const topic = await kit.subscribeLiveTopic('mutable:workspace');
    const state = { n: 1 };
    publish!(state);
    state.n = 2;
    resolveSnapshot!('snapshot');
    expect([await topic.next(), await topic.next()]).toEqual(['snapshot', { n: 1 }]);
  });

  it('treats a snapshot that throws synchronously as a failed snapshot and still stops the publisher on close()', async () => {
    let stops = 0;
    let publish: ((data: unknown) => void) | undefined;
    const kit = await createPluginTestHost(api => api.registerLiveTopic({
      id: 'sync-throw',
      scope: 'workspace',
      publisher: () => ({
        snapshot: () => { throw new Error('snapshot failed'); },
        start(send) { publish = send; return () => { stops += 1; }; },
      }),
    }));
    const topic = await kit.subscribeLiveTopic('sync-throw:workspace');
    publish!({ n: 1 });
    expect(await topic.next()).toEqual({ n: 1 });
    await kit.close();
    expect(stops).toBe(1);
  });

  const cycle: Record<string, unknown> = {};
  cycle.self = cycle;
  it.each([{ name: 'cycle', data: cycle }, { name: 'BigInt', data: { n: 1n } }])('treats a snapshot with a $name as a failed snapshot and still delivers later publishes', async ({ data }) => {
    let publish: ((data: unknown) => void) | undefined;
    const kit = await host(api => api.registerLiveTopic({
      id: 'unencodable',
      scope: 'workspace',
      publisher: () => ({ snapshot: async () => data, start(send) { publish = send; return () => undefined; } }),
    }));
    const topic = await kit.subscribeLiveTopic('unencodable:workspace');
    publish!({ n: 1 });
    // The snapshot settles in microtasks, which all run before the next event-loop turn.
    await new Promise(resolve => setImmediate(resolve));
    publish!({ n: 2 });
    expect(topic.frames).toEqual([{ n: 1 }, { n: 2 }]);
  });

  it('detaches a subscriber whose start() throws, so the next one stops the publisher on close()', async () => {
    let starts = 0;
    let stops = 0;
    const kit = await host(api => api.registerLiveTopic({
      id: 'start-throw',
      scope: 'workspace',
      publisher: () => ({
        snapshot: async () => 'snapshot',
        start() {
          starts += 1;
          if (starts === 1) throw new Error('start failed');
          return () => { stops += 1; };
        },
      }),
    }));
    await expect(kit.subscribeLiveTopic('start-throw:workspace')).rejects.toThrow('start failed');
    const topic = await kit.subscribeLiveTopic('start-throw:workspace');
    expect(await topic.next()).toBe('snapshot');
    topic.close();
    expect([starts, stops]).toEqual([2, 1]);
  });

  it('finishes close() when a topic stop throws, then rejects with that error', async () => {
    const calls: string[] = [];
    const kit = await createPluginTestHost(api => {
      api.registerLiveTopic({ id: 'faulty', scope: 'workspace', publisher: () => ({ snapshot: async () => 'snapshot', start: () => () => { throw new Error('stop failed'); } }) });
      api.registerServerHook({ id: 'faulty-stop', onServerStop() { calls.push('stop'); } });
    });
    const project = await kit.createProject();
    expect(await (await kit.subscribeLiveTopic('faulty:workspace')).next()).toBe('snapshot');

    await expect(kit.close()).rejects.toThrow('stop failed');
    expect(calls).toEqual(['stop']);
    expect(existsSync(project.root)).toBe(false);
    await expect(kit.close()).resolves.toBeUndefined();
  });
});

describe('plugin test host cockpit parity', () => {
  /** The same links the product omits in server/cockpit-items.test.ts and server/cockpit-task-tabs.test.ts. */
  const linked = (created: string[] = []): SquawkPlugin => api => {
    const paths = { own: '/api/v1/kit-notes', health: '/api/v1/health', run: '/api/v1/runs/notes' };
    api.registerServerHook({ id: 'linked', onAppCreated() { created.push('app'); }, onProjectContextBuilt() { created.push('project'); } });
    for (const [id, path] of Object.entries(paths)) {
      api.registerHttpRoute({ id, method: 'GET', path, handle: () => new Response(id) });
      api.registerCockpitNavigation({ id, scope: 'workspace', label: id, icon: 'Bell', order: 1, target: { kind: 'route', path } });
    }
    api.registerCockpitTaskTab({
      id: 'linked', order: 1,
      tabs: () => Object.entries(paths).map(([id, path]) => ({ id, title: id, target: { kind: 'route', path } })),
    });
  };

  it('hides a task tab and a navigation link to a GET path core serves', async () => {
    const kit = await host(linked());
    await kit.createProject();
    const run = await kit.seedRun();
    expect((await kit.taskTabs(run.id)).map(group => group.tabs.map(tab => tab.id))).toEqual([['own']]);
    expect(kit.navigation().map(item => item.id)).toEqual(['own']);
    expect(await (await kit.request('/api/v1/kit-notes')).text()).toBe('own');
    expect(await (await kit.request('/api/v1/health')).text()).not.toBe('health');
  });

  it('hides the link before createProject() too, runs no server hook for it and leaves createProject() available', async () => {
    const created: string[] = [];
    const kit = await host(linked(created));
    expect(kit.navigation().map(item => item.id)).toEqual(['own']);
    expect(created).toEqual([]);
    await kit.createProject();
    expect(created).toEqual(['app', 'project']);
    expect(kit.navigation().map(item => item.id)).toEqual(['own']);
    await kit.close();
    expect(() => kit.navigation()).toThrow('closed');
  });
});

describe('plugin test host screen scope', () => {
  it('lets a task tab target a screen that leaves out its scope, and shows the default scope in screens()', async () => {
    const entryPath = join(repoRoot, 'plugins/reports/src/screen/index.tsx');
    const kit = await host(api => {
      api.registerCockpitScreen({ id: 'scopeless', title: 'Scopeless', route: '/scopeless', entryPath });
      api.registerCockpitScreen({ id: 'wide', scope: 'workspace', title: 'Wide', route: '/wide', entryPath });
      api.registerCockpitTaskTab({
        id: 'pages', order: 1,
        tabs: () => [{ id: 'open', title: 'Open', target: { kind: 'page', path: '/scopeless/one' } }],
      });
    });
    await kit.createProject();
    const run = await kit.seedRun();
    expect(await kit.taskTabs(run.id)).toEqual([{ id: 'pages', tabs: [{ id: 'open', title: 'Open', target: { kind: 'page', path: '/scopeless/one' } }] }]);
    expect(kit.screens().map(({ id, scope }) => ({ id, scope }))).toEqual([{ id: 'scopeless', scope: 'project' }, { id: 'wide', scope: 'workspace' }]);
  });
});

describe('plugin test host components', () => {
  it('shows the default export name of a component that leaves it out', async () => {
    const entryPath = join(repoRoot, 'plugins/reports/src/screen/index.tsx');
    const kit = await host(api => {
      api.registerCockpitComponent({ id: 'plain', place: 'settings-section', title: 'Plain', entryPath });
      api.registerCockpitComponent({ id: 'named', place: 'settings-section', title: 'Named', entryPath, exportName: 'Named' });
    });
    expect(kit.components().map(({ id, exportName }) => ({ id, exportName }))).toEqual([{ id: 'plain', exportName: 'default' }, { id: 'named', exportName: 'Named' }]);
  });
});

describe('plugin test host run lifecycle', () => {
  it("delivers the fixture runs to the plugin's own handlers and to no sealed process-wide listener", async () => {
    processWideRuns.length = 0;
    const seen: string[] = [];
    const handlers: RunLifecycleHandlers = {
      'run.created': ({ run }) => { seen.push(`created:${run.title}`); },
      'run.status-changed': ({ from, to }) => { seen.push(`${from}->${to}`); },
      'run.updated': ({ run, before }) => { if (run.title !== before.title) seen.push(`renamed:${run.title}`); },
      'store.closed': () => { seen.push('closed'); },
    };
    // As in the product, registering one handlers object twice subscribes it once.
    const kit = await host(api => { api.onRunLifecycle(handlers); api.onRunLifecycle(handlers); });
    await kit.createProject();
    const run = await kit.seedRun({ title: 'Seeded' });
    await kit.setRunStatus(run.id, 'done');
    await kit.updateRunTitle(run.id, 'Renamed');
    await kit.close();
    expect(seen).toEqual(['created:Seeded', 'queued->done', 'renamed:Renamed', 'closed']);
    expect(processWideRuns).toEqual([]);
  });
});

describe('plugin test host isolation', () => {
  it('keeps two hosts in one test file apart', async () => {
    const first = await host();
    const second = await host();
    const [one, two] = [await first.createProject(), await second.createProject()];
    expect(one.root).not.toBe(two.root);
    const run = await first.seedRun();
    await first.publishArtifact(run.id, { name: 'only-first.html', content: report('Only first') });

    const listed = async (kit: PluginTestHost) => (await (await kit.request('/api/v1/p/default/reports')).json() as { total: number }).total;
    expect(await listed(first)).toBe(1);
    expect(await listed(second)).toBe(0);
    await expect(second.taskTabs(run.id)).rejects.toThrow('Unknown task');
    const epoch = async (kit: PluginTestHost) => ((await kit.request('/api/v1/p/default/reports/state')).json() as Promise<{ epoch: string }>);
    expect((await epoch(first)).epoch).not.toBe((await epoch(second)).epoch);

    await first.close();
    expect(await listed(second)).toBe(0);
  });

  it('writes nothing to the process home and nothing to the sealed process-wide registries', async () => {
    const processHome = process.env.HSQ_HOME!;
    const before = tree(processHome);
    const kit = await host();
    await kit.createProject();
    const run = await kit.seedRun();
    await kit.publishArtifact(run.id, { name: 'r.html', content: report('R') });
    expect((await kit.request('/api/v1/p/default/reports')).status).toBe(200);
    await kit.close();

    expect(tree(processHome)).toEqual(before);
    expect(registeredHttpRoutes()).toEqual([]);
    expect(registeredServerHooks()).toEqual([]);
    expect(registeredLiveTopics()).toEqual([]);
    expect(registeredCapabilities().map(({ name }) => name)).toEqual(['process-wide']);
    expect(createCockpitPlaces().health().navigation).toBeUndefined();
  });

  it('rejects a failing setup, a late register call and a second project', async () => {
    await expect(createPluginTestHost(() => { throw new Error('setup failed'); })).rejects.toThrow('setup failed');
    let late: SquawkPluginApi | undefined;
    const kit = await host(api => { late = api; });
    expect(() => late!.registerCapability({ name: 'late', evaluate: () => true })).toThrow('only while its setup function runs');
    await kit.createProject();
    await expect(kit.createProject()).rejects.toThrow('one project');
  });

  it('supports controlled artifact timestamps, content faults, run summary corruption and index inspection', async () => {
    const kit = await host();
    await kit.createProject();
    const run = await kit.seedRun({ title: 'Faults', status: RUN_STATUS.done });
    const createdAt = new Date(0).toISOString();
    const artifact = await kit.publishArtifact(run.id, { name: 'a.html', content: report('Alpha'), createdAt });
    expect(artifact.createdAt).toBe(createdAt);
    expect(kit.indexedArtifactIds()).toEqual([]);
    await kit.request('/api/v1/p/default/reports');
    expect(kit.indexedArtifactIds()).toEqual([artifact.id]);

    const restoreSummary = kit.corruptRunSummary(run.id);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    expect((await (await kit.request('/api/v1/p/default/reports')).json() as { total: number }).total).toBe(0);
    restoreSummary();
    restoreSummary();
    expect((await (await kit.request('/api/v1/p/default/reports')).json() as { total: number }).total).toBe(1);

    const restoreContent = kit.redirectArtifactContent(run.id, artifact.id);
    restoreContent();
    restoreContent();

    const dirRedirect = kit.redirectArtifactsDir(run.id);
    dirRedirect.restore();
    dirRedirect.restore();

    kit.removeArtifactContent(run.id, artifact.id);
    expect(() => kit.removeArtifactContent(run.id, artifact.id)).toThrow('Unknown artifact content');
    await expect(kit.publishArtifact(run.id, { name: 'bad.html', content: '<p>x</p>', createdAt: 'not-a-date' })).rejects.toThrow('Invalid createdAt');
  });
});

describe('the plugin test kit module', () => {
  const kitFile = join(repoRoot, 'packages/cezar/src/plugin/test-kit.ts');

  it('imports nothing from @open-mercato/cezar-contract', () => {
    const program = parse(readFileSync(kitFile, 'utf8'), { sourceType: 'module', plugins: ['typescript'] }).program;
    const specifiers = program.body.flatMap(statement =>
      'source' in statement && statement.source ? [statement.source.value] : []);
    expect(specifiers.length).toBeGreaterThan(0);
    expect(specifiers.filter(specifier => specifier.startsWith('@open-mercato/'))).toEqual([]);
  });

  it('loads only modules and packages the published package ships', async () => {
    const packageRoot = join(repoRoot, 'packages/cezar');
    const result = await build({
      entryPoints: [kitFile], absWorkingDir: packageRoot, bundle: true, write: false, metafile: true,
      platform: 'node', format: 'esm', packages: 'external', logLevel: 'silent',
    });
    // What importing the kit loads: its static import closure. A dynamic import runs only on its own code path.
    const loaded = new Set(['src/plugin/test-kit.ts']);
    const packages = new Set<string>();
    for (const file of loaded) {
      for (const entry of result.metafile.inputs[file]!.imports) {
        if (entry.kind !== 'import-statement') continue;
        if (!entry.external) loaded.add(entry.path);
        // A relative external is a type-only import esbuild keeps for the record; TypeScript erases it.
        else if (!/^[./]/.test(entry.path) && !entry.path.startsWith('node:') && !builtinModules.includes(entry.path)) {
          packages.add(entry.path.split('/').slice(0, entry.path.startsWith('@') ? 2 : 1).join('/'));
        }
      }
    }
    expect(loaded.size).toBeGreaterThan(100);
    // tsconfig.json builds `dist` from src/**/*.ts minus tests, testkits, lint and screen sources; `files` ships `dist`.
    const unshipped = [...loaded].filter(input => !input.startsWith('src/') || !input.endsWith('.ts')
      || /\.(?:test|testkit)\.ts$/.test(input) || input.startsWith('src/lint/') || /^src\/features\/[^/]+\/screen-src\//.test(input));
    expect(unshipped).toEqual([]);
    const manifest = JSON.parse(readFileSync(join(packageRoot, 'package.json'), 'utf8')) as { dependencies: Record<string, string> };
    // The build inlines the contract into dist (scripts/inline-contract.mjs); every other package must be a runtime dependency.
    expect([...packages].filter(name => name !== '@open-mercato/cezar-contract' && !(name in manifest.dependencies))).toEqual([]);
  });
});
