import { RUN_STATUS } from '@open-mercato/cezar-contract/test-factories.testkit';
import { afterEach, expect, it, vi } from 'vitest';

afterEach(() => { vi.restoreAllMocks(); });

async function fresh() {
  vi.resetModules();
  const { runPluginSetup } = await import('./api.ts');
  const places = await import('../core/cockpit-places/index.ts');
  const { initialRunOptions } = await import('../core/cockpit-places/run-options.ts');
  return { runPluginSetup, ...places, initialRunOptions };
}

const fakeProject = { id: 'p1', root: '/repo', dataDir: '/repo/.ai/squawk' } as never;

const route = { id: 'notice', method: 'GET', path: '/api/v1/notice', handle: () => new Response() } as const;
const target = { kind: 'route', path: route.path } as const;
const item = { id: 'notice', scope: 'project', label: 'Notice', icon: 'Bell', order: 10, target } as const;
const run = { id: 'task', status: RUN_STATUS.done, archived: false, automationId: 'auto' };

it('resolves routes after setup, orders visible links by order then ID and seals snapshots', async () => {
  const { runPluginSetup, createCockpitPlaces, sealCockpitPlaces } = await fresh();
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const mutable = { ...item, target: { ...target } };
  const earlyRoute = { id: 'early', method: 'GET', path: '/api/v1/early', handle: () => new Response() } as const;
  const hiddenRoute = { id: 'hidden', method: 'GET', path: '/api/v1/hidden', handle: () => new Response() } as const;
  await runPluginSetup(api => {
    api.registerCockpitNavigation(mutable);
    api.registerCockpitNavigation({ ...item, id: 'all', scope: 'workspace', enabled: env => env.SHOW === 'yes' });
    api.registerCockpitNavigation({ ...item, id: 'early', order: 1, target: { kind: 'route', path: earlyRoute.path } });
    api.registerCockpitNavigation({ ...item, id: 'hidden', scope: 'workspace', target: { kind: 'route', path: hiddenRoute.path }, enabled: () => { throw new Error('broken'); } });
    api.registerHttpRoute(route);
    api.registerHttpRoute(earlyRoute);
    api.registerHttpRoute(hiddenRoute);
  });
  expect(createCockpitPlaces({ env: {} }).health().navigation ?? []).toEqual([]);
  sealCockpitPlaces();
  Object.assign(mutable.target, { path: '/other' });
  const shown = createCockpitPlaces({ env: { SHOW: 'yes' } }).health();
  expect((shown.navigation ?? []).map(link => link.id)).toEqual(['early', 'all', 'notice']);
  const overlaid = createCockpitPlaces({ env: {} }).overlayHealth(shown as Record<string, unknown>);
  expect(overlaid.navigation).toEqual([expect.objectContaining({ id: 'early' }), item]);
  expect(warn).toHaveBeenCalledWith(expect.stringContaining("'hidden' failed"));
  await expect(runPluginSetup(api => api.registerCockpitTaskLine({ id: 'late', render: () => null }))).rejects.toThrow(/sealed/);
});

it.each([
  { ...route, method: 'POST' }, { ...route, method: 'ALL' },
  { ...route, path: '/api/v1/:id' }, { ...route, path: '/api/v1/news/*' },
] as const)('rejects $method $path as a target without committing the route or provider', async handler => {
  const { runPluginSetup, sealCockpitPlaces, createCockpitPlaces } = await fresh();
  await expect(runPluginSetup(api => {
    api.registerHttpRoute(handler);
    api.registerCockpitTaskLine({ id: 'partial', render: () => ({ text: 'partial' }) });
    api.registerCockpitNavigation({ ...item, target: { ...target, path: handler.path } });
  })).rejects.toThrow(/Cockpit/);
  await runPluginSetup(api => api.registerHttpRoute(route));
  sealCockpitPlaces();
  expect((await createCockpitPlaces({ env: {} }).taskView(fakeProject, run)).lines).toEqual([]);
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
  const { runPluginSetup, sealCockpitPlaces, createCockpitPlaces } = await fresh();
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
  sealCockpitPlaces();
  const ok = { id: 'ok', text: 'OK' };
  const task = { ...run, privateData: 'hidden' };
  expect((await createCockpitPlaces({ env: {} }).taskView(fakeProject, task)).lines).toEqual([ok]);
  expect(warn).toHaveBeenCalledWith(expect.stringContaining("'broken' failed"));
  expect(render).toHaveBeenCalledWith(run, {});
  expect((await createCockpitPlaces({ env: { SHOW: 'yes' } }).taskView(fakeProject, run)).lines).toEqual([{ id: 'mine', text: 'Open', link }, ok]);
});

