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
const run = { id: 'task', status: RUN_STATUS.done, archived: false, automationId: 'auto' };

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

it('registers task filters in their own namespace, validates bounds and rolls back failures atomically', async () => {
  const { runPluginSetup, sealCockpitItems, cockpitTaskFilters, cockpitNavigation, MAX_COCKPIT_TASK_FILTERS } = await fresh();
  // Same ID across navigation and taskFilter namespaces is allowed.
  const contributions = await runPluginSetup(api => {
    api.registerHttpRoute(route);
    api.registerCockpitNavigation({ ...item, id: 'shared' });
    api.registerCockpitTaskFilter({ id: 'shared', label: 'Shared', emptyText: 'No shared tasks.', order: 20, matches: () => true });
    api.registerCockpitTaskFilter({ id: 'beta', label: 'Beta', order: 10, enabled: env => env.BETA !== '0', matches: () => false });
    api.registerCockpitTaskFilter({ id: 'alpha', label: 'Alpha', order: 10, matches: () => false });
  });
  expect(contributions.cockpitTaskFilters).toEqual(['shared', 'beta', 'alpha']);
  expect(cockpitTaskFilters({})).toEqual([]);

  // Reserved IDs, duplicates inside taskFilter, bad schema, and async callbacks all roll back the whole plugin.
  for (const bad of [
    { id: 'all', label: 'All', order: 1, matches: () => true },
    { id: 'direct', label: 'Direct', order: 1, matches: () => true },
    { id: 'shared', label: 'Dup across plugins', order: 1, matches: () => true },
    { id: 'too-long-label', label: 'x'.repeat(41), order: 1, matches: () => true },
    { id: 'too-long-empty', label: 'Ok', emptyText: 'x'.repeat(161), order: 1, matches: () => true },
    { id: 'control-char', label: 'Bad\nLabel', order: 1, matches: () => true },
    { id: 'untrimmed', label: ' Spaced ', order: 1, matches: () => true },
    { id: 'float-order', label: 'Float', order: 1.5, matches: () => true },
    { id: 'async-matches', label: 'Async', order: 1, matches: (async () => true) as unknown as () => boolean },
    { id: 'async-enabled', label: 'Async', order: 1, enabled: (async () => true) as unknown as () => boolean, matches: () => true },
  ]) {
    await expect(runPluginSetup(api => {
      api.registerCockpitTaskFilter({ id: 'innocent', label: 'Innocent', order: 99, matches: () => false });
      api.registerCockpitTaskFilter(bad);
    })).rejects.toThrow(/Cockpit task filter/);
  }
  await expect(runPluginSetup(api => {
    api.registerCockpitTaskFilter({ id: 'dup', label: 'One', order: 1, matches: () => false });
    api.registerCockpitTaskFilter({ id: 'dup', label: 'Two', order: 2, matches: () => false });
  })).rejects.toThrow(/twice/);

  // Cap at 16 filters per host; 17th rolls back cleanly.
  const remaining = MAX_COCKPIT_TASK_FILTERS - 3;
  await runPluginSetup(api => {
    for (let i = 0; i < remaining; i++) {
      api.registerCockpitTaskFilter({ id: `f-${String(i).padStart(2, '0')}`, label: `F${i}`, order: 50 + i, matches: () => false });
    }
  });
  await expect(runPluginSetup(api => {
    api.registerCockpitTaskFilter({ id: 'seventeenth', label: 'Too many', order: 99, matches: () => false });
  })).rejects.toThrow(/at most 16/);

  sealCockpitItems();
  expect(cockpitNavigation({}).map(link => link.id)).toEqual(['shared']);
  expect(cockpitTaskFilters({}).slice(0, 3).map(filter => filter.id)).toEqual(['alpha', 'beta', 'shared']);
  expect(cockpitTaskFilters({ BETA: '0' }).map(filter => filter.id)).not.toContain('beta');
  expect(cockpitTaskFilters({}).map(filter => filter.id)).not.toContain('innocent');
  await expect(runPluginSetup(api => api.registerCockpitTaskFilter({ id: 'late', label: 'Late', order: 1, matches: () => false }))).rejects.toThrow(/sealed/);
});

