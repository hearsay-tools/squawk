import { RUN_STATUS } from '@open-mercato/cezar-contract/test-factories.testkit';
import { afterEach, expect, it, vi } from 'vitest';

afterEach(() => { vi.restoreAllMocks(); });

async function fresh() {
  vi.resetModules();
  const { runPluginSetup } = await import('./api.ts');
  const cockpit = await import('../core/cockpit-items.ts');
  return { runPluginSetup, ...cockpit };
}

const route = { id: 'notice', method: 'GET', path: '/api/v1/notice', handle: () => new Response() } as const;
const target = { kind: 'route', path: route.path } as const;
const item = { id: 'notice', scope: 'project', label: 'Notice', icon: 'Bell', order: 10, target } as const;
const run = { id: 'task', status: RUN_STATUS.done, automationId: 'auto' };

it('resolves routes after setup, orders visible links by order then ID and seals snapshots', async () => {
  const { runPluginSetup, cockpitNavigation, sealCockpitItems } = await fresh();
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const mutable = { ...item, target: { ...target } };
  await runPluginSetup(api => {
    api.registerCockpitNavigation(mutable);
    api.registerCockpitNavigation({ ...item, id: 'all', scope: 'workspace', enabled: env => env.SHOW === 'yes' });
    api.registerCockpitNavigation({ ...item, id: 'early', order: 1, target: { kind: 'page', path: '/activity' } });
    api.registerCockpitNavigation({ ...item, id: 'hidden', scope: 'workspace', target: { kind: 'page', path: '/activity' }, enabled: () => { throw new Error('broken'); } });
    api.registerHttpRoute(route);
  });
  expect(cockpitNavigation({})).toEqual([]);
  sealCockpitItems();
  Object.assign(mutable.target, { path: '/other' });
  expect(cockpitNavigation({ SHOW: 'yes' }).map(link => link.id)).toEqual(['early', 'all', 'notice']);
  expect(cockpitNavigation({})).toEqual([expect.objectContaining({ id: 'early' }), item]);
  expect(warn).toHaveBeenCalledWith(expect.stringContaining("'hidden' failed"));
  await expect(runPluginSetup(api => api.registerCockpitTaskLine({ id: 'late', render: () => null }))).rejects.toThrow(/sealed/);
});

it.each([
  { ...route, method: 'POST' }, { ...route, method: 'ALL' },
  { ...route, path: '/api/v1/:id' }, { ...route, path: '/api/v1/news/*' },
] as const)('rejects $method $path as a target without committing the route or provider', async handler => {
  const { runPluginSetup, sealCockpitItems, cockpitTaskLines } = await fresh();
  await expect(runPluginSetup(api => {
    api.registerHttpRoute(handler);
    api.registerCockpitTaskLine({ id: 'partial', render: () => ({ text: 'partial' }) });
    api.registerCockpitNavigation({ ...item, target: { ...target, path: handler.path } });
  })).rejects.toThrow(/Cockpit/);
  await runPluginSetup(api => api.registerHttpRoute(route));
  sealCockpitItems();
  expect(cockpitTaskLines(run, {})).toEqual([]);
});

it('rejects invalid IDs, duplicates across kinds and plugins, and repeated destinations within a setup', async () => {
  const { runPluginSetup } = await fresh();
  const line = { id: item.id, render: () => null };
  await expect(runPluginSetup(api => api.registerCockpitTaskLine({ ...line, id: 'bad id' }))).rejects.toThrow(/Cockpit/);
  await expect(runPluginSetup(api => {
    api.registerHttpRoute(route);
    api.registerCockpitNavigation(item);
    api.registerCockpitNavigation({ ...item, id: 'second' });
  })).rejects.toThrow(/project.*notice/);
  await expect(runPluginSetup(api => {
    api.registerHttpRoute(route);
    api.registerCockpitNavigation(item);
    api.registerCockpitTaskLine(line);
  })).rejects.toThrow(/notice/);
  await runPluginSetup(api => api.registerCockpitTaskLine(line));
  await expect(runPluginSetup(api => api.registerCockpitTaskLine(line))).rejects.toThrow(/notice/);
});

it('isolates broken providers, passes only task facts and checks ownership on each render', async () => {
  const { runPluginSetup, sealCockpitItems, cockpitTaskLines } = await fresh();
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const link = { label: 'Notice', target };
  await runPluginSetup(api => {
    api.registerHttpRoute(route);
    api.registerCockpitTaskLine({ id: 'mine', render: (_, env) => env.SHOW ? { text: 'Open', link } : null });
  });
  await expect(runPluginSetup(api => api.registerCockpitNavigation(item))).rejects.toThrow(/GET/);
  await runPluginSetup(api => {
    api.registerCockpitTaskLine({ id: 'foreign', render: () => ({ text: 'Other', link }) });
    api.registerCockpitTaskLine({ id: 'broken', render: () => { throw new Error('broken'); } });
    api.registerCockpitTaskLine({ id: 'invalid', render: () => ({ text: 'x'.repeat(241) }) });
  });
  await runPluginSetup(api => api.registerCockpitTaskLine({ id: 'spoof', render: () => ({ id: 'other', text: 'wrong ID' }) }));
  const render = vi.fn(() => ({ text: 'OK' }));
  await runPluginSetup(api => api.registerCockpitTaskLine({ id: 'ok', render }));
  sealCockpitItems();
  const ok = { id: 'ok', text: 'OK' };
  const task = { ...run, privateData: 'hidden' };
  expect(cockpitTaskLines(task, {})).toEqual([ok]);
  expect(warn).toHaveBeenCalledWith(expect.stringContaining("'broken' failed"));
  expect(render).toHaveBeenCalledWith(run, {});
  expect(cockpitTaskLines(run, { SHOW: 'yes' })).toEqual([{ id: 'mine', text: 'Open', link }, ok]);
});
