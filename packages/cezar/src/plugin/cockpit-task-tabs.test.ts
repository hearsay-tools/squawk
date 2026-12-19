import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MAX_COCKPIT_TASK_TAB_MATCH_IDS, MAX_COCKPIT_TASK_TABS } from '@open-mercato/cezar-contract/cockpit-items';
import { RUN_STATUS } from '@open-mercato/cezar-contract/test-factories.testkit';
import { afterEach, expect, it, vi } from 'vitest';
import type { ServerPluginContext, ServerProjectHandle } from '../core/server-hook-registry.ts';

const dirs: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function fresh() {
  vi.resetModules();
  const { runPluginSetup } = await import('./api.ts');
  const { createCockpitPlaces, sealCockpitPlaces } = await import('../core/cockpit-places/index.ts');
  return { runPluginSetup, createCockpitPlaces, sealCockpitPlaces };
}

function makeScreenEntry(): string {
  const dir = mkdtempSync(join(tmpdir(), 'cockpit-task-tabs-screen-'));
  dirs.push(dir);
  const entryPath = join(dir, 'index.mjs');
  writeFileSync(entryPath, 'export default function Screen() { return null; }\n');
  return entryPath;
}

const route = { id: 'notes', method: 'GET', path: '/api/v1/notes', handle: () => new Response() } as const;
const project = { id: 'demo' } as ServerProjectHandle;
const context = {} as ServerPluginContext;
const run = { id: 'task-1', status: RUN_STATUS.done, archived: false, automationId: undefined };

it('registers task tabs in a dedicated namespace, validates bounds, rolls back atomically, and seals at boot', async () => {
  const { runPluginSetup, sealCockpitPlaces, createCockpitPlaces } = await fresh();
  const entryPath = makeScreenEntry();
  const contributions = await runPluginSetup(api => {
    api.registerHttpRoute(route);
    api.registerCockpitScreen({ id: 'notes', scope: 'project', route: '/notes', title: 'Notes', entryPath });
    api.registerCockpitNavigation({ id: 'shared', scope: 'project', label: 'Notes', icon: 'file-text', order: 10, target: { kind: 'page', path: '/notes' } });
    api.registerCockpitTaskTab({
      id: 'shared',
      order: 10,
      groupLabel: 'Notes',
      icon: 'file-text',
      tabs: () => [{ id: 'tab-1', title: 'Overview', target: { kind: 'page', path: '/notes' } }],
    });
  });
  expect(contributions.cockpitTaskTabs).toEqual(['shared']);
  expect((await createCockpitPlaces({ env: {} }).taskView(project, run)).tabGroups).toEqual([]);

  for (const bad of [
    { id: 'Bad Id', order: 1, tabs: () => [] },
    { id: 'shared', order: 1, tabs: () => [] },
    { id: 'float-order', order: 1.5, tabs: () => [] },
    { id: 'long-label', order: 1, groupLabel: 'x'.repeat(81), tabs: () => [] },
    { id: 'control-label', order: 1, groupLabel: 'bad\nlabel', tabs: () => [] },
    { id: 'untrimmed-icon', order: 1, icon: ' file-text ', tabs: () => [] },
    { id: 'async-enabled', order: 1, enabled: (async () => true) as unknown as () => boolean, tabs: () => [] },
    { id: 'async-watch', order: 1, watch: (async () => undefined) as unknown as () => void, tabs: () => [] },
    { id: 'bad-target-kind', order: 1, targetKind: 'page', tabs: () => [] },
    { id: 'extra-key', order: 1, tabs: () => [], extra: true },
  ]) {
    await expect(runPluginSetup(api => {
      api.registerCockpitTaskTab({ id: 'innocent', order: 99, tabs: () => [] });
      api.registerCockpitTaskTab(bad as Parameters<typeof api.registerCockpitTaskTab>[0]);
    })).rejects.toThrow(/Cockpit task tab/);
  }
  await expect(runPluginSetup(api => {
    api.registerCockpitTaskTab({ id: 'dup', order: 1, tabs: () => [] });
    api.registerCockpitTaskTab({ id: 'dup', order: 2, tabs: () => [] });
  })).rejects.toThrow(/twice/);

  sealCockpitPlaces();
  const cockpit = createCockpitPlaces({ env: {} });
  expect((cockpit.health().navigation ?? []).map(item => item.id)).toEqual(['shared']);
  expect((await cockpit.taskView(project, run)).tabGroups).toEqual([{
    id: 'shared',
    label: 'Notes',
    icon: 'file-text',
    tabs: [{ id: 'tab-1', title: 'Overview', target: { kind: 'page', path: '/notes' } }],
  }]);
  await expect(runPluginSetup(api => api.registerCockpitTaskTab({ id: 'late', order: 1, tabs: () => [] }))).rejects.toThrow(/sealed/);
});

