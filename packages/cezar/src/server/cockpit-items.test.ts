import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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

async function fixture(absent = false, plugin?: string, bootProjectId: string | null = 'demo') {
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
  const openEntry = await registerProject(repoRoot, undefined, home);
  const store = RunStore.open(join(repoRoot, '.ai/squawk'));
  const app = createApp({ home, repoRoot, store, manager: {} as RunManager, version: 'test', ...(bootProjectId ? { bootProjectId } : {}) });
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
  return { app, store, home, repoRoot, openEntry, navigation, taskFilters, read, lines, run, automate };
}

it('serves the owning project’s lines and updates navigation and link state together', async () => {
  const { store, navigation, read, lines, run, automate } = await fixture();
  try {
    const items = await navigation();
    expect(items.filter(item => item.scope === 'project').sort((a, b) => a.order - b.order).map(item => item.label))
      .toEqual(['Automations', 'Reports']);
    expect(items.filter(item => item.scope === 'workspace').map(item => item.label)).toEqual([]);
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

it('projects Automations row labels across list, archived, open+cold runs-index, and SSE, emits cockpit-row-labels-changed, and omits when disabled/absent', async () => {
  const { app, store, home, repoRoot: openRoot, run, automate } = await fixture(false, undefined, null);
  const { AutomationStore } = await import('../features/automations/store.ts');
  const { registerProject } = await import('../workspace/projects.ts');
  const { RunStore } = await import('../runs/store.ts');
  const coldRoot = mkdtempSync(join(tmpdir(), 'cockpit-items-cold-'));
  roots.push(coldRoot);
  const coldEntry = await registerProject(coldRoot, undefined, home);
  const coldStore = RunStore.open(join(coldRoot, '.ai/squawk'));
  try {
    // Seed an active automation and an archived automation in the open project.
    const openAutoStore = AutomationStore.open(join(openRoot, '.ai/squawk'));
    const activeAuto = openAutoStore.create({
      name: 'Nightly sweep',
      kind: 'schedule',
      enabled: false,
      schedule: { type: 'daily', hour: 4, minute: 0 },
      task: { prompt: 'Sweep' },
    } as Parameters<typeof openAutoStore.create>[0], 'nightly-active');
    const archivedAuto = openAutoStore.create({
      name: 'One-off migration',
      kind: 'schedule',
      enabled: false,
      archived: { at: run.createdAt, outcome: 'cancelled' },
      schedule: { type: 'daily', hour: 3, minute: 0 },
      task: { prompt: 'Migrate' },
    } as Parameters<typeof openAutoStore.create>[0], 'once-archived');

    // Seed a cold project on disk (never opened as a ProjectContext in this app).
    const coldAutoStore = AutomationStore.open(join(coldRoot, '.ai/squawk'));
    coldAutoStore.create({
      name: 'Cold repo triage',
      kind: 'schedule',
      enabled: false,
      schedule: { type: 'daily', hour: 5, minute: 0 },
      task: { prompt: 'Triage' },
    } as Parameters<typeof coldAutoStore.create>[0], 'cold-triage');
    const coldRun = coldStore.createRun({
      title: 'cold-task', workflow: 'quick-task', task: 'cold-task', steps: [],
      automationTrigger: {
        automationId: 'cold-triage', automationRevision: 1, receiptId: 'r-cold', trigger: 'schedule', occurrenceAt: run.createdAt,
      },
    });
    coldStore.close();

    automate(activeAuto.id);
    const archivedRun = store.createRun({
      title: 'archived-once', workflow: 'quick-task', task: 'archived-once', steps: [],
      automationTrigger: {
        automationId: archivedAuto.id, automationRevision: 1, receiptId: 'r-arch', trigger: 'schedule', occurrenceAt: run.createdAt,
      },
    });
    const fallbackRun = store.createRun({
      title: 'deleted-auto', workflow: 'quick-task', task: 'deleted-auto', steps: [],
      automationTrigger: {
        automationId: 'removed-id', automationRevision: 1, receiptId: 'r-rem', trigger: 'schedule', occurrenceAt: run.createdAt,
      },
    });
    const directRun = store.createRun({ title: 'plain', workflow: 'quick-task', task: 'plain', steps: [] });
    setRunStatus(store, archivedRun.id, 'done', { finishedAt: archivedRun.createdAt });
    store.archive.setArchived(archivedRun.id, true);

    // 1. GET /run-summaries
    const summaries = await (await apiRequest(app, '/api/v1/run-summaries')).json() as RunSummary[];
    expect(summaries.find(r => r.id === run.id)?.cockpitRowLabels).toEqual([{
      id: 'automation', text: 'Nightly sweep', icon: 'zap', title: 'Automation: Nightly sweep', sidebarMark: true, searchText: 'Nightly sweep',
    }]);
    expect(summaries.find(r => r.id === fallbackRun.id)?.cockpitRowLabels).toEqual([{
      id: 'automation', text: 'removed-id', icon: 'zap', title: 'Automation: removed-id', sidebarMark: true, searchText: 'removed-id',
    }]);
    expect(summaries.find(r => r.id === directRun.id)).not.toHaveProperty('cockpitRowLabels');

    // 2. GET /run-summaries/archived (matches archived automation definition too)
    const archived = await (await apiRequest(app, '/api/v1/run-summaries/archived')).json() as { runs: RunSummary[] };
    expect(archived.runs.find(r => r.id === archivedRun.id)?.cockpitRowLabels).toEqual([{
      id: 'automation', text: 'One-off migration', icon: 'zap', title: 'Automation: One-off migration', sidebarMark: true, searchText: 'One-off migration',
    }]);

    // 3. GET /workspace/runs-index (both open AND cold projects!)
    const index = await (await apiRequest(app, '/api/v1/workspace/runs-index')).json() as { runs: Array<RunSummary & { projectId: string }> };
    expect(index.runs.find(r => r.id === run.id)?.cockpitRowLabels?.[0]?.text).toBe('Nightly sweep');
    expect(index.runs.find(r => r.id === coldRun.id && r.projectId === coldEntry.id)?.cockpitRowLabels).toEqual([{
      id: 'automation', text: 'Cold repo triage', icon: 'zap', title: 'Automation: Cold repo triage', sidebarMark: true, searchText: 'Cold repo triage',
    }]);

    // Never persisted in SQLite summary JSON.
    const storedRow = store.persistence.artifactSource().db?.get(run.id);
    expect(JSON.parse(storedRow!.summary)).not.toHaveProperty('cockpitRowLabels');

    // 4. WorkspaceRunFeed SSE frame + live cockpit-row-labels-changed event on automation rename.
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
      const streamed = store.createRun({
        title: 'streamed-auto', workflow: 'quick-task', task: 'streamed-auto', steps: [],
        automationTrigger: {
          automationId: activeAuto.id, automationRevision: 1, receiptId: 'r-stream', trigger: 'schedule', occurrenceAt: run.createdAt,
        },
      });
      while (!buffer.includes(streamed.id)) {
        const chunk = await reader.read();
        if (chunk.done) break;
        buffer += decoder.decode(chunk.value, { stream: true });
      }
      const runLine = buffer.split('\n').filter(line => line.startsWith('data: ') && line.includes(streamed.id)).at(-1);
      expect(JSON.parse(runLine!.slice(6))).toMatchObject({
        run: {
          id: streamed.id,
          cockpitRowLabels: [{ id: 'automation', text: 'Nightly sweep', icon: 'zap', title: 'Automation: Nightly sweep', sidebarMark: true, searchText: 'Nightly sweep' }],
        },
      });

      const renameRes = await apiRequest(app, `/api/v1/automations/${activeAuto.id}`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          expectedRevision: activeAuto.revision,
          name: 'Morning sweep',
          kind: 'schedule',
          enabled: false,
          schedule: { type: 'daily', hour: 4, minute: 0 },
          task: { prompt: 'Sweep' },
        }),
      });
      expect(renameRes.status).toBe(200);
      while (!buffer.includes('event: cockpit-row-labels-changed')) {
        const chunk = await reader.read();
        if (chunk.done) break;
        buffer += decoder.decode(chunk.value, { stream: true });
      }
      store.updateRun(streamed.id, { title: 'streamed-after-rename' });
      while (!buffer.includes('streamed-after-rename')) {
        const chunk = await reader.read();
        if (chunk.done) break;
        buffer += decoder.decode(chunk.value, { stream: true });
      }
      const renamedRunLine = buffer.split('\n').filter(line => line.startsWith('data: ') && line.includes('streamed-after-rename')).at(-1);
      expect(JSON.parse(renamedRunLine!.slice(6))).toMatchObject({
        run: {
          id: streamed.id,
          cockpitRowLabels: [{ id: 'automation', text: 'Morning sweep', icon: 'zap', title: 'Automation: Morning sweep', sidebarMark: true, searchText: 'Morning sweep' }],
        },
      });
      const renamedSummaries = await (await apiRequest(app, '/api/v1/run-summaries')).json() as RunSummary[];
      expect(renamedSummaries.find(r => r.id === run.id)?.cockpitRowLabels?.[0]?.text).toBe('Morning sweep');
    } finally {
      controller.abort();
      await reader.cancel().catch(() => {});
    }

    // 5. HSQ_AUTOMATIONS=0 omits automation row labels completely.
    vi.stubEnv('HSQ_AUTOMATIONS', '0');
    const disabledSummaries = await (await apiRequest(app, '/api/v1/run-summaries')).json() as RunSummary[];
    expect(disabledSummaries.find(r => r.id === run.id)).not.toHaveProperty('cockpitRowLabels');
    const disabledIndex = await (await apiRequest(app, '/api/v1/workspace/runs-index')).json() as { runs: RunSummary[] };
    expect(disabledIndex.runs.find(r => r.id === coldRun.id)).not.toHaveProperty('cockpitRowLabels');
  } finally {
    store.close();
  }
});