it('projects active filters, marks throwing or invalid predicates unknown, and excludes unknown runs from direct and filter sweeps', async () => {
  const { runPluginSetup, sealCockpitItems, projectCockpitTaskFilters, resolveCockpitTaskFilterPredicate } = await fresh();
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const seen: unknown[] = [];
  await runPluginSetup(api => {
    api.registerCockpitTaskFilter({
      id: 'flagged', label: 'Flagged', order: 10, enabled: env => env.ON !== '0',
      matches: (summary) => { seen.push(summary); return summary.id.startsWith('flag-'); },
    });
    api.registerCockpitTaskFilter({
      id: 'flaky', label: 'Flaky', order: 20,
      matches: (summary) => {
        if (summary.id === 'throws') throw new Error('boom');
        if (summary.id === 'async-ret') return Promise.resolve(true) as unknown as boolean;
        if (summary.id === 'non-bool') return 'yes' as unknown as boolean;
        return summary.id === 'flaky-hit';
      },
    });
  });
  sealCockpitItems();

  const directRun = { id: 'plain', status: RUN_STATUS.done, archived: false, automationId: undefined };
  const flaggedRun = { id: 'flag-1', status: RUN_STATUS.done, archived: false, automationId: undefined };
  const throwingRun = { id: 'throws', status: RUN_STATUS.done, archived: false, automationId: undefined };
  const asyncRun = { id: 'async-ret', status: RUN_STATUS.done, archived: false, automationId: undefined };
  const nonBoolRun = { id: 'non-bool', status: RUN_STATUS.done, archived: false, automationId: undefined };

  expect(projectCockpitTaskFilters({ ...directRun, secret: 'nope' } as typeof directRun, {})).toEqual({});
  expect(seen[0]).toEqual(directRun);
  expect(Object.isFrozen(seen[0])).toBe(true);
  expect(projectCockpitTaskFilters(flaggedRun, {})).toEqual({ cockpitFilters: ['flagged'] });
  expect(projectCockpitTaskFilters(flaggedRun, { ON: '0' })).toEqual({});
  expect(projectCockpitTaskFilters(throwingRun, {})).toEqual({ cockpitFilterUnknown: true });
  expect(projectCockpitTaskFilters(asyncRun, {})).toEqual({ cockpitFilterUnknown: true });
  expect(projectCockpitTaskFilters(nonBoolRun, {})).toEqual({ cockpitFilterUnknown: true });
  expect(warn).toHaveBeenCalledWith(expect.stringContaining("'flaky' failed"));

  expect(resolveCockpitTaskFilterPredicate(undefined, {})).toBeUndefined();
  expect(resolveCockpitTaskFilterPredicate('unknown', {})).toBeNull();
  expect(resolveCockpitTaskFilterPredicate('all', {})).toBeNull();
  expect(resolveCockpitTaskFilterPredicate('flagged', { ON: '0' })).toBeNull();

  const directPredicate = resolveCockpitTaskFilterPredicate('direct', {})!;
  expect(directPredicate(directRun)).toBe(true);
  expect(directPredicate(flaggedRun)).toBe(false);
  expect(directPredicate(throwingRun)).toBe(false);
  expect(directPredicate(asyncRun)).toBe(false);
  expect(directPredicate(nonBoolRun)).toBe(false);

  const flakyPredicate = resolveCockpitTaskFilterPredicate('flaky', {})!;
  expect(flakyPredicate({ id: 'flaky-hit', status: RUN_STATUS.done, archived: false })).toBe(true);
  expect(flakyPredicate(throwingRun)).toBe(false);
  expect(flakyPredicate(directRun)).toBe(false);
});

