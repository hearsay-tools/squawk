/**
 * The dependency setup `createApp` runs before it chains any route (hearsay-tools/cezarion#1634).
 *
 * Each helper is called at the exact point in `createApp` where the code it replaced ran, so the
 * order in which dependencies are created and listeners are registered is unchanged. None of them
 * touches a route: every route family keeps its chain in `server.ts`, which is what keeps it in
 * `AppType`.
 */
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createProjectPluginState } from '../core/server-hook-registry.ts';
import { detectEnvironment } from '../core/backend-detect.ts';
import { RunnerSkillCatalog } from '../core/runner-skill-catalog.ts';
import { hostSkillCatalogAdapters } from '../core/host-skill-catalog.ts';
import { hostModelCatalogAdapters } from '../core/host-model-catalog.ts';
import {
  ProviderAuthService,
  providerAuthChecksDisabled,
  type ProviderId,
} from '../core/provider-auth.ts';
import type { ProviderStatusResponse } from '@open-mercato/cezar-contract/workspace';
import { applyProviderEnablement } from '../core/provider-availability.ts';
import { registeredRunners } from '../core/runner-registry.ts';
import { RunnerModelCatalog } from '../core/runner-model-catalog.ts';
import {
  DEFAULT_AGENT_ACCOUNT_ID,
  defaultAgentAccountStore,
  loadAgentAccounts,
  type AgentAccount,
} from '../workspace/agent-accounts.ts';
import {
  defaultAgentProfile,
  listAgentProfiles,
  resolveStoredProfile,
  type ResolvedAgentProfile,
} from '../workspace/agent-profiles.ts';
import { loadWorkspaceConfig, mergeWriteWorkspaceConfig } from '../workspace/config.ts';
import { openFileInDefaultApp, openInApp } from './open-in-app.ts';
import { openInTerminal } from './open-in-terminal.ts';
import type { ProjectContext, ProjectContexts } from './project-context.ts';
import { unavailableProviderMessage } from './provider-action-gate.ts';
import { probeNamedAccounts, scopeRunAccounts, type AccountScope } from './run-accounts.ts';
import type { Home } from '../home/home.ts';
import { projectPaths } from '../project-paths.ts';
import type { ProviderRuntimeAuthObserver } from './provider-auth-runtime.ts';
import type { ServerDeps, WorkspaceEventBus } from './server.ts';

/** The host-wide services `createApp` always has: the injected one, or the real default. */
type HostServiceKey = 'skillCatalog' | 'modelCatalog' | 'providerAuth' | 'detectEnvironment' | 'workspaceConfig' | 'openTerminal' | 'openFile' | 'openApp';
type HostServices = { [K in HostServiceKey]: Exclude<ServerDeps[K], undefined> };

/**
 * Resolve each host-wide service to the injected dependency or its real default. A default is
 * built only when its dependency is absent (`??` short-circuits), in the order below, so a test
 * that injects a service never pays for the real one.
 */
export function resolveServerDeps(deps: Pick<ServerDeps, HostServiceKey> & Pick<ServerDeps, 'home'>, bootRoot: string | undefined): HostServices {
  const home = deps.home;
  return {
    // One adapter per registered runner, built at run time from `knownRunnerIds()`. No typecheck
    // ties the maps to the contract: `modelDiscoveryRunnerSchema` is the open runner schema.
    skillCatalog: deps.skillCatalog ?? new RunnerSkillCatalog({ adapters: hostSkillCatalogAdapters() }),
    modelCatalog: deps.modelCatalog ?? new RunnerModelCatalog({ adapters: hostModelCatalogAdapters(bootRoot ?? process.cwd()) }),
    providerAuth: deps.providerAuth ?? new ProviderAuthService(),
    detectEnvironment: deps.detectEnvironment ?? detectEnvironment,
    workspaceConfig: deps.workspaceConfig ?? {
      load: (path = home.workspaceConfig) => loadWorkspaceConfig(path),
      mergeWrite: (mutate, selected = home) => mergeWriteWorkspaceConfig(mutate, selected),
    },
    openTerminal: deps.openTerminal ?? openInTerminal,
    openFile: deps.openFile ?? openFileInDefaultApp,
    openApp: deps.openApp ?? openInApp,
  };
}

