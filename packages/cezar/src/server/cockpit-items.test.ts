import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { healthResponseSchema } from '@open-mercato/cezar-contract/health';
import { cockpitTaskItemsSchema } from '@open-mercato/cezar-contract/cockpit-items';
import type { RunSummary } from '@open-mercato/cezar-contract/runs';
import { setRunStatus } from '../runs/run-store.testkit.ts';
import type { RunManager } from '../workflows/run.ts';
import { apiRequest } from './loopback-request.testkit.ts';

const roots: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) rmSync(root, { force: true, recursive: true });
});

async function fixture(absent = false, plugin?: string) {
  vi.resetModules();
  const repoRoot = mkdtempSync(join(tmpdir(), 'cockpit-items-'));
  roots.push(repoRoot);
  vi.stubEnv('HSQ_AUTOMATIONS', '1');
  const { bootRuntime } = await import('../boot.ts');
  const pluginsDir = join(repoRoot, 'plugins');
  if (plugin) {
    mkdirSync(join(pluginsDir, 'links'), { recursive: true });
    writeFileSync(join(pluginsDir, 'links/index.mjs'), plugin);
  }
  await bootRuntime({ pluginsDir, ...(absent ? { bundledFeaturesDir: join(repoRoot, 'empty') } : {}) });
  const { Home } = await import('../home/home.ts');
  const { registerProject } = await import('../workspace/projects.ts');
  const { RunStore } = await import('../runs/store.ts');
  const { createApp } = await import('./server.ts');
  const home = Home.sandbox(join(repoRoot, 'home'));
  await registerProject(repoRoot, undefined, home);
  const store = RunStore.open(join(repoRoot, '.ai/squawk'));
  const app = createApp({ home, repoRoot, store, manager: {} as RunManager, version: 'test', bootProjectId: 'demo' });
  const navigation = async () => healthResponseSchema.parse(await (await apiRequest(app, '/api/v1/health')).json()).navigation ?? [];
  const taskFilters = async () => healthResponseSchema.parse(await (await apiRequest(app, '/api/v1/health')).json()).cockpitTaskFilters ?? [];
  const read = (id: string, prefix = '/api/v1') => apiRequest(app, `${prefix}/runs/${id}/cockpit-items`);
  const lines = async (id: string, prefix?: string) => {
    const response = await read(id, prefix);
    expect(response.status).toBe(200);
    return cockpitTaskItemsSchema.parse(await response.json()).lines;
  };
  const run = store.createRun({ title: 'test', workflow: 'quick-task', task: 'test', steps: [] });
  const automate = (automationId = 'nightly') => store.updateRun(run.id, { automationTrigger: {
    automationId, automationRevision: 1, receiptId: 'r', trigger: 'schedule', occurrenceAt: run.createdAt,
  } });
  return { app, store, navigation, taskFilters, read, lines, run, automate };
}

it('serves the owning project’s lines and updates navigation and link state together', async () => {
  const { store, navigation, read, lines, run, automate } = await fixture();
  try {
    const items = await navigation();
    expect(items.filter(item => item.scope === 'project').sort((a, b) => a.order - b.order).map(item => item.label))
      .toEqual(['Activity', 'Automations', 'Reports']);
    expect(items.filter(item => item.scope === 'workspace').map(item => item.label)).toEqual(['All activity']);
    expect(await lines(run.id)).toEqual([]);
    expect((await read(run.id, '/api/v1/p/other')).status).toBe(404);
    automate();
    const expected = [{ id: 'automation-origin', text: 'Launched by', link: {
      label: 'Automation', target: { kind: 'page', path: '/automations/nightly/log' },
    } }];
    expect(await lines(run.id, '/api/v1/p/demo')).toEqual(expected);
    const github = store.createRun({ title: 'issue', workflow: 'quick-task', task: 'issue', steps: [], automation: {
      automationId: 'nightly', automationRevision: 1, receiptId: 'gh', event: 'issue.opened', githubUrl: 'https://github.com/acme/demo/issues/1',
    } });
    expect(await lines(github.id)).toEqual(expected);
    vi.stubEnv('HSQ_AUTOMATIONS', '0');
    expect((await navigation()).map(item => item.label)).not.toContain('Automations');
    expect(await lines(run.id)).toEqual([{ id: 'automation-origin', text: 'Launched by Automation' }]);
  } finally { store.close(); }
});

it('keeps the origin as plain text when a saved automation ID cannot form a log link', async () => {
  const { store, lines, run, automate } = await fixture();
  try {
    automate('nightly.v2');
    expect(await lines(run.id)).toEqual([{ id: 'automation-origin', text: 'Launched by Automation' }]);
  } finally { store.close(); }
});

it('keeps saved provenance but contributes no links or lines without the plugins', async () => {
  const { store, navigation, lines, run, automate } = await fixture(true);
  try {
    automate();
    expect(await navigation()).toEqual([]);
    expect(await lines(run.id)).toEqual([]);
    expect(store.getRun(run.id)?.automationTrigger?.automationId).toBe('nightly');
  } finally { store.close(); }
});