it('evaluates sync/async providers, enforces target ownership, truncates deterministically, and marks failed artifact providers incomplete', async () => {
  const { runPluginSetup, sealCockpitPlaces, createCockpitPlaces } = await fresh();
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const entryPath = makeScreenEntry();
  const seenRuns: unknown[] = [];

  await runPluginSetup(api => {
    api.registerHttpRoute(route);
    api.registerCockpitScreen({ id: 'notes', scope: 'project', route: '/notes', title: 'Notes', entryPath });
    api.registerCockpitTaskTab({
      id: 'owner-links',
      order: 20,
      groupLabel: 'Notes',
      tabs: async (_project, summary) => {
        seenRuns.push(summary);
        return [
          { id: 'screen', title: 'Details', target: { kind: 'page', path: '/notes/item-1' } },
          { id: 'raw', title: 'Raw JSON', target: { kind: 'route', path: '/api/v1/notes' } },
        ];
      },
    });
  });

  await runPluginSetup(api => {
    api.registerCockpitTaskTab({
      id: 'empty-artifact',
      order: 5,
      groupLabel: 'Reports',
      icon: 'file-text',
      targetKind: 'artifact',
      tabs: () => [],
    });
    api.registerCockpitTaskTab({
      id: 'empty-non-artifact',
      order: 6,
      tabs: () => [],
    });
    api.registerCockpitTaskTab({
      id: 'overflow-tabs',
      order: 10,
      groupLabel: 'Many',
      targetKind: 'artifact',
      tabs: () => Array.from({ length: MAX_COCKPIT_TASK_TABS + 1 }, (_, i) => ({
        id: `tab-${i}`,
        title: `Tab ${i}`,
        target: { kind: 'artifact', artifactId: `art-${i}` },
      })),
    });
    api.registerCockpitTaskTab({
      id: 'overflow-match-ids',
      order: 11,
      targetKind: 'artifact',
      tabs: () => [{
        id: 'latest',
        title: 'Versioned',
        matchIds: Array.from({ length: MAX_COCKPIT_TASK_TAB_MATCH_IDS + 1 }, (_, i) => `v-${i}`),
        target: { kind: 'artifact', artifactId: 'latest' },
      }],
    });
    api.registerCockpitTaskTab({
      id: 'throws-artifact',
      order: 12,
      groupLabel: 'Broken',
      icon: 'file-text',
      targetKind: 'artifact',
      tabs: () => { throw new Error('disk offline'); },
    });
    api.registerCockpitTaskTab({
      id: 'timeout-artifact',
      order: 13,
      targetKind: 'artifact',
      tabs: () => new Promise(() => undefined),
    });
    api.registerCockpitTaskTab({
      id: 'invalid-artifact',
      order: 14,
      targetKind: 'artifact',
      tabs: () => 'not-an-array' as unknown as [],
    });
    api.registerCockpitTaskTab({
      id: 'foreign-page',
      order: 15,
      tabs: () => [{ id: 'steal', title: 'Steal', target: { kind: 'page', path: '/notes' } }],
    });
    api.registerCockpitTaskTab({
      id: 'foreign-route',
      order: 16,
      tabs: () => [{ id: 'steal', title: 'Steal', target: { kind: 'route', path: '/api/v1/notes' } }],
    });
    api.registerCockpitTaskTab({
      id: 'disabled-artifact',
      order: 17,
      targetKind: 'artifact',
      enabled: env => env.SHOW === '1',
      tabs: () => [],
    });
  });

  sealCockpitPlaces();
  const { tabGroups: groups } = await createCockpitPlaces({
    env: {},
    servesCockpitLink: path => path === '/api/v1/notes',
    timeoutMs: 30,
  }).taskView(project, { ...run, secret: 'stripped' } as typeof run);

  expect(seenRuns).toEqual([run]);
  expect(Object.isFrozen(seenRuns[0])).toBe(true);
  expect(groups.map(g => g.id)).toEqual([
    'empty-artifact',
    'overflow-tabs',
    'overflow-match-ids',
    'throws-artifact',
    'timeout-artifact',
    'invalid-artifact',
    'owner-links',
  ]);
  expect(groups[0]).toEqual({ id: 'empty-artifact', label: 'Reports', icon: 'file-text', targetKind: 'artifact', tabs: [] });
  expect(groups[1]?.truncated).toBe(true);
  expect(groups[1]?.tabs).toHaveLength(MAX_COCKPIT_TASK_TABS);
  expect(groups[1]?.tabs[0]?.id).toBe('tab-0');
  expect(groups[1]?.tabs[MAX_COCKPIT_TASK_TABS - 1]?.id).toBe(`tab-${MAX_COCKPIT_TASK_TABS - 1}`);
  expect(groups[2]?.truncated).toBe(true);
  expect(groups[2]?.tabs[0]?.matchIds).toHaveLength(MAX_COCKPIT_TASK_TAB_MATCH_IDS);
  expect(groups[2]?.tabs[0]?.matchIds?.[0]).toBe('v-0');
  expect(groups[3]).toEqual({ id: 'throws-artifact', label: 'Broken', icon: 'file-text', targetKind: 'artifact', incomplete: true, tabs: [] });
  expect(groups[4]).toEqual({ id: 'timeout-artifact', targetKind: 'artifact', incomplete: true, tabs: [] });
  expect(groups[5]).toEqual({ id: 'invalid-artifact', targetKind: 'artifact', incomplete: true, tabs: [] });
  expect(groups[6]?.tabs.map(t => t.id)).toEqual(['screen', 'raw']);
  expect(warn).toHaveBeenCalled();

  // Shadowed GET route is omitted without dropping sibling page tabs.
  const { tabGroups: shadowed } = await createCockpitPlaces({
    env: {},
    servesCockpitLink: () => false,
    timeoutMs: 30,
  }).taskView(project, run);
  expect(shadowed.find(g => g.id === 'owner-links')?.tabs.map(t => t.id)).toEqual(['screen']);
});