it('calls a fixture plugin row-label prepare() exactly once per project across open and cold multi-run batches', async () => {
  const { app, store, home, openEntry, run } = await fixture(true, `
    globalThis.__rowLabelPrepareCalls = [];
    export default function setup(api) {
      api.registerCockpitTaskRowLabel({
        id: 'tier',
        order: 5,
        prepare(project) {
          globalThis.__rowLabelPrepareCalls.push(project.id);
          return (task) => ({
            text: project.id + ':' + task.status,
            icon: 'zap',
            title: 'Tier ' + project.id,
            sidebarMark: true,
          });
        },
      });
    }
  `, null);
  const { registerProject } = await import('../workspace/projects.ts');
  const { RunStore } = await import('../runs/store.ts');
  const coldRoot = mkdtempSync(join(tmpdir(), 'cockpit-items-cold-batch-'));
  roots.push(coldRoot);
  const coldEntry = await registerProject(coldRoot, undefined, home);
  const coldStore = RunStore.open(join(coldRoot, '.ai/squawk'));
  const calls = (globalThis as { __rowLabelPrepareCalls?: string[] }).__rowLabelPrepareCalls!;
  try {
    for (let i = 0; i < 9; i++) {
      store.createRun({ title: `open-${i}`, workflow: 'quick-task', task: `open-${i}`, steps: [] });
    }
    for (let i = 0; i < 6; i++) {
      coldStore.createRun({ title: `cold-${i}`, workflow: 'quick-task', task: `cold-${i}`, steps: [] });
    }
    coldStore.close();

    calls.length = 0;
    const summaries = await (await apiRequest(app, '/api/v1/run-summaries')).json() as RunSummary[];
    expect(summaries).toHaveLength(10);
    expect(calls).toEqual(['default']);
    expect(summaries.find(r => r.id === run.id)?.cockpitRowLabels).toEqual([
      { id: 'tier', text: 'default:queued', icon: 'zap', title: 'Tier default', sidebarMark: true },
    ]);

    calls.length = 0;
    const index = await (await apiRequest(app, '/api/v1/workspace/runs-index')).json() as {
      runs: Array<RunSummary & { projectId: string }>;
      unread?: string[];
    };
    expect(index.unread).toEqual([]);
    expect(index.runs).toHaveLength(16);
    expect(calls.sort()).toEqual([coldEntry.id, openEntry.id].sort());
    expect(index.runs.find(r => r.projectId === coldEntry.id)?.cockpitRowLabels?.[0]?.text).toBe(`${coldEntry.id}:queued`);
  } finally {
    delete (globalThis as { __rowLabelPrepareCalls?: string[] }).__rowLabelPrepareCalls;
    store.close();
  }
});

