// real-clock: fixed artifact publication timestamps for deterministic ordering; no wall-clock checks.
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cockpitTaskItemsSchema } from '@open-mercato/cezar-contract/cockpit-items';
import { afterEach, expect, it, vi } from 'vitest';
import type { RunManager } from '../workflows/run.ts';
import { apiRequest } from './loopback-request.testkit.ts';

const roots: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) rmSync(root, { force: true, recursive: true });
});

function writeArtifact(repoRoot: string, runId: string, opts: {
  id?: string;
  name: string;
  html: string;
  createdAt: string;
  key?: string;
  sourcePath?: string;
}): string {
  const id = opts.id ?? randomUUID();
  const dir = join(repoRoot, '.ai/squawk/runs', `${runId}-artifacts`, id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'content'), opts.html);
  writeFileSync(join(dir, 'metadata.json'), JSON.stringify({
    id,
    runId,
    name: opts.name,
    ...(opts.key ? { key: opts.key } : {}),
    sourcePath: opts.sourcePath ?? join(repoRoot, opts.name),
    createdAt: opts.createdAt,
    size: Buffer.byteLength(opts.html),
    sha256: createHash('sha256').update(opts.html).digest('hex'),
  }));
  return id;
}

async function fixture(absent = false, plugin?: string) {
  vi.resetModules();
  const repoRoot = mkdtempSync(join(tmpdir(), 'cockpit-task-tabs-'));
  roots.push(repoRoot);
  const { bootRuntime } = await import('../boot.ts');
  const pluginsDir = join(repoRoot, 'plugins');
  if (plugin) {
    mkdirSync(join(pluginsDir, 'tabs'), { recursive: true });
    writeFileSync(join(pluginsDir, 'tabs/index.mjs'), plugin);
  }
  await bootRuntime({ pluginsDir, ...(absent ? { bundledFeaturesDir: join(repoRoot, 'empty') } : {}) });
  const { Home } = await import('../home/home.ts');
  const { registerProject } = await import('../workspace/projects.ts');
  const { RunStore } = await import('../runs/store.ts');
  const { createApp } = await import('./server.ts');
  const { serverAppLifecycle } = await import('./plugin-server-hooks.ts');
  const home = Home.sandbox(join(repoRoot, 'home'));
  await registerProject(repoRoot, undefined, home);
  const store = RunStore.open(join(repoRoot, '.ai/squawk'));
  const app = createApp({ home, repoRoot, store, manager: {} as RunManager, version: 'test', bootProjectId: 'demo' });
  const run = store.createRun({ title: 'task', workflow: 'quick-task', task: 'task', steps: [] });
  const readItems = async (runId = run.id) => {
    const res = await apiRequest(app, `/api/v1/runs/${runId}/cockpit-items`);
    expect(res.status).toBe(200);
    return cockpitTaskItemsSchema.parse(await res.json());
  };
  return { app, store, repoRoot, run, readItems, serverAppLifecycle };
}

it('serves Reports task tabGroups (0, 1, 2+, versioned matchIds, finite markRead) and omits them when Reports is absent', async () => {
  const { store, repoRoot, run, readItems } = await fixture(false);
  const { reportsIndex } = await import('../../../../plugins/reports/src/reports-index.ts');
  try {
    // 0 reports: still emits the empty Reports artifact group and renews finite demand lease.
    const empty = await readItems();
    expect(empty.tabGroups).toEqual([
      { id: 'reports', label: 'Reports', icon: 'file-text', targetKind: 'artifact', tabs: [] },
    ]);
    expect(reportsIndex(store).state().generation).toBe(0);

    // 1 report + an older version in the same group: newest first, both IDs in matchIds.
    const v1 = writeArtifact(repoRoot, run.id, {
      name: 'summary.html',
      html: '<title>Release summary v1</title><h1>v1</h1>',
      createdAt: '2026-12-01T10:00:00.000Z',
      key: 'summary',
    });
    const v2 = writeArtifact(repoRoot, run.id, {
      name: 'summary.html',
      html: '<title>Release summary v2</title><h1>v2</h1>',
      createdAt: '2026-12-01T10:01:00.000Z',
      key: 'summary',
    });
    const one = await readItems();
    expect(one.tabGroups).toEqual([{
      id: 'reports',
      label: 'Reports',
      icon: 'file-text',
      targetKind: 'artifact',
      tabs: [{
        id: v2,
        title: 'Release summary v2',
        matchIds: [v2, v1],
        target: { kind: 'artifact', artifactId: v2 },
      }],
    }]);

    // 2nd distinct report group: ordered newest-first.
    const second = writeArtifact(repoRoot, run.id, {
      name: 'perf.html',
      html: '<title>Perf audit</title><h1>Perf</h1>',
      createdAt: '2026-12-01T10:02:00.000Z',
    });
    const two = await readItems();
    expect(two.tabGroups[0]?.tabs.map(t => ({ id: t.id, title: t.title }))).toEqual([
      { id: second, title: 'Perf audit' },
      { id: v2, title: 'Release summary v2' },
    ]);

    // Deleting the newer report on disk is reconciled immediately on the next read.
    rmSync(join(repoRoot, '.ai/squawk/runs', `${run.id}-artifacts`, second), { recursive: true, force: true });
    const afterDelete = await readItems();
    expect(afterDelete.tabGroups[0]?.tabs.map(t => t.id)).toEqual([v2]);
  } finally {
    store.close();
  }

  // Absent Reports plugin emits no tab group.
  const absent = await fixture(true);
  try {
    expect((await absent.readItems()).tabGroups).toEqual([]);
  } finally {
    absent.store.close();
  }
});