it('omits handler links shadowed by literal or parameterized core GET routes', async () => {
  const { store, navigation, lines, run } = await fixture(true, `export default function setup(api) {
    for (const [id, path] of Object.entries({ health: '/api/v1/health', run: '/api/v1/runs/demo', notes: '/api/v1/notes' })) {
      const target = { kind: 'route', path }
      api.registerHttpRoute({ id, path, method: 'GET', handle: () => new Response(id) })
      api.registerCockpitNavigation({ id, scope: 'workspace', label: id, order: 1, icon: 'notes', target })
      api.registerCockpitTaskLine({ id: id + '-line', render: () => ({ text: 'Open', link: { label: id, target } }) })
    }
  }`);
  try {
    expect((await navigation()).map(item => item.id)).toEqual(['notes']);
    expect((await lines(run.id)).map(line => line.id)).toEqual(['notes-line']);
  } finally { store.close(); }
});

it('publishes cockpitTaskFilters, projects them in memory on list/index/SSE without SQLite persistence, and enforces bulk filter sweeps', async () => {
  const { app, store, taskFilters, run, automate } = await fixture();
  try {
    expect(await taskFilters()).toEqual([
      { id: 'automations', label: 'Automations', emptyText: 'No automation started a task here.', order: 10 },
    ]);
    automate();
    const direct = store.createRun({ title: 'direct', workflow: 'quick-task', task: 'direct', steps: [] });
    const archivedAuto = store.createRun({ title: 'old-auto', workflow: 'quick-task', task: 'old-auto', steps: [], automationTrigger: {
      automationId: 'nightly', automationRevision: 1, receiptId: 'r2', trigger: 'schedule', occurrenceAt: run.createdAt,
    } });
    setRunStatus(store, run.id, 'done', { finishedAt: run.createdAt });
    setRunStatus(store, direct.id, 'done', { finishedAt: direct.createdAt });
    setRunStatus(store, archivedAuto.id, 'done', { finishedAt: archivedAuto.createdAt });
    store.archive.setArchived(archivedAuto.id, true);

    // Project onto GET /run-summaries, GET /run-summaries/archived, and GET /workspace/runs-index.
    const summaries = await (await apiRequest(app, '/api/v1/run-summaries')).json() as RunSummary[];
    expect(summaries.find(r => r.id === run.id)?.cockpitFilters).toEqual(['automations']);
    expect(summaries.find(r => r.id === direct.id)).not.toHaveProperty('cockpitFilters');
    expect(summaries.find(r => r.id === direct.id)).not.toHaveProperty('cockpitFilterUnknown');

    const archived = await (await apiRequest(app, '/api/v1/run-summaries/archived')).json() as { runs: RunSummary[] };
    expect(archived.runs.find(r => r.id === archivedAuto.id)?.cockpitFilters).toEqual(['automations']);

    const index = await (await apiRequest(app, '/api/v1/workspace/runs-index')).json() as { runs: RunSummary[] };
    expect(index.runs.find(r => r.id === run.id)?.cockpitFilters).toEqual(['automations']);
    expect(index.runs.find(r => r.id === direct.id)).not.toHaveProperty('cockpitFilters');

    // Never persisted to SQLite summary JSON.
    const storedRow = store.persistence.artifactSource().db?.get(run.id);
    expect(JSON.parse(storedRow!.summary)).not.toHaveProperty('cockpitFilters');
    expect(JSON.parse(storedRow!.summary)).not.toHaveProperty('cockpitFilterUnknown');

    // Bulk read-all and archive-finished resolve active filter IDs and fail closed with 400 on unknown/disabled.
    const postJson = (path: string, body: unknown) => apiRequest(app, path, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    expect((await postJson('/api/v1/runs/read-all', { filter: 'unknown' })).status).toBe(400);
    expect(await (await postJson('/api/v1/runs/read-all', { filter: 'automations' })).json()).toEqual({ read: 1 });
    expect(store.getRun(run.id)?.seenAt).toBeDefined();
    expect(store.getRun(direct.id)?.seenAt).toBeUndefined();
    expect(await (await postJson('/api/v1/runs/read-all', { filter: 'direct' })).json()).toEqual({ read: 1 });
    expect(store.getRun(direct.id)?.seenAt).toBeDefined();

    expect(await (await postJson('/api/v1/runs/archive-finished', { filter: 'automations' })).json()).toMatchObject({ archived: 1, ids: [run.id] });
    expect(store.getRun(run.id)?.archived).toBe(true);
    expect(store.getRun(direct.id)?.archived).toBe(false);

    // Disabling Automations hides its filter from health, omits cockpitFilters, and rejects { filter: 'automations' }.
    vi.stubEnv('HSQ_AUTOMATIONS', '0');
    expect(await taskFilters()).toEqual([]);
    const disabledRes = await postJson('/api/v1/runs/archive-finished', { filter: 'automations' });
    expect(disabledRes.status).toBe(400);
    expect(await disabledRes.json()).toMatchObject({ code: 'unknown_filter' });
    expect(store.getRun(direct.id)?.archived).toBe(false);
    const disabledSummaries = await (await apiRequest(app, '/api/v1/run-summaries')).json() as RunSummary[];
    expect(disabledSummaries.find(r => r.id === run.id)).not.toHaveProperty('cockpitFilters');
  } finally { store.close(); }
});

it('supports fixture plugin filters and treats throwing predicates as unknown on SSE, list, and bulk routes', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const { app, store, taskFilters, run } = await fixture(true, `export default function setup(api) {
    api.registerCockpitTaskFilter({
      id: 'nightly',
      label: 'Nightly',
      emptyText: 'No nightly tasks.',
      order: 5,
      matches: (task) => {
        if (task.status === 'failed') throw new Error('broken predicate');
        return task.id === ${JSON.stringify('nightly-match')} || task.automationId === 'nightly';
      },
    });
  }`);
  try {
    expect(await taskFilters()).toEqual([{ id: 'nightly', label: 'Nightly', emptyText: 'No nightly tasks.', order: 5 }]);
    const failed = store.createRun({ title: 'boom', workflow: 'quick-task', task: 'boom', steps: [] });
    const matched = store.createRun({ title: 'hit', workflow: 'quick-task', task: 'hit', steps: [], automationTrigger: {
      automationId: 'nightly', automationRevision: 1, receiptId: 'r-hit', trigger: 'schedule', occurrenceAt: run.createdAt,
    } });
    setRunStatus(store, run.id, 'done', { finishedAt: run.createdAt });
    setRunStatus(store, failed.id, 'failed', { finishedAt: failed.createdAt });
    setRunStatus(store, matched.id, 'done', { finishedAt: matched.createdAt });

    const summaries = await (await apiRequest(app, '/api/v1/run-summaries')).json() as RunSummary[];
    expect(summaries.find(r => r.id === matched.id)?.cockpitFilters).toEqual(['nightly']);
    expect(summaries.find(r => r.id === failed.id)?.cockpitFilterUnknown).toBe(true);
    expect(summaries.find(r => r.id === failed.id)).not.toHaveProperty('cockpitFilters');
    expect(summaries.find(r => r.id === run.id)).not.toHaveProperty('cockpitFilterUnknown');

    // Throwing predicate excludes the failed run from BOTH 'direct' and 'nightly' bulk sweeps.
    const postJson = (path: string, body: unknown) => apiRequest(app, path, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    expect(await (await postJson('/api/v1/runs/read-all', { filter: 'direct' })).json()).toEqual({ read: 1 });
    expect(store.getRun(run.id)?.seenAt).toBeDefined();
    expect(store.getRun(failed.id)?.seenAt).toBeUndefined();
    expect(store.getRun(matched.id)?.seenAt).toBeUndefined();

    expect(await (await postJson('/api/v1/runs/archive-finished', { filter: 'nightly' })).json()).toMatchObject({ archived: 1, ids: [matched.id] });
    expect(store.getRun(matched.id)?.archived).toBe(true);
    expect(store.getRun(failed.id)?.archived).toBe(false);
    expect(await (await postJson('/api/v1/runs/archive-finished', { filter: 'direct' })).json()).toMatchObject({ archived: 1, ids: [run.id] });
    expect(store.getRun(failed.id)?.archived).toBe(false);

    // Workspace SSE summary frame carries projected cockpitFilters.
    const controller = new AbortController();
    const sseRes = await apiRequest(app, '/api/v1/workspace/events?runs=summary', { signal: controller.signal });
    expect(sseRes.status).toBe(200);
    const reader = sseRes.body!.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    try {
      while (!buffer.includes('event: ready')) {
        const chunk = await reader.read();
        if (chunk.done) break;
        buffer += decoder.decode(chunk.value, { stream: true });
      }
      const streamed = store.createRun({ title: 'streamed', workflow: 'quick-task', task: 'streamed', steps: [], automationTrigger: {
        automationId: 'nightly', automationRevision: 1, receiptId: 'r-sse', trigger: 'schedule', occurrenceAt: run.createdAt,
      } });
      while (!buffer.includes(streamed.id)) {
        const chunk = await reader.read();
        if (chunk.done) break;
        buffer += decoder.decode(chunk.value, { stream: true });
      }
      const dataLine = buffer.split('\n').filter(line => line.startsWith('data: ') && line.includes(streamed.id)).at(-1);
      expect(JSON.parse(dataLine!.slice(6))).toMatchObject({
        run: { id: streamed.id, cockpitFilters: ['nightly'] },
      });
    } finally {
      controller.abort();
      await reader.cancel().catch(() => {});
    }
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("'nightly' failed"));
  } finally {
    warn.mockRestore();
    store.close();
  }
});
