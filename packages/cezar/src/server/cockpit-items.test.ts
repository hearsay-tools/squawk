import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { healthResponseSchema } from '@open-mercato/cezar-contract/health';
import { cockpitTaskItemsSchema } from '@open-mercato/cezar-contract/cockpit-items';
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
  const { testHome } = await import('../home/test-home.testkit.ts');
  const { RunStore } = await import('../runs/store.ts');
  const { createApp } = await import('./server.ts');
  const store = RunStore.open(join(repoRoot, '.ai/squawk'));
  const app = createApp({ home: testHome(), repoRoot, store, manager: {} as RunManager, version: 'test', bootProjectId: 'demo' });
  const navigation = async () => healthResponseSchema.parse(await (await apiRequest(app, '/api/v1/health')).json()).navigation ?? [];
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
  return { store, navigation, read, lines, run, automate };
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