it('emits cockpit-items-changed with invalidateArtifacts when Reports detects content changes', async () => {
  const { app, store, repoRoot, run } = await fixture(false);
  const { artifactIndex } = await import('../runs/artifact-index.ts');
  const controller = new AbortController();
  const sseRes = await apiRequest(app, '/api/v1/workspace/events?runs=summary', { signal: controller.signal });
  const reader = sseRes.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  try {
    while (!buffer.includes('event: ready')) {
      const chunk = await reader.read();
      if (chunk.done) break;
      buffer += decoder.decode(chunk.value, { stream: true });
    }
    writeArtifact(repoRoot, run.id, {
      name: 'live.html',
      html: '<title>Live report</title><h1>Live</h1>',
      createdAt: '2026-12-01T11:00:00.000Z',
    });
    await artifactIndex(store).refresh(run.id);
    while (!buffer.includes('event: cockpit-items-changed')) {
      const chunk = await reader.read();
      if (chunk.done) break;
      buffer += decoder.decode(chunk.value, { stream: true });
    }
    const eventIdx = buffer.lastIndexOf('event: cockpit-items-changed');
    const dataLine = buffer.slice(eventIdx).split('\n').find(line => line.startsWith('data: '));
    expect(JSON.parse(dataLine!.slice(6))).toEqual({
      projectId: 'demo',
      runId: run.id,
      invalidateArtifacts: true,
    });
  } finally {
    controller.abort();
    await reader.cancel().catch(() => {});
    store.close();
  }
});

it('ref-counts streaming task-page watch demand (0->1 and 1->0) across run streams and disposes on server stop', async () => {
  const { app, store, run, serverAppLifecycle } = await fixture(true, `
    globalThis.__tabWatchEvents = [];
    export default function setup(api) {
      api.registerCockpitTaskTab({
        id: 'watcher',
        order: 10,
        tabs: () => [],
        watch(project) {
          globalThis.__tabWatchEvents.push('start:' + project.id);
          return () => { globalThis.__tabWatchEvents.push('stop:' + project.id); };
        },
      });
    }
  `);
  const events = (globalThis as { __tabWatchEvents?: string[] }).__tabWatchEvents!;
  const openStream = async (mode: 'workspace' | 'per-run') => {
    const controller = new AbortController();
    const res = mode === 'workspace'
      ? await apiRequest(app, '/api/v1/workspace/run-events', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ runs: [{ projectId: 'demo', runId: run.id, afterSeq: 0 }] }),
          signal: controller.signal,
        })
      : await apiRequest(app, `/api/v1/runs/${run.id}/events`, { signal: controller.signal });
    expect(res.status).toBe(200);
    const reader = res.body!.getReader();
    await reader.read();
    return {
      close: async () => {
        controller.abort();
        await reader.cancel().catch(() => {});
      },
    };
  };

  try {
    expect(events).toEqual([]);
    const first = await openStream('workspace');
    expect(events).toEqual(['start:demo']);
    const second = await openStream('per-run');
    expect(events).toEqual(['start:demo']);

    await first.close();
    expect(events).toEqual(['start:demo']);
    await second.close();
    expect(events).toEqual(['start:demo', 'stop:demo']);

    // Re-acquiring starts again, and server stop disposes idempotently even while a stream is open.
    const third = await openStream('workspace');
    expect(events).toEqual(['start:demo', 'stop:demo', 'start:demo']);
    serverAppLifecycle(app)?.onServerStop();
    serverAppLifecycle(app)?.onServerStop();
    expect(events).toEqual(['start:demo', 'stop:demo', 'start:demo', 'stop:demo']);
    await third.close();
    expect(events).toEqual(['start:demo', 'stop:demo', 'start:demo', 'stop:demo']);
  } finally {
    delete (globalThis as { __tabWatchEvents?: string[] }).__tabWatchEvents;
    store.close();
  }
});

it('serves fixture plugin page and route task tabs while omitting shadowed GET routes', async () => {
  const screenDir = mkdtempSync(join(tmpdir(), 'cockpit-tab-screen-'));
  roots.push(screenDir);
  const entryPath = join(screenDir, 'screen.mjs');
  writeFileSync(entryPath, 'export default function Screen() { return null; }\n');

  const { store, readItems } = await fixture(true, `
    export default function setup(api) {
      api.registerCockpitScreen({ id: 'notes', scope: 'project', route: '/notes', title: 'Notes', entryPath: ${JSON.stringify(entryPath)} });
      api.registerHttpRoute({ id: 'notes-ok', method: 'GET', path: '/api/v1/notes', handle: () => new Response('ok') });
      api.registerHttpRoute({ id: 'notes-shadowed', method: 'GET', path: '/api/v1/health', handle: () => new Response('no') });
      api.registerCockpitTaskTab({
        id: 'notes',
        order: 15,
        groupLabel: 'Notes',
        icon: 'file-text',
        tabs: (_project, task) => [
          { id: 'screen-tab', title: 'Inspect ' + task.status, target: { kind: 'page', path: '/notes' } },
          { id: 'route-tab', title: 'Raw notes', target: { kind: 'route', path: '/api/v1/notes' } },
          { id: 'shadowed-tab', title: 'Shadowed', target: { kind: 'route', path: '/api/v1/health' } },
        ],
      });
    }
  `);
  try {
    const items = await readItems();
    expect(items.tabGroups).toEqual([{
      id: 'notes',
      label: 'Notes',
      icon: 'file-text',
      tabs: [
        { id: 'screen-tab', title: 'Inspect queued', target: { kind: 'page', path: '/notes' } },
        { id: 'route-tab', title: 'Raw notes', target: { kind: 'route', path: '/api/v1/notes' } },
      ],
    }]);
  } finally {
    store.close();
  }
});
