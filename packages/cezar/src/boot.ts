import { registerBuiltInCliCommands, sealBuiltInCliCommands } from './built-in-cli-commands.ts';
import { cliCommandsSealed } from './core/cli-registry.ts';
import { installPluginResolveHook } from './plugin/resolve-hook.ts';
import type { Home } from './home/home.ts';

/**
 * Cold CLI (`--version`, and commands whose `runtimeMode` is false) seals the CLI
 * command table only. It never loads a runner, a store, or a plugin.
 */
export function bootColdCli(): void {
  registerBuiltInCliCommands();
  sealBuiltInCliCommands();
}

/** Where the operator's plugins come from: the boot options that name them. */
export interface HostPluginRoots {
  /** `<config>/plugins/`, the manual host plugin folders. */
  readonly pluginsDir?: string;
  /** The home whose `<config>/plugins.json` lists installed plugins under `<data>/plugins/`. */
  readonly managedHome?: Home;
}

/**
 * The operator's `<config>/plugins/` and installed-plugin home. An unresolvable home loads no
 * host or installed plugin and warns once.
 */
export function hostPluginRoots(home: () => Home, warn: (line: string) => void = line => console.error(line)): HostPluginRoots {
  try {
    const resolved = home();
    return { pluginsDir: resolved.plugins, managedHome: resolved };
  } catch (error) {
    warn(`[hsq] plugin folder unavailable (${error instanceof Error ? error.message : String(error)}) — continuing without plugins`);
    return {};
  }
}

export interface BootRuntimeOptions {
  /**
   * The host plugin folder, `<config>/plugins/`. Its child folders load after the built-ins and
   * the bundled runners.
   * Absent: no host plugin loads, so a test boot never reads the operator's folder.
   */
  pluginsDir?: string | undefined;
  /**
   * The home whose `<config>/plugins.json` lists installed plugins (ADR 0087). They load after
   * the bundled features and before `pluginsDir`.
   * Absent: no installed plugin loads, and boot reads no plugins.json.
   */
  managedHome?: Home | undefined;
  /**
   * Test-only override for the bundled runners folder.
   * Absent: reads this Squawk copy's `runners/` folder and fails closed when it is empty.
   * Present: reads that folder instead and allows it to be empty so tests can boot with host
   * plugins only.
   */
  bundledRunnersDir?: string | undefined;
  /** Test-only override for bundled features. Absent: reads this copy's features folder.
   * An absent or empty folder loads no feature.
   */
  bundledFeaturesDir?: string | undefined;
  /** Runs once, after registration and before the first full seal. A later boot skips it. */
  beforeSeal?: () => void | Promise<void>;
}

let runtimeBoot: Promise<void> | undefined;
/** One load per process: a retry after a failed hook reuses it, and a failed bundled runner fails every retry. */
let bundledRunnersLoad: Promise<unknown> | undefined;
/** Reuse successful registrations and retain shipped-feature failures across retries. */
let bundledFeaturesLoad: Promise<unknown> | undefined;
/** A retry after a failed hook keeps what the plugins committed and does not load them twice. */
let hostPluginsLoaded = false;
let managedPluginsLoaded = false;

/**
 * Register every built-in extension table, load the bundled runners, the bundled features, the
 * installed plugins and then the host plugins
 * through the plugin loader, run the optional hook, then seal every registry in this one place.
 * A second call returns the same boot and does not load plugins or run the hook again.
 */
export function bootRuntime(options?: BootRuntimeOptions): Promise<void> {
  if (runtimeBoot) return runtimeBoot;
  runtimeBoot = sealRuntime(options ?? {}).catch(error => {
    runtimeBoot = undefined;
    throw error;
  });
  return runtimeBoot;
}