/** The host-wide provider closures the provider, models and start-gate routes share. */
export function createProviderStatus(services: Pick<HostServices, 'modelCatalog' | 'providerAuth' | 'workspaceConfig'>, home: Home) {
  const { modelCatalog, providerAuth, workspaceConfig } = services;
  const invalidateHostModels = (provider: ProviderId): void => {
    modelCatalog.invalidate(provider);
  };
  const providerStatus = async (options?: { refresh?: boolean }): Promise<ProviderStatusResponse> => {
    if (providerAuthChecksDisabled()) {
      return applyProviderEnablement(
        await providerAuth.status(options?.refresh ? { refresh: true } : undefined),
        [],
      );
    }
    const [discovered, workspace] = await Promise.all([
      providerAuth.status(options?.refresh ? { refresh: true } : undefined),
      workspaceConfig.load(),
    ]);
    return applyProviderEnablement(discovered, workspace.disabledProviders);
  };
  /**
   * Verify cached provider unavailability before refusing a start. Settings-disabled providers
   * need no probe. Runtime incidents remain authoritative until an explicit retry or matching
   * native verification clears them. `scope` says which account each provider runs on; a named
   * account's own sign-in state replaces the default account's row (hearsay-tools/squawk#4116).
   */
  const providerActionError = async (
    required: readonly ProviderId[],
    scope?: AccountScope,
  ): Promise<string | null> => {
    // With auth checks off every provider row reads connected; a named account must not re-add a probe.
    const named = providerAuthChecksDisabled() || scope === undefined
      ? new Map<ProviderId, ResolvedAgentProfile>()
      : await scopeRunAccounts(home, required, scope);
    const check = async (refresh: boolean) => {
      const [known, statuses] = await Promise.all([
        providerStatus(refresh ? { refresh: true } : undefined),
        probeNamedAccounts(providerAuth, named, refresh),
      ]);
      return { known, message: unavailableProviderMessage(required, known, statuses) };
    };
    const { known, message } = await check(false);
    if (message === null) return null;
    // A DISABLED provider is a settings fact, not a probe result — re-probing it learns nothing and
    // would spawn a CLI to re-read something the user typed.
    const disabled = required.some((provider) =>
      known.providers.find((row) => row.provider === provider)?.enabled === false);
    if (disabled) return message;
    return (await check(true)).message;
  };
  return { providerStatus, providerActionError, invalidateHostModels };
}

export function emitProviderRow(workspaceEvents: WorkspaceEventBus, providers: ProviderStatusResponse['providers'], id: ProviderId): void {
  const row = providers.find(provider => provider.provider === id);
  if (row) workspaceEvents.emit('provider-status', row);
}

/**
 * The boot project's context is SEEDED from the deps the caller already built (src/index.ts
 * `serveCommand` did the recover/prune work at startup — observable boot behavior
 * unchanged); it never enters the lazy map, so its `.ai/cezar` state is never double-opened. `id`
 * starts as the reserved alias when registration was suppressed — handlers never read it; API
 * payloads name the boot project via `resolveBootProject` instead.
 */
export function createBootContext(
  deps: Pick<ServerDeps, 'bootProjectId' | 'bootProjectState' | 'home'> & {
    store: NonNullable<ServerDeps['store']>;
    manager: NonNullable<ServerDeps['manager']>;
  },
  bootRoot: string,
  bootDataDir: string,
): ProjectContext {
  return {
    id: deps.bootProjectId ?? 'default',
    home: deps.home,
    root: bootRoot,
    dataDir: bootDataDir,
    store: deps.store,
    manager: deps.manager,
    state: createProjectPluginState(deps.bootProjectState),
  };
}

/** Build the boot project's context when `repoRoot` is set, or return `undefined` with `--no-project`. */
export function createOptionalBootContext(
  deps: Pick<ServerDeps, 'repoRoot' | 'bootProjectId' | 'store' | 'manager' | 'bootProjectState' | 'home'>,
): ProjectContext | undefined {
  if (deps.repoRoot === undefined) return undefined;
  if (!deps.store || !deps.manager) {
    throw new Error('createApp requires store and manager whenever repoRoot is provided');
  }
  return createBootContext(
    { ...deps, store: deps.store, manager: deps.manager },
    deps.repoRoot,
    projectPaths(deps.repoRoot).write,
  );
}

/** Run `attach` once on the optional boot context, every already-built context, and each one built later. */
export function attachLoadedProjects(
  bootContext: ProjectContext | undefined,
  contexts: Pick<ProjectContexts, 'ids' | 'peek' | 'onContextBuilt'>,
  attach: (project: ProjectContext) => void,
): void {
  if (bootContext) attach(bootContext);
  for (const id of contexts.ids()) {
    const ctx = contexts.peek(id);
    if (ctx) attach(ctx);
  }
  contexts.onContextBuilt(attach);
}