it('registers task-row labels in their own namespace, validates bounds, rolls back failures atomically, and seals at boot', async () => {
  const { runPluginSetup, sealCockpitItems, prepareCockpitTaskRowLabels, cockpitNavigation, cockpitTaskFilters } = await fresh();
  const project = { id: 'demo', root: '/repo', dataDir: '/repo/.ai/squawk' };
  // Same ID reused across navigation, taskFilter, and taskRowLabel namespaces is accepted.
  const contributions = await runPluginSetup(api => {
    api.registerHttpRoute(route);
    api.registerCockpitNavigation({ ...item, id: 'shared' });
    api.registerCockpitTaskFilter({ id: 'shared', label: 'Shared', order: 10, matches: () => false });
    api.registerCockpitTaskRowLabel({
      id: 'shared',
      order: 20,
      prepare: () => () => ({ text: 'Shared label' }),
    });
  });
  expect(contributions.cockpitTaskRowLabels).toEqual(['shared']);
  expect(prepareCockpitTaskRowLabels(project, {}).project(run)).toBeUndefined();

  // Bad IDs, duplicates, float order, unknown keys, and async callbacks roll back the whole plugin setup.
  for (const bad of [
    { id: 'Bad Id', order: 1, prepare: () => null },
    { id: 'shared', order: 1, prepare: () => null },
    { id: 'float-order', order: 1.5, prepare: () => null },
    { id: 'async-prepare', order: 1, prepare: (async () => null) as unknown as () => null },
    { id: 'async-enabled', order: 1, enabled: (async () => true) as unknown as () => boolean, prepare: () => null },
    { id: 'extra-key', order: 1, prepare: () => null, unknown: true },
  ]) {
    await expect(runPluginSetup(api => {
      api.registerCockpitTaskRowLabel({ id: 'innocent', order: 99, prepare: () => () => ({ text: 'Nope' }) });
      api.registerCockpitTaskRowLabel(bad as Parameters<typeof api.registerCockpitTaskRowLabel>[0]);
    })).rejects.toThrow(/Cockpit task row label/);
  }
  await expect(runPluginSetup(api => {
    api.registerCockpitTaskRowLabel({ id: 'dup', order: 1, prepare: () => null });
    api.registerCockpitTaskRowLabel({ id: 'dup', order: 2, prepare: () => null });
  })).rejects.toThrow(/twice/);

  sealCockpitItems();
  expect(cockpitNavigation({}).map(link => link.id)).toEqual(['shared']);
  expect(cockpitTaskFilters({}).map(filter => filter.id)).toEqual(['shared']);
  expect(prepareCockpitTaskRowLabels(project, {}).project(run)).toEqual([{ id: 'shared', text: 'Shared label' }]);
  await expect(runPluginSetup(api => api.registerCockpitTaskRowLabel({ id: 'late', order: 1, prepare: () => null }))).rejects.toThrow(/sealed/);
});

