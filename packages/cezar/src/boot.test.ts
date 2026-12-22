import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from '@babel/parser';
import { traverse } from '@babel/types';
import { afterEach, expect, it, vi } from 'vitest';
import { BUILT_IN_RUNNER_IDS } from './core/built-in-runner-ids.testkit.ts';
import { bundledRunnersDir } from './plugin/bundled-runners.ts';
import { bundledFeaturesDir } from './plugin/bundled-features.ts';

const srcRoot = fileURLToPath(new URL('.', import.meta.url));

/** Registry definition modules may call seal. Production boot may not, except boot.ts. */
const SEAL_ALLOWLIST = new Set([
  'boot.ts',
  'built-in-launch-parts.ts',
  'built-in-run-slots.ts',
  'core/activity-requests-registry.ts',
  'core/capability-registry.ts',
  'core/card-kind-registry.ts',
  'core/cli-registry.ts',
  'core/cockpit-places/index.ts',
  'core/completion-obligation-registry.ts',
  'core/family-reconcile-registry.ts',
  'core/forge-registry.ts',
  'core/http-route-registry.ts',
  'core/launch-registry.ts',
  'core/live-topic-registry.ts',
  'core/runner-registry.ts',
  'core/server-hook-registry.ts',
  'core/session-route-registry.ts',
  'core/task-spawn-registry.ts',
  'runs/lifecycle-registry.ts',
  'runs/removal-slots.ts',
  'task-files/kind.ts',
  'workflows/step-kind-registry.ts',
  'ci-wait/tool-registry.ts',
  'workflows/run/wait-kind-registry.ts',
]);

function productionSources(dir = ''): string[] {
  return readdirSync(join(srcRoot, dir), { withFileTypes: true }).flatMap(entry => {
    const relative = dir ? `${dir}/${entry.name}` : entry.name;
    if (entry.isDirectory()) return productionSources(relative);
    if (!entry.name.endsWith('.ts') || entry.name.endsWith('.test.ts') || entry.name.endsWith('.testkit.ts')) return [];
    return [relative];
  });
}

it('seals all registries and runs beforeSeal only on the first full boot', async () => {
  vi.resetModules();
  const boot = await import('./boot.ts');
  const order: string[] = [];
  const cli = await import('./core/cli-registry.ts');
  const runners = await import('./core/runner-registry.ts');
  const slots = await import('./runs/removal-slots.ts');
  const taskSpawnGates = await import('./core/task-spawn-registry.ts');
  const steps = await import('./workflows/step-kind-registry.ts');
  const tools = await import('./ci-wait/tool-registry.ts');
  const waits = await import('./workflows/run/wait-kind-registry.ts');
  const lifecycle = await import('./runs/lifecycle-registry.ts');
  const launch = await import('./core/launch-registry.ts');
  const httpRoutes = await import('./core/http-route-registry.ts');
  const cockpit = (await import('./core/cockpit-places/index.ts')).createCockpitPlaces();
  const liveTopics = await import('./core/live-topic-registry.ts');
  const serverHooks = await import('./core/server-hook-registry.ts');
  const capabilities = await import('./core/capability-registry.ts');
  const forges = await import('./core/forge-registry.ts');
  const completionObligations = await import('./core/completion-obligation-registry.ts');
  const activityRequestReaders = await import('./core/activity-requests-registry.ts');
  const sessionRoutes = await import('./core/session-route-registry.ts');
  const familyReconcileParticipants = await import('./core/family-reconcile-registry.ts');
  const taskFileKinds = await import('./task-files/kind.ts');
  const sealed = () => ({
    cli: cli.cliCommandsSealed(), httpRoutes: httpRoutes.httpRoutesSealed(), cockpit: cockpit.sealed, liveTopics: liveTopics.liveTopicsSealed(), serverHooks: serverHooks.serverHooksSealed(), capabilities: capabilities.capabilitiesSealed(), forges: forges.forgesSealed(), completionObligations: completionObligations.completionObligationsSealed(), taskSpawnGates: taskSpawnGates.taskSpawnGatesSealed(), activityRequestReaders: activityRequestReaders.activityRequestReadersSealed(), sessionRoutes: sessionRoutes.sessionRoutesSealed(), familyReconcileParticipants: familyReconcileParticipants.familyReconcileParticipantsSealed(), runners: runners.runnersSealed(), slots: slots.runSlotsSealed(),
    steps: steps.stepKindsSealed(),
    tools: tools.agentToolsSealed(), waits: waits.waitKindsSealed(),
    lifecycle: lifecycle.runLifecycleListenersSealed(), launch: launch.launchPartsSealed(),
    taskFileKinds: taskFileKinds.taskFileKindsSealed(),
  });
  expect(Object.values(sealed()).some(Boolean)).toBe(false);
  await boot.bootRuntime({ beforeSeal: () => {
    order.push('hook');
    const state = sealed();
    expect(Object.values(state).every(value => value === false), JSON.stringify(state)).toBe(true);
  } });
  expect(order).toEqual(['hook']);
  expect(sealed()).toEqual({
    cli: true, httpRoutes: true, cockpit: true, liveTopics: true, serverHooks: true, capabilities: true, forges: true, completionObligations: true, taskSpawnGates: true, activityRequestReaders: true, sessionRoutes: true, familyReconcileParticipants: true, runners: true, slots: true, steps: true, tools: true, waits: true, lifecycle: true, launch: true, taskFileKinds: true,
  });
  expect(launch.registeredLaunchParts().map(part => part.id)).toEqual([
    'core:session-credential', 'core:feature-bits', 'automations', 'webhooks', 'workers', 'conversations', 'artifacts', 'jobs', 'preview:cdp-address',
  ]);
  expect(forges.registeredForges().map(forge => forge.id)).toEqual(['github']);
  expect(completionObligations.registeredCompletionObligations().map(obligation => obligation.id)).toEqual([
    'core:blocking-cards', 'core:pr-watch-active', 'conversations:open-requests', 'github:unwatched-pr',
  ]);
  expect(taskSpawnGates.registeredTaskSpawnGates().map(gate => gate.id)).toEqual(['workers:spawn']);
  expect(taskFileKinds.registeredTaskFileKinds().map(kind => kind.id)).toEqual(['artifact']);
  await boot.bootRuntime({ beforeSeal: () => { order.push('again'); } });
  expect(order).toEqual(['hook']);
});