it('searches archived tasks beyond the recent window by projected custom row-label text and searchText with one prepare()', async () => {
  const { app, store, run } = await fixture(true, `
    globalThis.__archivedLabelPrepares = 0;
    globalThis.__archivedLabelTargets = {};
    export default function setup(api) {
      api.registerCockpitTaskRowLabel({ id: 'hidden', order: 6, prepare: () => task =>
        task.pluginOptions?.webhooks ? { text: 'Hidden', searchText: 'Invisible', sidebarOnly: true, sidebarMark: true } : null });
      api.registerCockpitTaskRowLabel({
        id: 'tier',
        order: 5,
        prepare() {
          globalThis.__archivedLabelPrepares += 1;
          return (task) => globalThis.__archivedLabelTargets[task.id] ?? null;
        },
      });
    }
  `, null);
  const g = globalThis as { __archivedLabelPrepares?: number; __archivedLabelTargets?: Record<string, { text: string; searchText?: string }> };
  try {
    const archive = (id: string) => {
      setRunStatus(store, id, 'done');
      store.archive.setArchived(id, true);
    };
    archive(run.id);
    const targetB = store.createRun({ title: 'plain-b', workflow: 'quick-task', task: 'b', steps: [] });
    archive(targetB.id);
    for (let i = 0; i < 6; i++) {
      const filler = store.createRun({ title: `newer-${i}`, workflow: 'quick-task', task: `n-${i}`, steps: [] });
      archive(filler.id);
    }
    g.__archivedLabelTargets = {
      [run.id]: { text: 'Gold' },
      [targetB.id]: { text: 'VIP', searchText: 'Platinum' },
    };

    g.__archivedLabelPrepares = 0;
    const byText = await (await apiRequest(app, '/api/v1/run-summaries/archived?q=Gold&limit=2')).json() as {
      runs: RunSummary[];
      total: number;
      nextCursor: string | null;
    };
    expect(byText.total).toBe(1);
    expect(byText.nextCursor).toBeNull();
    expect(byText.runs.map(r => r.id)).toEqual([run.id]);
    expect(byText.runs[0]?.cockpitRowLabels).toEqual([{ id: 'tier', text: 'Gold' }]);
    expect(g.__archivedLabelPrepares).toBe(1);

    g.__archivedLabelPrepares = 0;
    const bySearchText = await (await apiRequest(app, '/api/v1/run-summaries/archived?q=Platinum&limit=2')).json() as {
      runs: RunSummary[];
      total: number;
    };
    expect(bySearchText.total).toBe(1);
    expect(bySearchText.runs.map(r => r.id)).toEqual([targetB.id]);
    expect(bySearchText.runs[0]?.cockpitRowLabels).toEqual([{ id: 'tier', text: 'VIP', searchText: 'Platinum' }]);
    expect(g.__archivedLabelPrepares).toBe(1);
    store.updateRun(targetB.id, { pluginOptions: { webhooks: true } });
    const search = async (q: string) => (await apiRequest(app, `/api/v1/run-summaries/archived?q=${q}`)).json();
    expect(await search('Platinum')).toMatchObject({ runs: [{ cockpitRowLabels: [{ id: 'tier' }, { id: 'hidden', sidebarOnly: true }] }] });
    expect(await search('Invisible')).toMatchObject({ total: 0 });
    expect(await search('Hidden')).toMatchObject({ total: 0 });
  } finally {
    delete g.__archivedLabelPrepares;
    delete g.__archivedLabelTargets;
    store.close();
  }
});