it('registers task filters in their own namespace, validates bounds and rolls back failures atomically', async () => {
  const { runPluginSetup, sealCockpitPlaces, createCockpitPlaces, MAX_COCKPIT_TASK_FILTERS } = await fresh();
  // Same ID across navigation and taskFilter namespaces is allowed.
  const contributions = await runPluginSetup(api => {
    api.registerHttpRoute(route);
    api.registerCockpitNavigation({ ...item, id: 'shared' });
    api.registerCockpitTaskFilter({ id: 'shared', label: 'Shared', emptyText: 'No shared tasks.', order: 20, matches: () => true });
    api.registerCockpitTaskFilter({ id: 'beta', label: 'Beta', order: 10, enabled: env => env.BETA !== '0', matches: () => false });
    api.registerCockpitTaskFilter({ id: 'alpha', label: 'Alpha', order: 10, matches: () => false });
  });
  expect(contributions.cockpitTaskFilters).toEqual(['shared', 'beta', 'alpha']);
  expect(createCockpitPlaces({ env: {} }).health().cockpitTaskFilters ?? []).toEqual([]);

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

  sealCockpitPlaces();
  expect((createCockpitPlaces({ env: {} }).health().navigation ?? []).map(link => link.id)).toEqual(['shared']);
  expect((createCockpitPlaces({ env: {} }).health().cockpitTaskFilters ?? []).slice(0, 3).map(filter => filter.id)).toEqual(['alpha', 'beta', 'shared']);
  expect((createCockpitPlaces({ env: { BETA: '0' } }).health().cockpitTaskFilters ?? []).map(filter => filter.id)).not.toContain('beta');
  expect((createCockpitPlaces({ env: {} }).health().cockpitTaskFilters ?? []).map(filter => filter.id)).not.toContain('innocent');
  await expect(runPluginSetup(api => api.registerCockpitTaskFilter({ id: 'late', label: 'Late', order: 1, matches: () => false }))).rejects.toThrow(/sealed/);
});

it('projects active filters, marks throwing or invalid predicates unknown, and excludes unknown runs from direct and filter sweeps', async () => {
  const { runPluginSetup, sealCockpitPlaces, createCockpitPlaces } = await fresh();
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
  sealCockpitPlaces();

  const directRun = { id: 'plain', status: RUN_STATUS.done, archived: false, automationId: undefined };
  const flaggedRun = { id: 'flag-1', status: RUN_STATUS.done, archived: false, automationId: undefined };
  const throwingRun = { id: 'throws', status: RUN_STATUS.done, archived: false, automationId: undefined };
  const asyncRun = { id: 'async-ret', status: RUN_STATUS.done, archived: false, automationId: undefined };
  const nonBoolRun = { id: 'non-bool', status: RUN_STATUS.done, archived: false, automationId: undefined };

  const defaultBatch = createCockpitPlaces({ env: {} }).taskList();
  const disabledBatch = createCockpitPlaces({ env: { ON: '0' } }).taskList();

  expect(defaultBatch.projectRun({ ...directRun, secret: 'nope' } as typeof directRun)).toEqual({});
  expect(seen[0]).toEqual(directRun);
  expect(Object.isFrozen(seen[0])).toBe(true);
  expect(defaultBatch.projectRun(flaggedRun)).toEqual({ cockpitFilters: ['flagged'] });
  expect(disabledBatch.projectRun(flaggedRun)).toEqual({});
  expect(defaultBatch.projectRun(throwingRun)).toEqual({ cockpitFilterUnknown: true });
  expect(defaultBatch.projectRun(asyncRun)).toEqual({ cockpitFilterUnknown: true });
  expect(defaultBatch.projectRun(nonBoolRun)).toEqual({ cockpitFilterUnknown: true });
  expect(warn).toHaveBeenCalledWith(expect.stringContaining("'flaky' failed"));

  expect(defaultBatch.filterPredicate(undefined)).toBeUndefined();
  expect(defaultBatch.filterPredicate('unknown')).toBeNull();
  expect(defaultBatch.filterPredicate('all')).toBeNull();
  expect(disabledBatch.filterPredicate('flagged')).toBeNull();

  const directPredicate = defaultBatch.filterPredicate('direct')!;
  expect(directPredicate(directRun)).toBe(true);
  expect(directPredicate(flaggedRun)).toBe(false);
  expect(directPredicate(throwingRun)).toBe(false);
  expect(directPredicate(asyncRun)).toBe(false);
  expect(directPredicate(nonBoolRun)).toBe(false);

  const flakyPredicate = defaultBatch.filterPredicate('flaky')!;
  expect(flakyPredicate({ id: 'flaky-hit', status: RUN_STATUS.done, archived: false })).toBe(true);
  expect(flakyPredicate(throwingRun)).toBe(false);
  expect(flakyPredicate(directRun)).toBe(false);
});