it('seals only the CLI command table on a cold boot', async () => {
  vi.resetModules();
  const boot = await import('./boot.ts');
  const cli = await import('./core/cli-registry.ts');
  boot.bootColdCli();
  expect(cli.cliCommandsSealed()).toBe(true);
  expect(cli.knownCliCommand('task')?.name).toBe('task');
  // `automation`, `job`, `message`, `webhook`, and `worker` belong to bundled features, which only a runtime boot loads.
  expect(cli.knownCliCommand('automation')).toBeUndefined();
  expect(cli.knownCliCommand('job')).toBeUndefined();
  expect(cli.knownCliCommand('message')).toBeUndefined();
  expect(cli.knownCliCommand('webhook')).toBeUndefined();
  expect(cli.knownCliCommand('worker')).toBeUndefined();
  const runners = await import('./core/runner-registry.ts');
  const slots = await import('./runs/removal-slots.ts');
  const taskSpawnGates = await import('./core/task-spawn-registry.ts');
  const steps = await import('./workflows/step-kind-registry.ts');
  const tools = await import('./ci-wait/tool-registry.ts');
  const waits = await import('./workflows/run/wait-kind-registry.ts');
  const lifecycle = await import('./runs/lifecycle-registry.ts');
  const launch = await import('./core/launch-registry.ts');
  const httpRoutes = await import('./core/http-route-registry.ts');
  const cockpit = (await import('./core/cockpit-places/index.ts')).createCockpitPlaces();
  const liveTopics = await import('./core/live-topic-registry.ts');
  const serverHooks = await import('./core/server-hook-registry.ts');
  const capabilities = await import('./core/capability-registry.ts');
  const forges = await import('./core/forge-registry.ts');
  const completionObligations = await import('./core/completion-obligation-registry.ts');
  const activityRequests = await import('./core/activity-requests-registry.ts');
  const sessionRoutes = await import('./core/session-route-registry.ts');
  const familyReconcile = await import('./core/family-reconcile-registry.ts');
  const taskFileKinds = await import('./task-files/kind.ts');
  expect([
    runners.runnersSealed(), slots.runSlotsSealed(), taskSpawnGates.taskSpawnGatesSealed(),
    steps.stepKindsSealed(), tools.agentToolsSealed(), waits.waitKindsSealed(),
    lifecycle.runLifecycleListenersSealed(), launch.launchPartsSealed(), httpRoutes.httpRoutesSealed(), cockpit.sealed,
    liveTopics.liveTopicsSealed(), serverHooks.serverHooksSealed(), capabilities.capabilitiesSealed(),
    forges.forgesSealed(), completionObligations.completionObligationsSealed(),
    activityRequests.activityRequestReadersSealed(), sessionRoutes.sessionRoutesSealed(),
    familyReconcile.familyReconcileParticipantsSealed(), taskFileKinds.taskFileKindsSealed(),
  ]).toEqual(Array(19).fill(false));
  boot.bootColdCli();
  expect(runners.runnersSealed()).toBe(false);
});