it('searches archived tasks by Automation name with a single AutomationStore.readNames read', async () => {
  const { app, store, repoRoot, run } = await fixture(false, undefined, 'demo');
  const { AutomationStore } = await import('../features/automations/store.ts');
  const readNamesSpy = vi.spyOn(AutomationStore, 'readNames');
  const listSpy = vi.spyOn(AutomationStore.prototype, 'list');
  try {
    const autoStore = AutomationStore.open(join(repoRoot, '.ai/squawk'));
    const auto = autoStore.create({
      name: 'Dependency audit',
      kind: 'schedule',
      enabled: false,
      schedule: { type: 'daily', hour: 6, minute: 0 },
      task: { prompt: 'Audit deps' },
    }, 'dep-audit');
    const matchedRun = store.createRun({
      title: 'plain-archived-task',
      workflow: 'quick-task',
      task: 'audit',
      steps: [],
      automationTrigger: {
        automationId: auto.id,
        automationRevision: 1,
        receiptId: 'r-dep',
        trigger: 'schedule',
        occurrenceAt: run.createdAt,
      },
    });
    const otherRun = store.createRun({ title: 'other-archived-task', workflow: 'quick-task', task: 'other', steps: [] });
    for (const id of [run.id, matchedRun.id, otherRun.id]) {
      setRunStatus(store, id, 'done');
      store.archive.setArchived(id, true);
    }

    readNamesSpy.mockClear();
    listSpy.mockClear();
    const res = await apiRequest(app, '/api/v1/run-summaries/archived?q=Dependency%20audit');
    expect(res.status).toBe(200);
    const page = await res.json() as { runs: RunSummary[]; total: number };
    expect(page.total).toBe(1);
    expect(page.runs.map(r => r.id)).toEqual([matchedRun.id]);
    expect(page.runs[0]?.cockpitRowLabels).toEqual([{
      id: 'automation',
      text: 'Dependency audit',
      icon: 'zap',
      title: 'Automation: Dependency audit',
      sidebarMark: true,
      searchText: 'Dependency audit',
    }]);
    expect(readNamesSpy).toHaveBeenCalledTimes(1);
    expect(listSpy).not.toHaveBeenCalled();
  } finally {
    readNamesSpy.mockRestore();
    listSpy.mockRestore();
    store.close();
  }
});