it('starts enabled task-tab watches, isolates throws, and disposes idempotently', async () => {
  const { runPluginSetup, sealCockpitPlaces, createCockpitPlaces } = await fresh();
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const started: string[] = [];
  const disposed: string[] = [];

  await runPluginSetup(api => {
    api.registerCockpitTaskTab({
      id: 'first',
      order: 1,
      tabs: () => [],
      watch: () => {
        started.push('first');
        return () => { disposed.push('first'); };
      },
    });
    api.registerCockpitTaskTab({
      id: 'broken-watch',
      order: 2,
      tabs: () => [],
      watch: () => { throw new Error('watch boom'); },
    });
    api.registerCockpitTaskTab({
      id: 'broken-dispose',
      order: 3,
      tabs: () => [],
      watch: () => {
        started.push('broken-dispose');
        return () => { throw new Error('dispose boom'); };
      },
    });
    api.registerCockpitTaskTab({
      id: 'disabled',
      order: 4,
      enabled: () => false,
      tabs: () => [],
      watch: () => { started.push('disabled'); },
    });
  });
  sealCockpitPlaces();

  const stop = createCockpitPlaces({ env: {} }).watchTaskTabs(project, context);
  expect(started).toEqual(['first', 'broken-dispose']);
  stop();
  stop();
  expect(disposed).toEqual(['first']);
  expect(warn).toHaveBeenCalledWith(expect.stringContaining("'broken-watch' failed"));
  expect(warn).toHaveBeenCalledWith(expect.stringContaining("'broken-dispose' failed"));
});