it('keeps every registry unsealed when the hook rejects, then boots on retry', async () => {
  vi.resetModules();
  const boot = await import('./boot.ts');
  const runners = await import('./core/runner-registry.ts');
  await expect(boot.bootRuntime({ beforeSeal: () => { throw new Error('hook failed'); } })).rejects.toThrow('hook failed');
  expect(runners.runnersSealed()).toBe(false);
  await boot.bootRuntime();
  expect(runners.runnersSealed()).toBe(true);
});

it('boots the other registries after the CLI command table is already sealed', async () => {
  vi.resetModules();
  const { registerCliCommand, sealCliCommands } = await import('./core/cli-registry.ts');
  const command = { name: 'fixture', usage: ['  hsq fixture'], parseMode: 'subcommand',
    homeMode: 'none', runtimeMode: 'none', load: async () => async () => 0 } as const;
  registerCliCommand(command);
  sealCliCommands();
  const boot = await import('./boot.ts');
  // A bundled feature that adds a command cannot join a table sealed before boot: load none.
  const features = mkdtempSync(join(tmpdir(), 'hsq-no-features-'));
  try { await boot.bootRuntime({ bundledFeaturesDir: features }); } finally { rmSync(features, { recursive: true, force: true }); }
  const { cliCommand } = await import('./core/cli-registry.ts');
  const { runnersSealed } = await import('./core/runner-registry.ts');
  expect(cliCommand('fixture')).toBe(command);
  expect(runnersSealed()).toBe(true);
});

afterEach(() => { vi.doUnmock('./plugin/resolve-hook.ts'); vi.doUnmock('./plugin/loader.ts'); });

/** A host plugin folder with one plugin that registers a CLI command and a run lifecycle listener. */
function pluginsDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'hsq-boot-plugins-'));
  mkdirSync(join(dir, 'extra'));
  writeFileSync(join(dir, 'extra', 'index.mjs'), `export default function setup(api) {
  api.registerCliCommand({ name: 'extra', usage: [], parseMode: 'subcommand', homeMode: 'none', runtimeMode: 'none', load: async () => async () => 0 });
  api.onRunLifecycle({});
}
`);
  return dir;
}

/** The ids of the bundled runners the loader reported, in load order. */
async function bundledNames(): Promise<string[]> {
  return (await import('./plugin/loader.ts')).pluginLoadReport().loaded.filter(plugin => plugin.source === 'bundled').map(plugin => plugin.name);
}