it('prepares once per project batch (500 runs), sorts by (order, id), caps at 4 labels, and isolates broken providers', async () => {
  const { runPluginSetup, sealCockpitItems, prepareCockpitTaskRowLabels } = await fresh();
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const seenProjects: unknown[] = [];
  const seenSummaries: unknown[] = [];
  const prepareCount = vi.fn((project: unknown) => {
    seenProjects.push(project);
    return (summary: { id: string }) => {
      seenSummaries.push(summary);
      return {
        text: `Row ${summary.id}`,
        icon: 'zap',
        title: `Title ${summary.id}`,
        sidebarMark: false,
        searchText: `Search ${summary.id}`,
      };
    };
  });

  await runPluginSetup(api => {
    api.registerCockpitTaskRowLabel({ id: 'disabled', order: 1, enabled: env => env.ON === '1', prepare: () => () => ({ text: 'Off' }) });
    api.registerCockpitTaskRowLabel({ id: 'throws-enabled', order: 2, enabled: () => { throw new Error('enabled boom'); }, prepare: () => () => ({ text: 'No' }) });
    api.registerCockpitTaskRowLabel({ id: 'async-enabled-ret', order: 3, enabled: () => Promise.resolve(true) as unknown as boolean, prepare: () => () => ({ text: 'No' }) });
    api.registerCockpitTaskRowLabel({ id: 'throws-prepare', order: 4, prepare: () => { throw new Error('prepare boom'); } });
    api.registerCockpitTaskRowLabel({ id: 'async-prepare-ret', order: 5, prepare: () => Promise.resolve(() => ({ text: 'No' })) as unknown as () => null });
    api.registerCockpitTaskRowLabel({ id: 'async-resolver', order: 6, prepare: () => (async () => ({ text: 'No' })) as unknown as () => null });
    api.registerCockpitTaskRowLabel({ id: 'skips-project', order: 7, prepare: () => null });
    api.registerCockpitTaskRowLabel({ id: 'throws-row', order: 8, prepare: () => () => { throw new Error('row boom'); } });
    api.registerCockpitTaskRowLabel({ id: 'async-row', order: 9, prepare: () => () => Promise.resolve({ text: 'No' }) as unknown as { text: string } });
    api.registerCockpitTaskRowLabel({ id: 'spoof-id', order: 10, prepare: () => () => ({ id: 'other', text: 'Spoofed' } as unknown as { text: string }) });
    api.registerCockpitTaskRowLabel({ id: 'too-long', order: 11, prepare: () => () => ({ text: 'x'.repeat(81) }) });
    api.registerCockpitTaskRowLabel({ id: 'control-chars', order: 12, prepare: () => () => ({ text: 'bad\ntext' }) });
    api.registerCockpitTaskRowLabel({ id: 'zeta', order: 20, prepare: () => () => ({ text: 'Zeta', sidebarMark: true }) });
    api.registerCockpitTaskRowLabel({ id: 'alpha', order: 20, prepare: prepareCount });
    api.registerCockpitTaskRowLabel({ id: 'third', order: 30, prepare: () => () => ({ text: 'Third' }) });
    api.registerCockpitTaskRowLabel({ id: 'fourth', order: 40, prepare: () => () => ({ text: 'Fourth' }) });
    api.registerCockpitTaskRowLabel({ id: 'fifth-capped', order: 50, prepare: () => () => ({ text: 'Fifth' }) });
  });
  sealCockpitItems();

  const project = { id: 'demo', root: '/repo', dataDir: '/repo/.ai/squawk', secret: 'strip-me' };
  const batch = prepareCockpitTaskRowLabels(project as { id: string; root: string; dataDir: string }, {});
  const results = Array.from({ length: 500 }, (_, i) =>
    batch.project({ id: `r-${i}`, status: RUN_STATUS.done, archived: false, extra: 'strip-me' } as unknown as typeof run));

  expect(prepareCount).toHaveBeenCalledTimes(1);
  expect(seenProjects).toEqual([{ id: 'demo', root: '/repo', dataDir: '/repo/.ai/squawk' }]);
  expect(Object.isFrozen(seenProjects[0])).toBe(true);
  expect(seenSummaries).toHaveLength(500);
  expect(seenSummaries[0]).toEqual({ id: 'r-0', status: RUN_STATUS.done, archived: false, automationId: undefined });
  expect(Object.isFrozen(seenSummaries[0])).toBe(true);
  expect(results[0]).toEqual([
    { id: 'alpha', text: 'Row r-0', icon: 'zap', title: 'Title r-0', searchText: 'Search r-0' },
    { id: 'zeta', text: 'Zeta', sidebarMark: true },
    { id: 'third', text: 'Third' },
    { id: 'fourth', text: 'Fourth' },
  ]);
  expect(results[0]![0]).not.toHaveProperty('sidebarMark');
  expect(results[499]!.map(label => label.id)).toEqual(['alpha', 'zeta', 'third', 'fourth']);
  expect(warn).toHaveBeenCalledWith(expect.stringContaining("'throws-prepare' failed"));
  expect(warn).toHaveBeenCalledWith(expect.stringContaining("'throws-row' failed"));
});