it('publishes screen metadata and page actions in health and answers GET /cockpit/screen-entity cleanly', async () => {
  const { app, store, repoRoot } = await fixture();
  try {
    const health = healthResponseSchema.parse(await (await apiRequest(app, '/api/v1/health')).json());
    const autoScreen = health.cockpitScreens?.find(s => s.id === 'automations');
    expect(autoScreen?.subRoutes).toEqual([
      { path: 'new', title: 'New automation' },
      { path: ':automationId', title: 'Edit automation', checkEntity: true },
      { path: ':automationId/log', checkEntity: true },
    ]);
    expect(autoScreen?.workspaceEvents).toEqual(['automation-change']);
    expect(health.cockpitPageActions).toEqual([{
      id: 'github-setup-automations',
      page: '/github',
      label: 'Set up automations',
      order: 10,
      target: { kind: 'page', path: '/automations/new' },
    }]);

    // Seed one automation definition in the project dataDir.
    const { AutomationStore } = await import('../features/automations/store.ts');
    const automationStore = AutomationStore.open(join(repoRoot, '.ai/squawk'));
    automationStore.create({
      name: 'Nightly review',
      kind: 'schedule',
      enabled: true,
      schedule: { type: 'daily', hour: 9, minute: 0 },
      task: { prompt: 'Run nightly review' },
    }, 'auto-1');

    const check = async (query: string, prefix = '/api/v1/p/demo') => {
      const res = await apiRequest(app, `${prefix}/cockpit/screen-entity?${query}`);
      expect(res.status).toBe(200);
      return await res.json() as { exists: boolean | null };
    };
    expect(await check('screenId=automations&path=:automationId&automationId=auto-1')).toEqual({ exists: true });
    expect(await check('screenId=automations&path=:automationId/log&automationId=auto-1')).toEqual({ exists: true });
    expect(await check('screenId=automations&path=:automationId&automationId=missing')).toEqual({ exists: false });
    expect(await check('screenId=automations&path=new')).toEqual({ exists: null });
    expect(await check('screenId=unknown&path=:id&id=1')).toEqual({ exists: null });

    // Disabled Automations hides the /github page action and answers { exists: null } rather than false.
    vi.stubEnv('HSQ_AUTOMATIONS', '0');
    const disabledHealth = healthResponseSchema.parse(await (await apiRequest(app, '/api/v1/health')).json());
    expect(disabledHealth.cockpitPageActions ?? []).toEqual([]);
    expect(await check('screenId=automations&path=:automationId&automationId=auto-1')).toEqual({ exists: null });
    expect(await check('screenId=automations&path=:automationId&automationId=missing')).toEqual({ exists: null });
  } finally {
    store.close();
  }
});

it('omits shadowed route page actions and returns { exists: null } when a plugin entityExists handler throws', async () => {
  const screenEntry = join(import.meta.dirname, '../../scripts/check-pack.mjs');
  const { app, store } = await fixture(true, `
    export default function setup(api) {
      api.registerHttpRoute({ id: 'health-shadow', path: '/api/v1/health', method: 'GET', handle: () => new Response('shadow') });
      api.registerHttpRoute({ id: 'notes-export', path: '/api/v1/notes-export', method: 'GET', handle: () => new Response('ok') });
      api.registerCockpitScreen({
        id: 'notes',
        scope: 'project',
        route: '/notes',
        title: 'Notes',
        entryPath: ${JSON.stringify(screenEntry)},
        subRoutes: [{ path: ':noteId', checkEntity: true }],
        entityExists(_project, params) {
          if (params.noteId === 'boom') throw new Error('handler crashed');
          return params.noteId === 'ok';
        },
      });
      api.registerCockpitPageAction({
        id: 'shadowed',
        page: '/github',
        label: 'Shadowed',
        order: 1,
        target: { kind: 'route', path: '/api/v1/health' },
      });
      api.registerCockpitPageAction({
        id: 'visible',
        page: '/github',
        label: 'Export notes',
        order: 2,
        target: { kind: 'route', path: '/api/v1/notes-export' },
      });
    }
  `);
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    const health = healthResponseSchema.parse(await (await apiRequest(app, '/api/v1/health')).json());
    expect(health.cockpitPageActions?.map(a => a.id)).toEqual(['visible']);

    const okRes = await apiRequest(app, '/api/v1/p/demo/cockpit/screen-entity?screenId=notes&path=:noteId&noteId=ok');
    expect(okRes.status).toBe(200);
    expect(await okRes.json()).toEqual({ exists: true });

    const boomRes = await apiRequest(app, '/api/v1/p/demo/cockpit/screen-entity?screenId=notes&path=:noteId&noteId=boom');
    expect(boomRes.status).toBe(200);
    expect(await boomRes.json()).toEqual({ exists: null });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("'notes' failed"));
  } finally {
    warn.mockRestore();
    store.close();
  }
});