it('registers task-row labels in their own namespace, validates bounds, rolls back failures atomically, and seals at boot', async () => {
  const { runPluginSetup, sealCockpitPlaces, createCockpitPlaces } = await fresh();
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
  expect(createCockpitPlaces({ env: {} }).taskList(project).projectRowLabels(run)).toBeUndefined();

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

  sealCockpitPlaces();
  const cockpit = createCockpitPlaces({ env: {} });
  expect((cockpit.health().navigation ?? []).map(link => link.id)).toEqual(['shared']);
  expect((cockpit.health().cockpitTaskFilters ?? []).map(filter => filter.id)).toEqual(['shared']);
  expect(cockpit.taskList(project).projectRowLabels(run)).toEqual([{ id: 'shared', text: 'Shared label' }]);
  await expect(runPluginSetup(api => api.registerCockpitTaskRowLabel({ id: 'late', order: 1, prepare: () => null }))).rejects.toThrow(/sealed/);
});

it('prepares once per project batch (500 runs), sorts by (order, id), caps at 4 labels, and isolates broken providers', async () => {
  const { runPluginSetup, sealCockpitPlaces, createCockpitPlaces } = await fresh();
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
  sealCockpitPlaces();

  const project = { id: 'demo', root: '/repo', dataDir: '/repo/.ai/squawk', secret: 'strip-me' };
  const batch = createCockpitPlaces({ env: {} }).taskList(project as { id: string; root: string; dataDir: string });
  const results = Array.from({ length: 500 }, (_, i) =>
    batch.projectRowLabels({ id: `r-${i}`, status: RUN_STATUS.done, archived: false, extra: 'strip-me' } as unknown as typeof run));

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

it('warns once per invalid row label naming plugin and place without leaking label values, keeps sibling labels, and stays silent on null', async () => {
  const { runPluginSetup, sealCockpitPlaces, createCockpitPlaces } = await fresh();
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const secretText = 'SECRET_LABEL_VALUE_DO_NOT_LOG';
  const secretTitle = 'SECRET_TITLE_VALUE_DO_NOT_LOG';
  const secretSearch = 'SECRET_SEARCH_VALUE_DO_NOT_LOG';

  await runPluginSetup(api => {
    api.registerCockpitTaskRowLabel({
      id: 'silent-null',
      order: 1,
      prepare: () => () => null,
    });
    api.registerCockpitTaskRowLabel({
      id: 'bad-schema',
      order: 2,
      prepare: () => () => ({
        text: `${secretText}\n${'x'.repeat(90)}`,
        title: secretTitle,
        searchText: secretSearch,
      }),
    });
    api.registerCockpitTaskRowLabel({
      id: 'bad-promise',
      order: 3,
      prepare: () => () => Promise.resolve({ text: secretText }) as unknown as { text: string },
    });
    api.registerCockpitTaskRowLabel({
      id: 'bad-array',
      order: 4,
      prepare: () => () => [secretText] as unknown as { text: string },
    });
    api.registerCockpitTaskRowLabel({
      id: 'bad-id',
      order: 5,
      prepare: () => () => ({ id: 'other', text: secretText } as unknown as { text: string }),
    });
  }, { pluginName: 'acme-badges' });

  await runPluginSetup(api => {
    api.registerCockpitTaskRowLabel({
      id: 'healthy',
      order: 10,
      prepare: () => () => ({ text: 'Healthy' }),
    });
  }, { pluginName: 'good-plugin' });

  sealCockpitPlaces();
  const project = { id: 'demo', root: '/repo', dataDir: '/repo/.ai/squawk' };

  // Repeated calls across multiple batches and 100 runs emit each warning only once.
  for (let batchIndex = 0; batchIndex < 3; batchIndex++) {
    const batch = createCockpitPlaces({ env: {} }).taskList(project);
    for (let i = 0; i < 40; i++) {
      const projected = batch.projectRowLabels({ id: `r-${batchIndex}-${i}`, status: RUN_STATUS.done, archived: false });
      expect(projected).toEqual([{ id: 'healthy', text: 'Healthy' }]);
    }
  }

  const messages = warn.mock.calls.map(([msg]) => String(msg));
  expect(messages).toHaveLength(4);
  expect(messages).toEqual([
    expect.stringMatching(/^Cockpit task row label 'bad-schema' from plugin 'acme-badges'.*schema validation failed/),
    expect.stringMatching(/^Cockpit task row label 'bad-promise' from plugin 'acme-badges'.*returned a Promise/),
    expect.stringMatching(/^Cockpit task row label 'bad-array' from plugin 'acme-badges'.*must return an object or null/),
    expect.stringMatching(/^Cockpit task row label 'bad-id' from plugin 'acme-badges'.*must not set 'id'/),
  ]);
  for (const message of messages) {
    expect(message).not.toContain('silent-null');
    expect(message).not.toContain(secretText);
    expect(message).not.toContain(secretTitle);
    expect(message).not.toContain(secretSearch);
    expect(message).not.toContain('r-0-0');
  }
});

it('registers page actions in their own namespace, checks same-plugin ownership, enforces bounds and caps at 8 per page', async () => {
  const { runPluginSetup, sealCockpitPlaces, createCockpitPlaces } = await fresh();
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const screenEntry = new URL('../../scripts/check-pack.mjs', import.meta.url).pathname;

  // Same ID reused across navigation and pageAction namespaces is allowed.
  const contributions = await runPluginSetup(api => {
    api.registerHttpRoute(route);
    api.registerCockpitScreen({ id: 'notes', scope: 'project', route: '/notes', title: 'Notes', entryPath: screenEntry });
    api.registerCockpitNavigation({ ...item, id: 'shared' });
    api.registerCockpitPageAction({ id: 'shared', page: '/github', label: 'Route action', order: 20, target });
    api.registerCockpitPageAction({
      id: 'screen-child', page: '/github', label: 'New note', order: 10,
      target: { kind: 'page', path: '/notes/new' }, enabled: env => env.HIDE !== '1',
    });
    api.registerCockpitPageAction({
      id: 'broken-enabled', page: '/github', label: 'Broken', order: 5,
      target: { kind: 'page', path: '/notes' }, enabled: () => { throw new Error('boom'); },
    });
    api.registerCockpitPageAction({
      id: 'async-ret', page: '/github', label: 'Async ret', order: 6,
      target: { kind: 'page', path: '/notes' }, enabled: () => Promise.resolve(true) as unknown as boolean,
    });
  });
  expect(contributions.cockpitPageActions).toEqual(['shared', 'screen-child', 'broken-enabled', 'async-ret']);
  expect(createCockpitPlaces({ env: {} }).health().cockpitPageActions ?? []).toEqual([]);

  // Same-plugin ownership, duplicate ID within pageAction, invalid schema, and async enabled all roll back atomically.
  for (const bad of [
    { id: 'shared', page: '/github', label: 'Dup across plugins', order: 1, target: { kind: 'page' as const, path: '/other' } },
    { id: 'foreign-page', page: '/github', label: 'Foreign page', order: 1, target: { kind: 'page' as const, path: '/notes/new' } },
    { id: 'built-in-page', page: '/github', label: 'Built-in page', order: 1, target: { kind: 'page' as const, path: '/working' } },
    { id: 'foreign-route', page: '/github', label: 'Foreign route', order: 1, target },
    { id: 'bad-page', page: 'github', label: 'No slash', order: 1, target: { kind: 'page' as const, path: '/other' } },
    { id: 'long-label', page: '/github', label: 'x'.repeat(61), order: 1, target: { kind: 'page' as const, path: '/other' } },
    { id: 'ctrl-label', page: '/github', label: 'Bad\nLabel', order: 1, target: { kind: 'page' as const, path: '/other' } },
    { id: 'async-enabled', page: '/github', label: 'Async', order: 1, target: { kind: 'page' as const, path: '/other' }, enabled: (async () => true) as unknown as () => boolean },
  ]) {
    await expect(runPluginSetup(api => {
      api.registerCockpitScreen({ id: 'other', scope: 'project', route: '/other', title: 'Other', entryPath: screenEntry });
      api.registerCockpitNavigation({ id: 'rolled-back', scope: 'project', label: 'Rolled back', icon: 'x', order: 1, target: { kind: 'page', path: '/other' } });
      api.registerCockpitPageAction(bad);
    })).rejects.toThrow(/Cockpit page action/);
  }
  // Duplicate ID within the same plugin setup also rolls back.
  await expect(runPluginSetup(api => {
    api.registerCockpitScreen({ id: 'dup', scope: 'project', route: '/dup', title: 'Dup', entryPath: screenEntry });
    api.registerCockpitPageAction({ id: 'same-id', page: '/github', label: 'One', order: 1, target: { kind: 'page', path: '/dup' } });
    api.registerCockpitPageAction({ id: 'same-id', page: '/git', label: 'Two', order: 2, target: { kind: 'page', path: '/dup' } });
  })).rejects.toThrow(/same-id/);

  // Register 9 more actions on /github and 1 on /git to verify per-page max 8 cap and sorting.
  await runPluginSetup(api => {
    api.registerCockpitScreen({ id: 'extra', scope: 'project', route: '/extra', title: 'Extra', entryPath: screenEntry });
    for (let i = 0; i < 9; i++) {
      api.registerCockpitPageAction({
        id: `gh-${String(i).padStart(2, '0')}`,
        page: '/github',
        label: `GH ${i}`,
        order: 30 + i,
        target: { kind: 'page', path: '/extra' },
      });
    }
    api.registerCockpitPageAction({ id: 'git-only', page: '/git', label: 'Git tool', order: 1, target: { kind: 'page', path: '/extra' } });
  });

  sealCockpitPlaces();
  expect((createCockpitPlaces({ env: {} }).health().navigation ?? []).map(n => n.id)).toEqual(['shared']);

  const all = createCockpitPlaces({ env: {} }).health().cockpitPageActions ?? [];
  expect(all.filter(a => a.page === '/github').map(a => a.id)).toEqual([
    'screen-child', 'shared', 'gh-00', 'gh-01', 'gh-02', 'gh-03', 'gh-04', 'gh-05',
  ]);
  expect(all.filter(a => a.page === '/git').map(a => a.id)).toEqual(['git-only']);
  expect((createCockpitPlaces({ env: { HIDE: '1' } }).health().cockpitPageActions ?? []).map(a => a.id)).not.toContain('screen-child');
  expect((createCockpitPlaces({ env: {}, servesCockpitLink: path => path !== route.path }).health().cockpitPageActions ?? []).map(a => a.id)).not.toContain('shared');
  expect(warn).toHaveBeenCalledWith(expect.stringContaining("'broken-enabled' failed"));
  await expect(runPluginSetup(api => {
    api.registerCockpitPageAction({ id: 'late', page: '/github', label: 'Late', order: 1, target: { kind: 'page', path: '/notes' } });
  })).rejects.toThrow();
});

const requestKind = 'request' as const;

it('captures only local task dialogs and handlers, drops bad siblings and seals registration atomically', async () => {
  const { runPluginSetup, sealCockpitPlaces, createCockpitPlaces } = await fresh();
  const project = {} as never;
  const component = { id: 'editor', place: 'task-dialog', title: 'Edit', entryPath: import.meta.filename } as const;
  const handlers: Record<string, () => Promise<void>> = { save: async () => {} };
  const row = { id: 'edit', order: 1, label: 'Edit', icon: 'edit' };
  const dialog = { ...row, action: { kind: 'dialog', componentId: 'editor', title: 'Edit' } } as const;
  const spoofed = { ...dialog, action: { ...dialog.action, providerId: 'spoof' } };
  const provider = { id: 'tools', order: 1, handlers, actions: () => [dialog] };
  await expect(runPluginSetup(api => {
    api.registerCockpitTaskAction(provider);
    api.registerCockpitTaskAction(provider);
  })).rejects.toThrow();
  await expect(runPluginSetup(api => api.registerCockpitTaskAction({ ...provider, handlers: { 'bad/id': async () => {} } }))).rejects.toThrow();
  await runPluginSetup(api => {
    api.registerCockpitTaskAction({ ...provider, actions: async () => [
      { ...dialog, id: 'wrong', action: { ...dialog.action, componentId: 'field' } },
      { ...dialog, id: 'bad', label: '' }, spoofed,
      { ...row, id: 'late', action: { kind: requestKind, actionId: 'late' } },
      ...Array.from({ length: 10 }, (_, order) => ({ ...row, id: `row${order}`, order: order + 2, action: { kind: requestKind, actionId: 'save' } })),
    ] });
    api.registerCockpitComponent(component);
    api.registerCockpitComponent({ ...component, id: 'field', place: 'settings-field' });
  }, { bundledFeature: 'tools' });
  handlers.late = async () => {};
  delete handlers.save;
  await runPluginSetup(api => api.registerCockpitTaskAction({ ...provider, id: 'other', actions: () => [
    { ...dialog, id: 'foreign' }, { ...row, id: 'foreign-save', action: { kind: requestKind, actionId: 'save' } },
  ] }));
  const cockpit = createCockpitPlaces({ env: {} });
  expect((await cockpit.taskView(project, run)).actions).toEqual([]);
  sealCockpitPlaces();
  expect((await cockpit.taskView(project, run)).actions[0]?.action.providerId).toBe('tools');
  expect((await cockpit.taskView(project, run)).actions.map(item => item.id)).toEqual(['edit', 'row0', 'row1', 'row2', 'row3', 'row4', 'row5', 'row6']);
  await expect(runPluginSetup(api => api.registerCockpitTaskAction({ ...provider, id: 'late' }))).rejects.toThrow(/sealed/);
});

it('isolates failed actions and times out reads and dispatch after five seconds', async () => {
  const { runPluginSetup, sealCockpitPlaces, createCockpitPlaces } = await fresh();
  const project = {} as never;
  const hang = () => new Promise<never>(() => {});
  await runPluginSetup(api => {
    api.registerCockpitTaskAction({ id: 'slow', order: 1, actions: hang, handlers: { wait: hang } });
    api.registerCockpitTaskAction({ id: 'broken', order: 2, actions: async () => { throw new Error('broken'); } });
    api.registerCockpitTaskAction({ id: 'ok', order: 3, handlers: { go: async () => {} }, actions: () => [
      { id: 'go', order: 1, label: 'Go', icon: 'go', action: { kind: requestKind, actionId: 'go' } },
    ] });
  });
  sealCockpitPlaces();
  const cockpit = createCockpitPlaces({ env: {} });
  vi.useFakeTimers();
  try {
    const read = cockpit.taskView(project, run);
    const write = cockpit.taskAction(project, run, 'wait', { providerId: 'slow' });
    await vi.advanceTimersByTimeAsync(5000);
    expect((await read).actions.map(item => item.id)).toEqual(['go']);
    expect(await write).toBe('failed');
  } finally { vi.useRealTimers(); }
});

it('stages new-task options atomically, reserves notify and seals the registry', async () => {
  const { runPluginSetup, sealCockpitPlaces } = await fresh();
  const option = { id: 'notes', order: 1, group: 'run', describe: () => null } as const;
  await expect(runPluginSetup(api => {
    api.registerCockpitNewTaskOption(option);
    api.registerCockpitNewTaskOption(option);
  })).rejects.toThrow(/duplicate/);
  await expect(runPluginSetup(api => api.registerCockpitNewTaskOption({ ...option, id: 'notify' }), { pluginName: 'webhooks' })).rejects.toThrow(/reserved/);
  await expect(runPluginSetup(api => api.registerCockpitNewTaskOption({ ...option, order: 1.1 }))).rejects.toThrow();
  await runPluginSetup(api => api.registerCockpitNewTaskOption(option));
  await expect(runPluginSetup(api => api.registerCockpitNewTaskOption(option))).rejects.toThrow();
  sealCockpitPlaces();
  await expect(runPluginSetup(api => api.registerCockpitNewTaskOption({ ...option, id: 'late' }))).rejects.toThrow(/sealed/);
});

it('limits ordered options after isolating disabled, malformed, throwing and slow providers', async () => {
  const { runPluginSetup, sealCockpitPlaces, createCockpitPlaces, initialRunOptions } = await fresh();
  const { Home } = await import('../home/home.ts');
  const project = { id: 'p', root: '/repo', home: Home.sandbox('/tmp/home') };
  const option = { order: 2, group: 'access', describe: () => ({ kind: 'toggle' as const, label: 'Notes', defaultValue: true }) } as const;
  await runPluginSetup(api => {
    for (const id of ['z','y','x','w','v','u','t','s','r']) api.registerCockpitNewTaskOption({ ...option, id });
    api.registerCockpitNewTaskOption({ ...option, id: 'zz', order: 1, validate: () => ({ error: 'refused' }) });
    api.registerCockpitNewTaskOption({ ...option, id: 'disabled', enabled: () => false });
    api.registerCockpitNewTaskOption({ ...option, id: 'bad', describe: () => ({ ...option.describe(), label: '' }) });
    api.registerCockpitNewTaskOption({ ...option, id: 'fail', describe: () => { throw Error('failed'); } });
    api.registerCockpitNewTaskOption({ ...option, id: 'slow', describe: () => new Promise<never>(() => {}), validate: () => new Promise<never>(() => {}) });
  });
  await runPluginSetup(api => {
    api.registerCockpitNewTaskOption({ ...option, id: 'notify' });
  }, { bundledFeature: 'webhooks' });
  sealCockpitPlaces();
  const cockpit = createCockpitPlaces({ env: {} });
  vi.useFakeTimers();
  try {
    const options = cockpit.listNewTaskOptions(project);
    const refusal = cockpit.validateNewTaskOptions(project, { slow: false });
    await vi.advanceTimersByTimeAsync(5001);
    expect((await options).map(o => o.id)).toEqual(['zz','notify','r','s','t','u','v','w']);
    expect(await refusal).toMatchObject({ status: 400 });
    expect(await cockpit.validateNewTaskOptions(project, { disabled: false })).toMatchObject({ status: 400 });
    expect(await cockpit.validateNewTaskOptions(project, { zz: true })).toEqual({ status: 400, error: 'refused' });
    expect(initialRunOptions(undefined)).toEqual({});
    expect(initialRunOptions({})).toEqual({});
    expect(initialRunOptions({ zz: true, r: false })).toEqual({ pluginOptions: { zz: true, r: false } });
    expect(initialRunOptions({ notify: true })).toEqual({ pluginOptions: { notify: true }, notify: true });
    expect(initialRunOptions({ notify: false })).toEqual({ pluginOptions: { notify: false } });
    expect(() => initialRunOptions({ ghost: true })).toThrow(/Invalid task option: ghost/);
    expect(() => initialRunOptions({ zz: 'yes' as unknown as boolean })).toThrow(/Invalid task option: zz/);
  } finally { vi.useRealTimers(); }
});

it('seals atomic badge providers, isolates slow and invalid badges and caps in order', async () => {
  const { runPluginSetup, sealCockpitPlaces, createCockpitPlaces } = await fresh();
  const badge = { id: 'b', order: 2, describe: () => ({ icon: 'zap', label: 'Ready' }) };
  await expect(runPluginSetup(api => {
    api.registerCockpitTaskBadge(badge);
    api.registerCockpitTaskBadge(badge);
  })).rejects.toThrow();
  await runPluginSetup(api => {
    for (const id of ['b', 'c', 'a', 'd', 'e']) api.registerCockpitTaskBadge({ ...badge, id, order: id === 'e' ? 1 : 2 });
    api.registerCockpitTaskBadge({ ...badge, id: 'bad', order: 0, describe: () => ({ icon: 'zap', label: '' }) });
    api.registerCockpitTaskBadge({ ...badge, id: 'broken', describe: () => { throw Error('broken'); } });
    api.registerCockpitTaskBadge({ ...badge, id: 'slow', describe: () => new Promise<null>(() => {}) });
  });
  await expect(runPluginSetup(api => api.registerCockpitTaskBadge(badge))).rejects.toThrow();
  const cockpit = createCockpitPlaces({ env: {} });
  expect((await cockpit.taskView({} as never, run)).badges).toEqual([]);
  sealCockpitPlaces();
  await expect(runPluginSetup(api => api.registerCockpitTaskBadge({ ...badge, id: 'late' }))).rejects.toThrow();
  vi.useFakeTimers();
  try {
    const result = cockpit.taskView({} as never, run);
    await vi.advanceTimersByTimeAsync(5001);
    expect((await result).badges.map(row => row.id)).toEqual(['e', 'a', 'b', 'c']);
  } finally { vi.useRealTimers(); }
});

it('warns once per invalid output naming plugin and place across task lines, actions, badges, tabs, filters, options and screen entity', async () => {
  const { runPluginSetup, sealCockpitPlaces, createCockpitPlaces } = await fresh();
  const { Home } = await import('../home/home.ts');
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const screenEntry = new URL('../../scripts/check-pack.mjs', import.meta.url).pathname;
  const secret = 'SECRET_VALUE_MUST_NOT_LEAK';

  await runPluginSetup(api => {
    api.registerCockpitTaskLine({ id: 'line-bad-schema', render: () => ({ text: `${secret}${'x'.repeat(241)}` }) });
    api.registerCockpitTaskLine({ id: 'line-bad-route', render: () => ({ text: 'Link', link: { label: 'Go', target: { kind: 'route', path: '/api/v1/other' } } }) });
    api.registerCockpitTaskLine({ id: 'line-null', render: () => null });
    api.registerCockpitTaskAction({ id: 'act-bad-array', order: 1, actions: () => 'not-array' as unknown as [] });
    api.registerCockpitTaskAction({
      id: 'act-unowned', order: 2,
      // oxlint-disable-next-line cez/test-enum-literal -- cockpit task action kind, not a wait kind
      actions: () => [{ id: 'a1', order: 1, label: secret.slice(0, 20), icon: 'send', action: { kind: 'request', actionId: 'missing' } }],
    });
    api.registerCockpitTaskBadge({ id: 'badge-bad', order: 1, describe: () => ({ icon: 'zap', label: '' }) });
    api.registerCockpitTaskBadge({ id: 'badge-spoof', order: 2, describe: () => ({ id: 'other', icon: 'zap', label: 'Ok' } as unknown as { icon: string; label: string }) });
    api.registerCockpitTaskBadge({ id: 'badge-null', order: 3, describe: () => null });
    api.registerCockpitTaskTab({ id: 'tab-bad', order: 1, tabs: () => 'bad' as unknown as [] });
    api.registerCockpitTaskFilter({ id: 'filter-bad', label: 'Bad', order: 1, matches: () => 'yes' as unknown as boolean });
    api.registerCockpitNewTaskOption({ id: 'opt-bad', group: 'run', order: 1, describe: () => ({ kind: 'toggle', label: '', defaultValue: false }) });
    api.registerCockpitScreen({
      id: 'screen-bad', scope: 'project', route: '/screen-bad', title: 'Bad', entryPath: screenEntry,
      subRoutes: [{ path: ':itemId', checkEntity: true }],
      entityExists: () => 'nope' as unknown as boolean,
    });
  }, { pluginName: 'noisy-plugin' });
  sealCockpitPlaces();

  const cockpit = createCockpitPlaces({ env: {} });
  const optProject = { id: 'p1', root: '/repo', home: Home.sandbox('/tmp/home') };
  for (let i = 0; i < 4; i++) {
    await cockpit.taskView(fakeProject, run);
    cockpit.taskList({ id: 'p1', root: '/repo', dataDir: '/repo/.ai/squawk' }).projectRun(run);
    await cockpit.listNewTaskOptions(optProject);
    await cockpit.screenEntityExists(fakeProject, { screenId: 'screen-bad', path: ':itemId', itemId: '1' });
  }

  const messages = warn.mock.calls.map(([msg]) => String(msg));
  expect(messages).toHaveLength(10);
  for (const pattern of [
    /^Cockpit task line 'line-bad-schema' from plugin 'noisy-plugin'/,
    /^Cockpit task line 'line-bad-route' from plugin 'noisy-plugin'/,
    /^Cockpit task actions 'act-bad-array' from plugin 'noisy-plugin'/,
    /^Cockpit task actions 'act-unowned' from plugin 'noisy-plugin'/,
    /^Cockpit task badges 'badge-bad' from plugin 'noisy-plugin'/,
    /^Cockpit task badges 'badge-spoof' from plugin 'noisy-plugin'/,
    /^Cockpit task tab 'tab-bad' from plugin 'noisy-plugin'/,
    /^Cockpit task filter 'filter-bad' from plugin 'noisy-plugin'/,
    /^Cockpit new-task options 'opt-bad' from plugin 'noisy-plugin'/,
    /^Cockpit screen entity 'screen-bad' from plugin 'noisy-plugin'/,
  ]) {
    expect(messages.filter(m => pattern.test(m))).toHaveLength(1);
  }
  expect(messages.some(m => m.includes('line-null') || m.includes('badge-null') || m.includes(secret))).toBe(false);
});

it('deduplicates warnings from providers that throw on every call even when the error message varies', async () => {
  const { runPluginSetup, sealCockpitPlaces, createCockpitPlaces } = await fresh();
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  let rowCalls = 0;
  let lineCalls = 0;

  await runPluginSetup(api => {
    api.registerCockpitTaskRowLabel({
      id: 'row-boom', order: 1,
      prepare: () => (task) => { rowCalls++; throw new Error(`boom on ${task.id}`); },
    });
    api.registerCockpitTaskLine({
      id: 'line-boom',
      render: (task) => { lineCalls++; throw new Error(`line boom on ${task.id}`); },
    });
  }, { pluginName: 'boom-plugin' });
  sealCockpitPlaces();

  const cockpit = createCockpitPlaces({ env: {} });
  const batch = cockpit.taskList({ id: 'p1', root: '/repo', dataDir: '/repo/.ai/squawk' });
  for (let i = 0; i < 20; i++) {
    batch.projectRowLabels({ id: `r-${i}`, status: RUN_STATUS.done, archived: false });
    await cockpit.taskView(fakeProject, { id: `r-${i}`, status: RUN_STATUS.done, archived: false });
  }

  expect(rowCalls).toBe(20);
  expect(lineCalls).toBe(20);
  const messages = warn.mock.calls.map(([msg]) => String(msg));
  expect(messages).toHaveLength(2);
  expect(messages[0]).toMatch(/^Cockpit task row label 'row-boom' failed \(plugin 'boom-plugin'\): boom on r-0$/);
  expect(messages[1]).toMatch(/^Cockpit task line 'line-boom' failed \(plugin 'boom-plugin'\): line boom on r-0$/);
});