/** Watch the boot store (when present), every context already built, and each store or context built later. */
export function watchProviderRuntimeAuth(
  providerRuntimeAuth: Pick<ProviderRuntimeAuthObserver, 'watch'>,
  bootContext: Pick<ProjectContext, 'store'> | undefined,
  contexts: Pick<ProjectContexts, 'ids' | 'peek' | 'onStoreCreated' | 'onContextBuilt'>,
): void {
  if (bootContext) providerRuntimeAuth.watch(bootContext.store);
  for (const id of contexts.ids()) {
    const ctx = contexts.peek(id);
    if (ctx) providerRuntimeAuth.watch(ctx.store);
  }
  contexts.onStoreCreated((store) => providerRuntimeAuth.watch(store));
  contexts.onContextBuilt((ctx) => providerRuntimeAuth.watch(ctx.store));
}

function cockpitHost(bindHost: string | undefined): string {
  if (!bindHost || bindHost === '0.0.0.0' || bindHost === '::') return '127.0.0.1';
  return bindHost.includes(':') ? `[${bindHost}]` : bindHost;
}

/** The origin a local client reaches this cockpit at: `CEZ_COCKPIT_URL` and thread links (hearsay-tools/cezarion#774, hearsay-tools/cezarion#594). */
export function cockpitOriginFor(bindHost: string | undefined, port: number): string {
  return `http://${cockpitHost(bindHost)}:${port}`;
}

export function resolveWebDir(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  // here = <pkg>/dist/server (built) or <pkg>/src/server (tsx dev).
  return join(here, '..', '..', 'web');
}

/**
 * Warm the whole of Squawk's agent knowledge — the three discovered defaults AND every extra
 * account — so no reader ever pays the first shell-out.
 *
 * Which login each agent is signed into is operating knowledge, not a settings-page detail: the
 * composer, the action gate, the accounts pane and every run resolution ask for it. So the server
 * learns it once, at boot, and keeps it (see the asymmetric cache lifetime in
 * `core/provider-auth.ts`); on-demand refresh rides on `?refresh=1` and on the explicit
 * invalidations — connect, repoint, remove, runtime rejection.
 *
 * Extra accounts are warmed ONE AT A TIME, after the defaults. Each is a CLI spawn, and a machine
 * with several accounts would otherwise fan out a spawn storm at exactly the moment the browser is
 * fetching the bundle; nothing is waiting on this, so sequential costs nothing that matters.
 */
export async function warmAgentKnowledge(providerAuth: ProviderAuthService, home: Home): Promise<void> {
  await providerAuth.status().catch(() => {});
  const store = await loadAgentAccounts(home).catch(() => defaultAgentAccountStore());
  for (const account of listAgentProfiles(store, registeredRunners().map(({ id }) => id))) {
    if (account.isDefault) continue; // covered by `status()` above
    await providerAuth
      .profileStatus(account.provider, { id: account.id, configDir: account.path })
      .catch(() => {});
  }
}

/**
 * Resolve `profileId` (absent = the discovered default) into a concrete account for `provider`.
 *
 * A dangling id is an ERROR here rather than the silent fall-back to the default that run
 * resolution performs. The difference is who is asking: a run is replaying a stored reference
 * and the default is the only safe answer it can act on, whereas a route is answering a user
 * who just named an account — telling them "unknown account" is honest, and quietly connecting
 * or reporting on a different one is not.
 */
export function createResolveWorkspaceProfile(home: Home) {
  return async (
    provider: ProviderId,
    profileId?: string,
  ): Promise<{ profile: ResolvedAgentProfile } | { error: string }> => {
    if (profileId === undefined || profileId === DEFAULT_AGENT_ACCOUNT_ID) {
      return { profile: defaultAgentProfile(provider) };
    }
    let accounts: readonly AgentAccount[];
    try {
      accounts = (await loadAgentAccounts(home)).accounts;
    } catch {
      return { error: `unknown ${provider} account: ${profileId}` };
    }
    const stored = accounts.find((a) => a.id === profileId && a.provider === provider);
    if (!stored) return { error: `unknown ${provider} account: ${profileId}` };
    return { profile: resolveStoredProfile(stored) };
  };
}