async function sealRuntime({ pluginsDir, managedHome, bundledRunnersDir, bundledFeaturesDir, beforeSeal }: BootRuntimeOptions): Promise<void> {
  // Built-in runners and host plugins import `@hearsay-tools/squawk/plugin`; map it before either loads.
  installPluginResolveHook();
  // A test may seal a custom command table before dispatch asks for a full boot.
  if (!cliCommandsSealed()) registerBuiltInCliCommands();
  const { registerBuiltInRunSlots, sealBuiltInRunSlots } = await import('./built-in-run-slots.ts');
  const { registerBuiltInLaunchParts, sealBuiltInLaunchParts } = await import('./built-in-launch-parts.ts');
  const { registerBuiltInStepKinds, sealBuiltInStepKinds } = await import('./workflows/step-kind-registry.ts');
  const { registerBuiltInTools, sealBuiltInTools } = await import('./built-in-tools.ts');
  const { registerBuiltInWaitKinds, sealBuiltInWaitKinds } = await import('./built-in-wait-kinds.ts');
  const { registerBuiltInCardKinds } = await import('./core/manual-card.ts');
  const { registerQuestionCardKind } = await import('./core/question-card.ts');
  const { registerStartTaskCardKind } = await import('./server/start-task-card.ts');
  const { registerCoreCompletionObligations } = await import('./workflows/run/card-barrier.ts');
  const { sealCardKinds } = await import('./core/card-kind-registry.ts');
  const { sealRunLifecycleListeners } = await import('./runs/lifecycle-registry.ts');
  const { sealRunners } = await import('./core/runner-registry.ts');
  const { sealHttpRoutes } = await import('./core/http-route-registry.ts');
  const { sealCockpitPlaces } = await import('./core/cockpit-places/index.ts');
  const { sealLiveTopics } = await import('./core/live-topic-registry.ts');
  const { sealServerHooks } = await import('./core/server-hook-registry.ts');
  const { sealCapabilities } = await import('./core/capability-registry.ts');
  const { sealForges } = await import('./core/forge-registry.ts');
  const { sealCompletionObligations } = await import('./core/completion-obligation-registry.ts');
  const { sealTaskSpawnGates } = await import('./core/task-spawn-registry.ts');
  const { sealActivityRequestReaders } = await import('./core/activity-requests-registry.ts');
  const { sealSessionRoutes } = await import('./core/session-route-registry.ts');
  const { sealFamilyReconcileParticipants } = await import('./core/family-reconcile-registry.ts');
  const loader = await import('./plugin/loader.ts');
  registerBuiltInRunSlots();
  registerBuiltInLaunchParts();
  registerBuiltInStepKinds();
  registerBuiltInTools();
  registerBuiltInWaitKinds();
  registerBuiltInCardKinds();
  registerQuestionCardKind();
  registerStartTaskCardKind();
  registerCoreCompletionObligations();
  await (bundledRunnersLoad ??= bundledRunnersDir === undefined
    ? loader.loadBundledRunners()
    : loader.loadBundledRunners(bundledRunnersDir, { allowEmpty: true }));
  await (bundledFeaturesLoad ??= loader.loadBundledFeatures(bundledFeaturesDir));
  if (managedHome !== undefined && !managedPluginsLoaded) {
    managedPluginsLoaded = true;
    await loader.loadManagedPlugins({ home: managedHome });
  }
  if (pluginsDir !== undefined && !hostPluginsLoaded) {
    hostPluginsLoaded = true;
    await loader.loadPluginFolder({ dir: pluginsDir, source: 'host' });
  }
  await beforeSeal?.();
  sealBuiltInCliCommands();
  sealHttpRoutes();
  sealCockpitPlaces();
  sealLiveTopics();
  sealServerHooks();
  sealCapabilities();
  sealForges();
  sealRunners();
  sealBuiltInRunSlots();
  sealBuiltInLaunchParts();
  sealBuiltInStepKinds();
  sealBuiltInTools();
  sealBuiltInWaitKinds();
  sealCardKinds();
  sealRunLifecycleListeners();
  sealCompletionObligations();
  sealTaskSpawnGates();
  sealActivityRequestReaders();
  sealSessionRoutes();
  sealFamilyReconcileParticipants();
}