it('bounds live-feed row-label prepare() across 100 run.updated events per project and refreshes on invalidation or reconnect', async () => {
  const { app, store, run } = await fixture(true, `
    globalThis.__liveFeedPrepareCalls = [];
    globalThis.__liveFeedLabelVersion = 'v1';
    export default function setup(api) {
      api.registerCockpitTaskRowLabel({
        id: 'live-tier',
        order: 5,
        prepare(project) {
          globalThis.__liveFeedPrepareCalls.push(project.id);
          const version = globalThis.__liveFeedLabelVersion;
          return () => ({ text: project.id + ':' + version });
        },
      });
    }
  `, 'demo');
  const g = globalThis as { __liveFeedPrepareCalls?: string[]; __liveFeedLabelVersion?: string };
  const calls = g.__liveFeedPrepareCalls!;
  try {
    // 1. full-only connection never invokes prepare().
    const fullController = new AbortController();
    const fullRes = await apiRequest(app, '/api/v1/workspace/events', { signal: fullController.signal });
    expect(fullRes.status).toBe(200);
    const fullReader = fullRes.body!.getReader();
    const decoder = new TextDecoder();
    let fullBuffer = '';
    try {
      while (!fullBuffer.includes('event: ready')) {
        const chunk = await fullReader.read();
        if (chunk.done) break;
        fullBuffer += decoder.decode(chunk.value, { stream: true });
      }
      calls.length = 0;
      store.updateRun(run.id, { title: 'full-only-update' });
      while (!fullBuffer.includes('full-only-update')) {
        const chunk = await fullReader.read();
        if (chunk.done) break;
        fullBuffer += decoder.decode(chunk.value, { stream: true });
      }
      expect(calls).toEqual([]);
    } finally {
      fullController.abort();
      await fullReader.cancel().catch(() => {});
    }

    // 2. 100 live run.updated events on a summary subscriber prepare once.
    const controller = new AbortController();
    const sseRes = await apiRequest(app, '/api/v1/workspace/events?runs=summary', { signal: controller.signal });
    expect(sseRes.status).toBe(200);
    const reader = sseRes.body!.getReader();
    let buffer = '';
    try {
      while (!buffer.includes('event: ready')) {
        const chunk = await reader.read();
        if (chunk.done) break;
        buffer += decoder.decode(chunk.value, { stream: true });
      }
      calls.length = 0;
      for (let i = 1; i <= 100; i++) {
        store.updateRun(run.id, { title: `update-${i}` });
      }
      while (!buffer.includes('update-100')) {
        const chunk = await reader.read();
        if (chunk.done) break;
        buffer += decoder.decode(chunk.value, { stream: true });
      }
      expect(calls).toHaveLength(1);
      const line100 = buffer.split('\n').filter(line => line.startsWith('data: ') && line.includes('update-100')).at(-1);
      expect(JSON.parse(line100!.slice(6))).toMatchObject({
        run: { id: run.id, cockpitRowLabels: [{ id: 'live-tier', text: `${calls[0]}:v1` }] },
      });
    } finally {
      controller.abort();
      await reader.cancel().catch(() => {});
    }

    // 3. Reconnecting prepares fresh labels.
    g.__liveFeedLabelVersion = 'v2';
    const reconnectController = new AbortController();
    const reconnectRes = await apiRequest(app, '/api/v1/workspace/events?runs=summary', { signal: reconnectController.signal });
    expect(reconnectRes.status).toBe(200);
    const reconnectReader = reconnectRes.body!.getReader();
    let reconnectBuffer = '';
    try {
      while (!reconnectBuffer.includes('event: ready')) {
        const chunk = await reconnectReader.read();
        if (chunk.done) break;
        reconnectBuffer += decoder.decode(chunk.value, { stream: true });
      }
      store.updateRun(run.id, { title: 'after-reconnect' });
      while (!reconnectBuffer.includes('after-reconnect')) {
        const chunk = await reconnectReader.read();
        if (chunk.done) break;
        reconnectBuffer += decoder.decode(chunk.value, { stream: true });
      }
      expect(calls).toHaveLength(2);
      const reconnectLine = reconnectBuffer.split('\n').filter(line => line.startsWith('data: ') && line.includes('after-reconnect')).at(-1);
      expect(JSON.parse(reconnectLine!.slice(6))).toMatchObject({
        run: { id: run.id, cockpitRowLabels: [{ id: 'live-tier', text: `${calls[1]}:v2` }] },
      });
    } finally {
      reconnectController.abort();
      await reconnectReader.cancel().catch(() => {});
    }
  } finally {
    delete g.__liveFeedPrepareCalls;
    delete g.__liveFeedLabelVersion;
    store.close();
  }
});

const requestKind = 'request' as const;