it('redacts credentials and strips control characters from task-tab enabled() and tabs() errors', async () => {
  const { runPluginSetup, sealCockpitPlaces, createCockpitPlaces } = await fresh();
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

  await runPluginSetup(api => {
    api.registerCockpitTaskTab({
      id: 'enabled-secret',
      order: 1,
      targetKind: 'artifact',
      enabled: () => { throw new Error('auth failed\nBearer super-secret-enabled-token'); },
      tabs: () => [],
    });
    api.registerCockpitTaskTab({
      id: 'tabs-secret',
      order: 2,
      targetKind: 'artifact',
      tabs: async () => { throw new Error('upstream 401\r\nBearer super-secret-tabs-token'); },
    });
  });
  sealCockpitPlaces();

  const { tabGroups: groups } = await createCockpitPlaces({ env: {}, timeoutMs: 50 }).taskView(project, run);
  expect(groups).toEqual([
    { id: 'enabled-secret', targetKind: 'artifact', incomplete: true, tabs: [] },
    { id: 'tabs-secret', targetKind: 'artifact', incomplete: true, tabs: [] },
  ]);
  const logged = warn.mock.calls.map(call => call.map(String).join(' ')).join('\n');
  expect(logged).toContain('Bearer [redacted]');
  expect(logged).not.toContain('super-secret-enabled-token');
  expect(logged).not.toContain('super-secret-tabs-token');
  for (const call of warn.mock.calls) {
    expect(String(call[0])).not.toMatch(/[\r\n]/);
  }
});

it('handles null-prototype rejections, throwing tab getters, shadowed artifact routes, and async watch disposers', async () => {
  const { runPluginSetup, sealCockpitPlaces, createCockpitPlaces } = await fresh();
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

  await runPluginSetup(api => {
    api.registerHttpRoute({
      id: 'shadowed-art-route',
      method: 'GET',
      path: '/api/v1/plugins/shadowed-art/view',
      handle: () => new Response('ok'),
    });
    api.registerCockpitTaskTab({
      id: 'null-proto',
      order: 1,
      targetKind: 'artifact',
      tabs: () => Promise.reject(Object.create(null)),
    });
    api.registerCockpitTaskTab({
      id: 'throwing-getter',
      order: 2,
      targetKind: 'artifact',
      tabs: () => [{
        id: 'bad',
        title: 'Bad',
        get matchIds(): string[] { throw new Error('getter boom'); },
        target: { kind: 'artifact', artifactId: 'a1' },
      }],
    });
    api.registerCockpitTaskTab({
      id: 'shadowed-art',
      order: 3,
      targetKind: 'artifact',
      tabs: () => [
        { id: 'live', title: 'Live', target: { kind: 'artifact', artifactId: 'a1' } },
        { id: 'hidden', title: 'Hidden', matchIds: ['a2'], target: { kind: 'route', path: '/api/v1/plugins/shadowed-art/view' } },
      ],
      watch: () => async () => { throw new Error('async dispose boom'); },
    });
  });
  sealCockpitPlaces();

  const cockpit = createCockpitPlaces({ env: {}, servesCockpitLink: () => false, timeoutMs: 50 });
  const { tabGroups: groups } = await cockpit.taskView(project, run);
  expect(groups).toEqual([
    { id: 'null-proto', targetKind: 'artifact', incomplete: true, tabs: [] },
    { id: 'throwing-getter', targetKind: 'artifact', incomplete: true, tabs: [] },
    {
      id: 'shadowed-art',
      targetKind: 'artifact',
      truncated: true,
      tabs: [{ id: 'live', title: 'Live', target: { kind: 'artifact', artifactId: 'a1' } }],
    },
  ]);

  const stop = cockpit.watchTaskTabs(project, context);
  stop();
  await new Promise(resolve => setImmediate(resolve));
  expect(warn).toHaveBeenCalledWith(expect.stringContaining("'shadowed-art' failed: async dispose boom"));
});