it('installs the resolve hook, loads the bundled runners, then host plugins, then seals', async () => {
  vi.resetModules();
  const order: string[] = [];
  vi.doMock('./plugin/resolve-hook.ts', () => ({ installPluginResolveHook: () => { order.push('hook'); } }));
  vi.doMock('./plugin/loader.ts', async (original) => {
    const loader = await original<typeof import('./plugin/loader.ts')>();
    return {
      ...loader,
      loadBundledRunners: async (...args: Parameters<typeof loader.loadBundledRunners>) => { order.push('runners'); return loader.loadBundledRunners(...args); },
      loadBundledFeatures: async (...args: Parameters<typeof loader.loadBundledFeatures>) => { order.push('features'); return loader.loadBundledFeatures(...args); },
      loadPluginFolder: async (...args: Parameters<typeof loader.loadPluginFolder>) => { order.push('plugins'); return loader.loadPluginFolder(...args); },
    };
  });
  const dir = pluginsDir();
  try {
    const boot = await import('./boot.ts');
    const cli = await import('./core/cli-registry.ts');
    const lifecycle = await import('./runs/lifecycle-registry.ts');
    await boot.bootRuntime({ pluginsDir: dir, beforeSeal: () => {
      order.push('beforeSeal');
      // The plugin committed before the hook runs and before any seal.
      expect(cli.cliCommandsSealed()).toBe(false);
    } });
    // The loader asks for the hook again before the first plugin of each folder; the real install is idempotent.
    expect(order).toEqual(['hook', 'runners', 'hook', 'features', 'hook', 'plugins', 'hook', 'beforeSeal']);
    expect(cli.cliCommand('extra')?.name).toBe('extra');
    expect(lifecycle.registeredRunLifecycleListeners()).toHaveLength(1);
    const report = (await import('./plugin/loader.ts')).pluginLoadReport();
    expect(report.folders).toEqual([bundledRunnersDir(), bundledFeaturesDir(), dir]);
    expect(report.loaded.map(plugin => [plugin.name, plugin.source])).toEqual([...BUILT_IN_RUNNER_IDS.map(id => [id, 'bundled']), ['activity', 'bundled'], ['automations', 'bundled'], ['conversations', 'bundled'], ['github', 'bundled'], ['hosts', 'bundled'], ['jobs', 'bundled'], ['mcp', 'bundled'], ['preview', 'bundled'], ['pull-requests', 'bundled'], ['reports', 'bundled'], ['webhooks', 'bundled'], ['workers', 'bundled'], ['extra', 'host']]);
    expect(report.failed).toEqual([]);
    // `hsq plugins` names the bundled GitHub forge.
    expect(report.loaded.find(plugin => plugin.name === 'github')?.contributions.forges).toEqual(['github']);
    expect(report.loaded.find(plugin => plugin.name === 'github')?.contributions).toMatchObject({ waitKinds: ['workflow_run'], cardKinds: [] });
    expect(report.loaded.find(plugin => plugin.name === 'pull-requests')?.contributions).toMatchObject({
      waitKinds: ['pr'], cardKinds: ['merge_pr', 'review_threads'], completionObligations: ['core:pr-watch-active'], forges: [],
    });
    expect((await import('./plugin/cli.ts')).formatPluginReport(report)).toMatch(/^ {2}github {2}bundled {2}.*\n {4}forges: github$/m);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it('asks the bundled GitHub forge before a host forge that matches every remote', async () => {
  vi.resetModules();
  const dir = mkdtempSync(join(tmpdir(), 'hsq-boot-forges-'));
  mkdirSync(join(dir, 'anyforge'));
  writeFileSync(join(dir, 'anyforge', 'index.mjs'), `export default function setup(api) {
  const client = { detect: async () => ({ available: true }), webUrl: () => null, createPullRequest: async () => ({ ok: false, error: 'none' }), pullRequestComments: async () => ({ available: true, comments: [] }) };
  api.registerForge({ id: 'anyforge', label: 'Any forge', matchRemote: () => true, parsePullRequestUrl: () => null, pullRequestUrl: () => '',
    readPullRequest: async () => ({ state: 'open', headSha: '', headRef: '', baseRef: '' }), mergedPullRequests: async () => [], open: () => client });
}
`);
  try {
    const boot = await import('./boot.ts');
    await boot.bootRuntime({ pluginsDir: dir });
    const forges = await import('./core/forge-registry.ts');
    expect(forges.registeredForges().map(forge => forge.id)).toEqual(['github', 'anyforge']);
    expect(forges.forgeKindOfRemote('git@github.com:o/r.git')).toBe('github');
    expect(forges.forgeKindOfRemote('https://git.example.com:3000/o/r')).toBe('anyforge');
    const report = (await import('./plugin/loader.ts')).pluginLoadReport();
    expect(report.loaded.find(plugin => plugin.name === 'anyforge')?.contributions.forges).toEqual(['anyforge']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it('loads no host plugin without a plugin folder and never installs the hook on a cold boot', async () => {
  vi.resetModules();
  const install = vi.fn();
  vi.doMock('./plugin/resolve-hook.ts', () => ({ installPluginResolveHook: install }));
  const boot = await import('./boot.ts');
  boot.bootColdCli();
  expect(install).not.toHaveBeenCalled();
  // The cold boot sealed the command table, so no bundled feature that adds a command may load.
  const features = mkdtempSync(join(tmpdir(), 'hsq-no-features-'));
  try { await boot.bootRuntime({ bundledFeaturesDir: features }); } finally { rmSync(features, { recursive: true, force: true }); }
  // Once by boot and once by the bundled runner load.
  expect(install).toHaveBeenCalledTimes(2);
  expect((await import('./plugin/loader.ts')).pluginLoadReport().folders).toEqual([bundledRunnersDir()]);
  expect(await bundledNames()).toEqual([...BUILT_IN_RUNNER_IDS]);
  expect((await import('./core/runner-registry.ts')).registeredRunners().map(runner => runner.id)).toEqual([...BUILT_IN_RUNNER_IDS]);
});

it('does not load host plugins twice when a failed hook is retried', async () => {
  vi.resetModules();
  const dir = pluginsDir();
  try {
    const boot = await import('./boot.ts');
    await expect(boot.bootRuntime({ pluginsDir: dir, beforeSeal: () => { throw new Error('hook failed'); } })).rejects.toThrow('hook failed');
    await boot.bootRuntime({ pluginsDir: dir });
    const report = (await import('./plugin/loader.ts')).pluginLoadReport();
    expect(report.folders).toEqual([bundledRunnersDir(), bundledFeaturesDir(), dir]);
    expect(report.loaded.map(plugin => plugin.name)).toEqual([...BUILT_IN_RUNNER_IDS, 'activity', 'automations', 'conversations', 'github', 'hosts', 'jobs', 'mcp', 'preview', 'pull-requests', 'reports', 'webhooks', 'workers', 'extra']);
    expect(report.failed).toEqual([]);
    expect((await import('./core/cli-registry.ts')).cliCommand('extra')?.name).toBe('extra');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it('runs a host plugin launch part without an order after the built-in launch parts', async () => {
  vi.resetModules();
  const dir = mkdtempSync(join(tmpdir(), 'hsq-boot-launch-'));
  mkdirSync(join(dir, 'greeting'));
  writeFileSync(join(dir, 'greeting', 'index.mjs'), `export default function setup(api) {
  api.registerLaunchPart({ id: 'greeting', contribute: ({ env }) => ({ env: { GREETING: 'hi' }, prompt: 'artifacts env seen: ' + (env.HSQ_ARTIFACTS_DIR !== undefined) }) });
}
`);
  try {
    const boot = await import('./boot.ts');
    await boot.bootRuntime({ pluginsDir: dir });
    const launch = await import('./core/launch-registry.ts');
    expect(launch.registeredLaunchParts().map(part => part.id)).toEqual([
      'core:session-credential', 'core:feature-bits', 'automations', 'webhooks', 'workers', 'conversations', 'artifacts', 'jobs', 'preview:cdp-address', 'greeting',
    ]);
    const report = (await import('./plugin/loader.ts')).pluginLoadReport();
    expect(report.loaded.find(plugin => plugin.name === 'greeting')?.contributions.launchParts).toEqual(['greeting']);
    const { Home } = await import('./home/home.ts');
    const resolved = await launch.resolveLaunchParts({ runId: 'boot-run', dataDir: dir, repoRoot: dir,
      home: Home.sandbox(join(dir, 'home')), cockpit: undefined, env: {} });
    expect(resolved.env.GREETING).toBe('hi');
    expect(resolved.prompts.at(-1)).toBe('artifacts env seen: true');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it('seals registries from boot.ts and the registry definitions only', () => {
  const sealCall = /\bseal[A-Z][A-Za-z]*\(/;
  // A function declaration named seal<Name>, read from the syntax tree.
  const sealFunction = (source: string) => {
    let found = false;
    traverse(parse(source, { sourceType: 'module', plugins: ['typescript'] }), node => {
      if ((node.type === 'FunctionDeclaration' || node.type === 'TSDeclareFunction') && /^seal[A-Z]/.test(node.id?.name ?? '')) found = true;
    });
    return found;
  };
  const offenders = productionSources().filter(file => !SEAL_ALLOWLIST.has(file)).filter(file => {
    const source = readFileSync(join(srcRoot, file), 'utf8');
    // Plain-text pre-filter: a file without "seal" can declare no seal function.
    return sealCall.test(source) || (source.includes('seal') && sealFunction(source));
  });
  expect(offenders).toEqual([]);
});

it('fails boot, and every retry, when a bundled runner fails to load', async () => {
  vi.resetModules();
  const failure = new Error('Bundled runner "claude" failed to load: broken');
  const load = vi.fn(async () => { throw failure; });
  vi.doMock('./plugin/loader.ts', async (original) => ({ ...await original<typeof import('./plugin/loader.ts')>(), loadBundledRunners: load }));
  const boot = await import('./boot.ts');
  await expect(boot.bootRuntime()).rejects.toBe(failure);
  await expect(boot.bootRuntime()).rejects.toBe(failure);
  expect(load).toHaveBeenCalledOnce();
  expect((await import('./core/runner-registry.ts')).runnersSealed()).toBe(false);
});

it('boots with no bundled runner when bundledRunnersDir is empty and reuses that boot on later calls', async () => {
  vi.resetModules();
  const emptyBundled = mkdtempSync(join(tmpdir(), 'hsq-empty-bundled-'));
  const hostDir = mkdtempSync(join(tmpdir(), 'hsq-host-runner-'));
  mkdirSync(join(hostDir, 'claude'));
  writeFileSync(join(hostDir, 'claude', 'index.mjs'), `export default function setup(api) {
  api.registerRunner({ id: 'claude', display: { displayName: 'Host Claude' } });
}
`);
  const loadBundled = vi.fn();
  const loadFolder = vi.fn();
  vi.doMock('./plugin/loader.ts', async (original) => {
    const loader = await original<typeof import('./plugin/loader.ts')>();
    return {
      ...loader,
      loadBundledRunners: (...args: Parameters<typeof loader.loadBundledRunners>) => { loadBundled(...args); return loader.loadBundledRunners(...args); },
      loadPluginFolder: (...args: Parameters<typeof loader.loadPluginFolder>) => { loadFolder(...args); return loader.loadPluginFolder(...args); },
    };
  });
  try {
    const boot = await import('./boot.ts');
    const first = boot.bootRuntime({ bundledRunnersDir: emptyBundled, pluginsDir: hostDir });
    const second = boot.bootRuntime({ pluginsDir: hostDir });
    expect(second).toBe(first);
    await first;
    await boot.bootRuntime();
    expect(loadBundled).toHaveBeenCalledExactlyOnceWith(emptyBundled, { allowEmpty: true });
    expect(loadFolder).toHaveBeenCalledTimes(1);
    const runners = await import('./core/runner-registry.ts');
    expect(runners.registeredRunners().map(runner => [runner.id, runner.display.displayName])).toEqual([['claude', 'Host Claude']]);
    const report = (await import('./plugin/loader.ts')).pluginLoadReport();
    expect(report.folders).toEqual([emptyBundled, bundledFeaturesDir(), hostDir]);
    expect(report.loaded.map(plugin => [plugin.name, plugin.source])).toEqual([['activity', 'bundled'], ['automations', 'bundled'], ['conversations', 'bundled'], ['github', 'bundled'], ['hosts', 'bundled'], ['jobs', 'bundled'], ['mcp', 'bundled'], ['preview', 'bundled'], ['pull-requests', 'bundled'], ['reports', 'bundled'], ['webhooks', 'bundled'], ['workers', 'bundled'], ['claude', 'host']]);
    expect(report.failed).toEqual([]);
  } finally {
    rmSync(emptyBundled, { recursive: true, force: true });
    rmSync(hostDir, { recursive: true, force: true });
  }
});

it('loads the feature override before host plugins and reuses it after a failed hook', async () => {
  vi.resetModules();
  const features = pluginsDir();
  const host = mkdtempSync(join(tmpdir(), 'hsq-feature-host-'));
  mkdirSync(join(host, 'host'));
  writeFileSync(join(host, 'host', 'index.mjs'), `export default api => {
    api.registerCliCommand({ name: 'host-extra', usage: [], parseMode: 'subcommand', homeMode: 'none', runtimeMode: 'none', load: async () => async () => 0 });
  };`);
  try {
    const boot = await import('./boot.ts');
    await expect(boot.bootRuntime({ bundledFeaturesDir: features, pluginsDir: host, beforeSeal: async () => {
      const cli = await import('./core/cli-registry.ts');
      const report = (await import('./plugin/loader.ts')).pluginLoadReport();
      expect(report.loaded.slice(-2).map(plugin => plugin.contributions.cliCommands)).toEqual([['extra'], ['host-extra']]);
      expect(cli.cliCommandsSealed()).toBe(false);
      throw new Error('retry feature boot');
    } })).rejects.toThrow('retry feature boot');
    await boot.bootRuntime({ bundledFeaturesDir: features, pluginsDir: host });
    const report = (await import('./plugin/loader.ts')).pluginLoadReport();
    expect(report.folders).toEqual([bundledRunnersDir(), features, host]);
    expect(report.loaded.slice(-2).map(({ name, source }) => [name, source])).toEqual([['extra', 'bundled'], ['host', 'host']]);
  } finally {
    rmSync(features, { recursive: true, force: true });
    rmSync(host, { recursive: true, force: true });
  }
});

it('loads the shipped jobs feature as a bundled plugin with its command, removal slot and launch part', async () => {
  vi.resetModules();
  const boot = await import('./boot.ts');
  await boot.bootRuntime();
  const jobs = (await import('./plugin/loader.ts')).pluginLoadReport().loaded.find(plugin => plugin.name === 'jobs');
  expect(jobs?.source).toBe('bundled');
  expect(jobs?.path).toBe(join(bundledFeaturesDir(), 'jobs'));
  expect(jobs?.contributions).toMatchObject({ cliCommands: ['job'], removalSlots: 1, launchParts: ['jobs'] });
  expect((await import('./core/cli-registry.ts')).cliCommand('job')?.name).toBe('job');
});

it('loads the shipped automations feature as a bundled plugin with its routes, tools, command, launch part, server hook and capability', async () => {
  vi.resetModules();
  const boot = await import('./boot.ts');
  await boot.bootRuntime();
  const automations = (await import('./plugin/loader.ts')).pluginLoadReport().loaded.find(plugin => plugin.name === 'automations');
  expect(automations?.source).toBe('bundled');
  expect(automations?.path).toBe(join(bundledFeaturesDir(), 'automations'));
  expect(automations?.contributions).toMatchObject({
    cliCommands: ['automation'],
    httpRoutes: ['automations', 'automation-checks'],
    serverHooks: ['automations'],
    capabilities: ['automations'],
    cockpitTaskFilters: ['automations'],
    cockpitTaskRowLabels: ['automation'],
    cockpitPageActions: ['github-setup-automations'],
    agentTools: ['squawk_schedule_task', 'squawk_automation', 'squawk_scheduled_tasks'],
    launchParts: ['automations'],
  });
  expect((await import('./core/cli-registry.ts')).cliCommand('automation')?.name).toBe('automation');
});

it('loads the shipped reports feature as a bundled plugin with its routes, live topic, server hook and capability', async () => {
  vi.resetModules();
  const boot = await import('./boot.ts');
  await boot.bootRuntime();
  const reports = (await import('./plugin/loader.ts')).pluginLoadReport().loaded.find(plugin => plugin.name === 'reports');
  expect(reports?.source).toBe('bundled');
  expect(reports?.path).toBe(join(import.meta.dirname, '../../../plugins/reports/src'));
  expect(reports?.contributions).toMatchObject({
    httpRoutes: ['reports'],
    cockpitTaskTabs: ['reports'],
    liveTopics: ['reports'],
    serverHooks: ['reports'],
    capabilities: ['reports'],
  });
  expect((await import('./core/live-topic-registry.ts')).liveTopic('reports')?.scope).toBe('project');
});

it('loads the shipped webhooks feature as a bundled plugin with its command, launch part, routes, server hook and capability', async () => {
  vi.resetModules();
  const boot = await import('./boot.ts');
  await boot.bootRuntime();
  const webhooks = (await import('./plugin/loader.ts')).pluginLoadReport().loaded.find(plugin => plugin.name === 'webhooks');
  expect(webhooks?.source).toBe('bundled');
  expect(webhooks?.path).toBe(join(bundledFeaturesDir(), 'webhooks'));
  expect(webhooks?.contributions).toMatchObject({
    cliCommands: ['webhook'],
    launchParts: ['webhooks'],
    httpRoutes: ['agent-webhooks', 'project-webhooks'],
    serverHooks: ['webhooks'],
    capabilities: ['webhooks'],
  });
  expect((await import('./core/cli-registry.ts')).cliCommand('webhook')?.name).toBe('webhook');
});

it('boots without bundled features when the features folder is empty', async () => {
  vi.resetModules();
  const features = mkdtempSync(join(tmpdir(), 'hsq-no-features-'));
  try {
    const boot = await import('./boot.ts');
    await boot.bootRuntime({ bundledFeaturesDir: features });
    const report = (await import('./plugin/loader.ts')).pluginLoadReport();
    expect(report.loaded.map(plugin => plugin.name)).not.toContain('automations');
    const { hasRegisteredWaitKind } = await import('./workflows/run/wait-kind-registry.ts');
    const { hasCardKind } = await import('./core/card-kind-registry.ts');
    const { waitToolDefinition, actionToolDefinition } = await import('./ci-wait/tool-catalog.ts');
    expect(hasRegisteredWaitKind('pr')).toBe(false);
    expect(hasRegisteredWaitKind('timer')).toBe(true);
    expect(hasCardKind('merge_pr')).toBe(false);
    expect(hasCardKind('manual')).toBe(true);
    expect(JSON.stringify(waitToolDefinition)).not.toContain('pull request');
    expect(JSON.stringify(actionToolDefinition)).not.toContain('merge_pr');
    const waits = await import('./workflows/run/wait-kinds.ts');
    expect(() => waits.waitRequestRow('pr')).toThrow(/pr/);
    const { makePrWait } = await import('@open-mercato/cezar-contract/wait-factories.testkit');
    const saved = makePrWait();
    const { openWaitList } = await import('./workflows/waits.ts');
    expect(openWaitList([saved])).toMatchObject([{ kind: saved.kind, wait_id: saved.id, deadline: saved.deadline }]);
    expect(waits.waitPolicyForWait(saved).cancellable).toBe(true);
    expect(report.loaded.map(plugin => plugin.name)).not.toContain('conversations');
    expect(report.loaded.map(plugin => plugin.name)).not.toContain('jobs');
    expect(report.loaded.map(plugin => plugin.name)).not.toContain('webhooks');
    expect(report.loaded.map(plugin => plugin.name)).not.toContain('workers');
    expect(report.failed).toEqual([]);
    const cli = await import('./core/cli-registry.ts');
    expect(cli.hasCliCommand('automation')).toBe(false);
    expect(cli.hasCliCommand('job')).toBe(false);
    expect(cli.hasCliCommand('message')).toBe(false);
    expect(cli.hasCliCommand('webhook')).toBe(false);
    expect(cli.hasCliCommand('worker')).toBe(false);
    expect((await import('./core/launch-registry.ts')).registeredLaunchParts().map(part => part.id)).toEqual([
      'core:session-credential', 'core:feature-bits', 'artifacts',
    ]);
  } finally {
    rmSync(features, { recursive: true, force: true });
  }
});

it('retains a bundled feature failure on retry and never loads host plugins or seals', async () => {
  vi.resetModules();
  const failure = new Error('Bundled feature "broken" failed to load: broken');
  const load = vi.fn(async () => { throw failure; });
  const host = vi.fn();
  vi.doMock('./plugin/loader.ts', async original => ({
    ...await original<typeof import('./plugin/loader.ts')>(), loadBundledFeatures: load, loadPluginFolder: host,
  }));
  const boot = await import('./boot.ts');
  await expect(boot.bootRuntime({ bundledFeaturesDir: '/features', pluginsDir: '/host' })).rejects.toBe(failure);
  await expect(boot.bootRuntime()).rejects.toBe(failure);
  expect(load).toHaveBeenCalledExactlyOnceWith('/features');
  expect(host).not.toHaveBeenCalled();
  expect((await import('./core/cli-registry.ts')).cliCommandsSealed()).toBe(false);
  expect((await import('./core/runner-registry.ts')).runnersSealed()).toBe(false);
});

it('registers core entries in one fixed order, after the CLI commands and before the first plugin', async () => {
  vi.resetModules();
  const order: string[] = [];
  const calls = {
    './built-in-cli-commands.ts': ['registerBuiltInCliCommands'],
    './built-in-run-slots.ts': ['registerBuiltInRunSlots'],
    './built-in-launch-parts.ts': ['registerBuiltInLaunchParts'],
    './workflows/step-kind-registry.ts': ['registerBuiltInStepKinds'],
    './built-in-tools.ts': ['registerBuiltInTools'],
    './built-in-wait-kinds.ts': ['registerBuiltInWaitKinds'],
    './core/manual-card.ts': ['registerBuiltInCardKinds'],
    './core/question-card.ts': ['registerQuestionCardKind'],
    './server/start-task-card.ts': ['registerStartTaskCardKind'],
    './workflows/run/card-barrier.ts': ['registerCoreCompletionObligations'],
    './plugin/loader.ts': ['loadBundledRunners', 'loadBundledFeatures'],
  };
  for (const [path, names] of Object.entries(calls)) {
    vi.doMock(path, async original => {
      const actual = await original<Record<string, (...args: unknown[]) => unknown>>();
      const wrapped = names.map(name => [name, (...args: unknown[]) => { order.push(name); return actual[name]!(...args); }]);
      return { ...actual, ...Object.fromEntries(wrapped) };
    });
  }
  const empty = mkdtempSync(join(tmpdir(), 'cez-boot-order-'));
  try {
    const boot = await import('./boot.ts');
    await boot.bootRuntime({ bundledRunnersDir: empty, bundledFeaturesDir: empty });
    expect(order).toEqual(Object.values(calls).flat());
  } finally {
    for (const path of Object.keys(calls)) vi.doUnmock(path);
    rmSync(empty, { recursive: true, force: true });
  }
});