it('binds requests to their provider and refuses unknown, disabled and malformed dispatch', async () => {
  const { app, store, read, run } = await fixture(true, `export default function setup(api) {
    api.registerCockpitTaskAction({ id: 'tools', order: 1, enabled: env => env.HSQ_ACTION_TEST !== 'off',
      handlers: { ping: async (project, run, payload) => project.store.updateRun(run.id, { title: payload.title }) },
      actions: () => [{ id: 'ping', label: 'Ping', order: 1, icon: 'send',
        action: { kind: 'request', actionId: 'ping', providerId: 'spoof', payload: { title: 'pinged' } } }] })
  }`);
  const post = (path: string, body: unknown) => apiRequest(app, `/api/v1/p/demo/runs/${run.id}/${path}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  try {
    const body = { providerId: 'tools', payload: { title: 'pinged' } };
    const response = cockpitTaskItemsSchema.parse(await (await read(run.id)).json());
    expect(response.actions?.[0]?.action).toEqual({ kind: requestKind, actionId: 'ping', ...body });
    const path = 'cockpit-actions/ping';
    expect((await post('notify', { notify: false })).status).toBe(404);
    expect((await post(path, { providerId: 'spoof' })).status).toBe(404);
    expect((await post('cockpit-actions/unknown', body)).status).toBe(404);
    expect((await post(path, { ...body, payload: { x: 'x'.repeat(4097) } })).status).toBe(400);
    expect((await post(path, body)).status).toBe(200);
    expect(store.getRun(run.id)?.title).toBe('pinged');
    vi.stubEnv('HSQ_ACTION_TEST', 'off');
    expect((await post(path, body)).status).toBe(404);
    expect(cockpitTaskItemsSchema.parse(await (await read(run.id)).json()).actions).toEqual([]);
  } finally { store.close(); }
});

it('offers only reachable task destinations, but keeps Stop when a destination disappears', async () => {
  const { app, store, read, run, home, openEntry } = await fixture(false, undefined, 'default');
  const { mergeWriteWorkspaceConfig } = await import('../workspace/config.ts');
  const items = async () => cockpitTaskItemsSchema.parse(await (await read(run.id)).json());
  const actions = async () => (await items()).actions;
  try {
    expect(await actions()).toEqual([]);
    await mergeWriteWorkspaceConfig(config => {
      const entry = config.projects.find(p => p.id === openEntry.id)!;
      entry.webhook = { url: 'https://bot.example/hook?secret=hidden' };
    }, home);
    expect((await items()).badges).toEqual([]);
    store.updateRun(run.id, { pluginOptions: { webhooks: true } });
    expect((await items()).badges).toEqual([{ id: 'notifying-status', order: 10, icon: 'send', tone: 'success', label: 'Notifying Task webhook', title: 'Task webhook: bot.example/hook' }]);
    store.updateRun(run.id, { pluginOptions: { webhooks: false } });
    const available = await actions();
    expect(available).toMatchObject([{ id: 'handoff', action: { kind: 'dialog', payload: { mode: 'handoff' } } }]);
    expect(JSON.stringify(available)).not.toContain('secret');
    const agent = { id: 'robot', name: 'Private', agent: true, tasks: false, url: 'https://agent.example/' };
    await mergeWriteWorkspaceConfig(config => {
      const entry = config.projects.find(p => p.id === openEntry.id)!;
      delete entry.webhook;
      entry.webhooks = [agent];
    }, home);
    expect(await actions()).toEqual([]);
    await mergeWriteWorkspaceConfig(config => {
      const entry = config.projects.find(p => p.id === openEntry.id)!;
      entry.webhooks = [agent,
        { id: 'team', name: 'Team bot', agent: false, tasks: true, url: 'https://bot.example/hooks/cez' },
        { id: 'ops', name: 'Ops pager', agent: true, tasks: true, url: 'https://ops.example/page' },
      ];
    }, home);
    const multiple = await actions();
    expect(multiple).toMatchObject([{
      meta: 'Team bot and Ops pager', metaTitle: 'Team bot: bot.example/hooks/cez; Ops pager: ops.example/page',
      action: { payload: { multiple: true, destinations: 'Team bot: bot.example/hooks/cez\nOps pager: ops.example/page' } },
    }]);
    expect(JSON.stringify(multiple)).not.toContain('Private');
    store.updateRun(run.id, { pluginOptions: { webhooks: true } });
    expect((await items()).badges).toMatchObject([{ label: 'Notifying Team bot and Ops pager', title: 'Team bot: bot.example/hooks/cez; Ops pager: ops.example/page' }]);
    expect((await actions())?.map(a => a.id)).toEqual(['handoff-note', 'handoff-stop']);
    await mergeWriteWorkspaceConfig(config => {
      const entry = config.projects.find(p => p.id === openEntry.id)!;
      delete entry.webhook;
      delete entry.webhooks;
    }, home);
    expect((await items()).badges).toMatchObject([{ label: 'Notifying' }]);
    expect((await actions())?.map(a => a.id)).toEqual(['handoff-stop']);
    const res = await apiRequest(app, `/api/v1/runs/${run.id}/cockpit-actions/stop-notify`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ providerId: 'webhooks' }),
    });
    expect(res.status).toBe(200);
    expect(store.getRun(run.id)?.pluginOptions).toEqual({ webhooks: false });
    expect(store.eventLog.readEvents(run.id)).toContainEqual(expect.objectContaining({ type: 'cockpit.note', text: 'Stopped notifying the webhook', evidence: { type: 'handoff', notify: false } }));
  } finally { store.close(); }
});

it('serves project-specific new-task toggle data without plugin assets', async () => {
  const { app, store } = await fixture(true, `export default api => api.registerCockpitNewTaskOption({
    id: 'notes', group: 'access', order: 2,
    describe: project => ({ kind: 'toggle', label: project.id, defaultValue: true }),
  })`);
  try {
    const response = await apiRequest(app, '/api/v1/p/demo/cockpit/new-task-options');
    expect(await response.json()).toEqual([{ id: 'notes', group: 'access', order: 2, kind: 'toggle', label: 'demo', defaultValue: true }]);
  } finally { store.close(); }
});

it('delivers non-webhooks new-task option values to the plugin at task start, persists them across restarts, and rejects unknown options', async () => {
  const { RunStore } = await import('../runs/store.ts');
  const { projectPaths } = await import('../project-paths.ts');
  const { app, store, repoRoot } = await fixture(true, `
    const received = [];
    export default api => {
      api.registerCockpitNewTaskOption({
        id: 'notes-auto', group: 'access', order: 2,
        describe: () => ({ kind: 'toggle', label: 'Auto notes', defaultValue: false }),
      });
      api.registerCockpitNewTaskOption({
        id: 'notes-strict', group: 'run', order: 3,
        describe: () => ({ kind: 'toggle', label: 'Strict notes', defaultValue: true }),
      });
      api.onRunLifecycle({
        'run.created': ({ run }) => {
          received.push({ id: run.id, pluginOptions: run.pluginOptions ?? null });
        },
      });
      api.registerCockpitTaskBadge({
        id: 'notes-opt', order: 5,
        describe: (_project, run) => run.pluginOptions?.['notes-auto'] ? { icon: 'sparkles', label: 'Auto notes on' } : null,
      });
      api.registerHttpRoute({
        id: 'notes-received', method: 'GET', path: '/api/v1/notes/received',
        handle: () => Response.json(received),
      });
    };
  `);
  let reopened: ReturnType<typeof RunStore.open> | undefined;
  try {
    const created = store.createRun({
      title: 'Plugin opt', task: 'Plugin opt', workflow: 'quick-task', steps: [],
      pluginOptions: { 'notes-auto': true, 'notes-strict': false },
    });
    expect(created.pluginOptions).toEqual({ 'notes-auto': true, 'notes-strict': false });

    const received = await (await apiRequest(app, '/api/v1/notes/received')).json() as Array<{ id: string; pluginOptions: Record<string, boolean> | null }>;
    expect(received).toContainEqual({ id: created.id, pluginOptions: { 'notes-auto': true, 'notes-strict': false } });

    const items = await (await apiRequest(app, `/api/v1/runs/${created.id}/cockpit-items`)).json() as { badges: Array<{ label: string }> };
    expect(items.badges).toMatchObject([{ label: 'Auto notes on' }]);

    expect(() => store.createRun({ title: 'bad', task: 'bad', workflow: 'quick-task', steps: [], pluginOptions: { ghost: true } }))
      .toThrow('Invalid task option: ghost');
    expect(() => store.createRun({ title: 'bad', task: 'bad', workflow: 'quick-task', steps: [], pluginOptions: { 'notes-auto': 'yes' as unknown as boolean } }))
      .toThrow('Invalid task option: notes-auto');
    expect(store.queries.listRuns()).toHaveLength(2);

    store.close();
    reopened = RunStore.open(projectPaths(repoRoot).write);
    expect(reopened.getRun(created.id)?.pluginOptions).toEqual({ 'notes-auto': true, 'notes-strict': false });
    expect(reopened.queries.listRunSummaries().runs.find(r => r.id === created.id)?.pluginOptions)
      .toEqual({ 'notes-auto': true, 'notes-strict': false });
  } finally {
    reopened?.close();
    store.close();
  }
});

it('draws old Webhooks lines with an installed plugin, hides them without one, and never rewrites the file', async () => {
  const claim = (body: string) => `export default api => api.registerCockpitTranscriptEvent({
    id: 'pager', eventTypes: ['handoff', 'webhook.failed'], createTranslator: () => { ${body} },
  })`;
  const installed = claim(`
    let on = false;
    return event => {
      if (event.type !== 'handoff') return { text: 'Failed: ' + event.error, tone: 'danger' };
      const text = !event.notify ? 'Stopped' : on ? 'Note sent' : 'Handed off';
      on = event.notify;
      return { text, tone: 'dim' };
    };`);
  for (const [plugin, drawn] of [[installed, ['Handed off', 'Saved', 'Note sent', 'Failed: HTTP 503']], [undefined, ['Saved']]] as const) {
    const { app, store, run, repoRoot } = await fixture(true, plugin);
    try {
      store.eventLog.appendEvent(run.id, { type: 'handoff', notify: true, message: 'PRIVATE' });
      store.eventLog.appendEvent(run.id, { type: 'cockpit.note', text: 'Saved', tone: 'dim', evidence: { type: 'handoff', notify: true } });
      store.eventLog.appendEvent(run.id, { type: 'handoff', notify: true });
      store.eventLog.appendEvent(run.id, { type: 'webhook.failed', error: 'HTTP 503' });
      store.eventLog.appendEvent(run.id, { type: 'webhook.report', title: 'PRIVATE' });
      store.persistence.flush();
      const file = join(repoRoot, '.ai/squawk/runs', `${run.id}.ndjson`);
      const saved = readFileSync(file, 'utf8');
      const response = await (await apiRequest(app, `/api/v1/runs/${run.id}/history`)).json() as { events: Array<{ type: string; text?: string }> };
      expect(response.events.map(line => line.text)).toEqual(drawn);
      expect(new Set(response.events.map(line => line.type))).toEqual(new Set(['cockpit.note']));
      expect(JSON.stringify(response)).not.toMatch(/PRIVATE|evidence/);
      expect(readFileSync(file, 'utf8')).toBe(saved);
    } finally { store.close(); }
  }
});
