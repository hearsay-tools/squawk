/**
 * Server lifecycle hook registry for bundled features and plugins (hearsay-tools/squawk#4442).
 * Follows the register → seal → read lifecycle of `core/registry.ts`. Hooks participate in
 * cockpit app setup, server start/stop, and per-project context lifecycle without leaking feature
 * imports into `server/`.
 */
import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import type { NoBootProjectErrorCode } from '@open-mercato/cezar-contract/projects';
import type { ProviderStatusResponse } from '@open-mercato/cezar-contract/workspace';
import type { Home } from '../home/home.ts';
import type { CiProgressRegistry } from '../ci-wait/progress.ts';
import type { RunStore } from '../runs/store.ts';
import type { RunManager } from '../workflows/run.ts';
import type { WorkspaceProject } from '../workspace/config.ts';
import type { GithubChecksData, GithubRefStatusData } from '@open-mercato/cezar-contract/github';
import type { ForgeProjectClient, ForgeRemote, ProjectLogins } from './forge-registry.ts';
import { createKeyedRegistry } from './registry.ts';
import type { RunnerModelCatalog } from './runner-model-catalog.ts';

/** Per-project plugin state keyed by feature-owned string keys. */
export interface ProjectPluginState {
  get<T = unknown>(key: string): T | undefined;
  set<T = unknown>(key: string, value: T): void;
  delete(key: string): boolean;
}

export function createProjectPluginState(initial?: Readonly<Record<string, unknown>>): ProjectPluginState {
  const store = new Map<string, unknown>(initial ? Object.entries(initial) : undefined);
  return {
    get: <T = unknown>(key: string) => store.get(key) as T | undefined,
    set: <T = unknown>(key: string, value: T) => { store.set(key, value); },
    delete: (key: string) => store.delete(key),
  };
}

/** Narrow run-manager surface exposed to server hooks and route bundles. */
export interface ServerProjectManagerPort {
  startRun: RunManager['startRun'];
  cockpitAddress: RunManager['cockpitAddress'];
  setToolService?: (key: string, service: unknown) => void;
  /** Whether a session of the run is live in this manager. */
  isActive?: RunManager['isActive'];
  /** The check progress of this manager's CI watchers, read on demand. A test double may have none. */
  readonly ciProgress?: CiProgressRegistry | undefined;
}

/** Project store handle passed to `onProjectStoreOpened`, after the store opens and before recovery. */
export interface ServerProjectStoreHandle {
  readonly home: Home;
  readonly id: string;
  readonly root: string;
  readonly dataDir: string;
  readonly store: RunStore;
}

/** Per-project handle passed to server hooks and project-scoped plugin bundles. */
export interface ServerProjectHandle extends ServerProjectStoreHandle {
  readonly manager: ServerProjectManagerPort;
  readonly state: ProjectPluginState;
}

/** Result of resolving a raw route project parameter (`default`, boot id, or registered slug). */
export type ResolvedProjectId =
  | { id: string }
  | { error: string; code?: NoBootProjectErrorCode };

/** Registered project summary for server-wide background services. */
export interface ServerProjectEntry {
  readonly id: string;
  /** The registry's display name. */
  readonly name?: string | undefined;
  readonly root: string;
  readonly status: 'ok' | 'missing' | 'not-git';
}

/** What the project routes answer for a project whose context cannot build now. */
export interface ServerProjectFailure {
  readonly error: string;
  /** 404 for an id the registry does not know; 409 or 503 for a known project that cannot open now. */
  readonly status: 404 | 409 | 503;
  readonly code?: NoBootProjectErrorCode | undefined;
}

/** Structural port over the cockpit's workspace event bus. */
export interface ServerWorkspaceEventsPort {
  emit(event: string, data: unknown): void;
  on(listener: (event: string, data: unknown) => void): () => void;
}

/**
 * Structural port for publishing summary-mode SSE frames to `GET /api/v1/workspace/events?runs=summary`
 * subscribers only, without touching the local run feed's sequence counter.
 */
export interface ServerWorkspaceSummaryFeedPort {
  /** Process-wide generation id matching `ready.generation` on `/api/v1/workspace/events`. */
  readonly generation: string;
  /** Write one pre-serialized SSE frame to every `?runs=summary` subscriber only. */
  emitSummary(event: string, data: string): void;
  /** True when at least one `?runs=summary` client is currently connected. */
  hasSummarySubscribers(): boolean;
}

/** Structural port over a resolved forge driver's availability probe. */
export interface ServerForgePort {
  readonly kind: string;
  detect(): Promise<{ available: boolean; reason?: string }>;
}

/** Lifecycle handles provided when an HTTP server starts listening. */
export interface ServerStartContext {
  readonly isListening: () => boolean;
  readonly stopped: () => boolean;
  /** Resolves once the listener has bound and every registered project has been prepared. */
  readonly projectsReady: Promise<readonly ServerProjectEntry[]>;
}

/** Shared cockpit services exposed to server hooks and HTTP route bundles. */
export interface ServerPluginContext {
  readonly home: Home;
  /** Boot project id, or `undefined` on a server started with no boot project. */
  readonly bootProjectId?: string | undefined;
  /** Resolves with the bound cockpit origin once the listener binds, or immediately with `''` when built without a listener. */
  readonly cockpitOrigin: Promise<string>;
  readonly capabilities: () => Readonly<Record<string, boolean | undefined>>;
  readonly modelCatalog: RunnerModelCatalog;
  readonly providerStatus: (options?: { refresh?: boolean }) => Promise<ProviderStatusResponse>;
  readonly workspaceEvents: ServerWorkspaceEventsPort;
  readonly workspaceSummaryFeed: ServerWorkspaceSummaryFeedPort;
  /** Notify connected cockpits that projected task-row labels changed for `projectId`. */
  notifyCockpitTaskRowLabelsChanged(projectId: string): void;
  /** Notify connected cockpits that task cockpit items changed for `projectId` (optionally scoped to `runId`). */
  notifyCockpitTaskItemsChanged(
    projectId: string,
    runId?: string,
    options?: { invalidateArtifacts?: boolean },
  ): void;
  readonly projects: {
    /** Boot project handle, or `undefined` on a server started with no boot project. */
    readonly boot?: ServerProjectHandle | undefined;
    list(): Promise<readonly ServerProjectEntry[]>;
    peek(projectId: string): ServerProjectHandle | undefined;
    ids(): string[];
    resolve(projectId: string): Promise<ServerProjectHandle>;
    /**
     * A live feed's project: `default` and the boot id name the boot project under its registry id,
     * and a project under a migration fence rejects. Rejects when the context cannot build now;
     * `failure` says what the project routes answer for that.
     */
    resolveLive(projectId: string): Promise<ServerProjectHandle>;
    /** The answer of the project routes for a rejection of `resolve` or `resolveLive`. */
    failure(error: unknown, projectId: string): ServerProjectFailure;
    /** The failure for a project the registry no longer has (404). */
    removedFailure(projectId: string): ServerProjectFailure;
    /** The boot project's registry id, `null` without a boot project. `projects` spares a second registry read. */
    bootId(projects?: readonly ServerProjectEntry[]): Promise<string | null>;
    resolveId(raw: string): Promise<ResolvedProjectId>;
    registryEntry(raw: string): Promise<WorkspaceProject | undefined>;
  };
  ensureProjectReady(root: string): Promise<void>;
  ensureProjectsReady<T extends ServerProjectEntry>(projects: readonly T[], options?: { stopped?: () => boolean }): Promise<T[]>;
  /** The live forge. */
  resolveProjectForge(root: string): Promise<ServerForgePort | null>;
  /** Reads through the shared cache. Unlike resolveProjectForge, a read may join a request
   * already in flight; startedAt dates that request rather than the join. */
  resolveCachedProjectForge(root: string): Promise<{
    remote: ForgeRemote;
    client: Pick<ForgeProjectClient, 'cachedRefStatuses' | 'cachedPullRequestReads'> & {
      refStatus?(input: { prs: number[] }, options: { refresh: true }): Promise<GithubRefStatusData & { startedAt?: number }>;
      checks?(numbers: number[], options: { refresh: true }): Promise<GithubChecksData & { startedAt?: number }>;
    };
  } | null>;
  /** The Cockpit logins of one project, for the `gh` calls of a feature. */
  projectLogins(root: string): ProjectLogins;
}

/**
 * Early shared startup: once per serve process, after the cockpit listener binds and before any
 * project store opens or any run manager recovers. `onServerStart` runs after recovery, which is
 * too late for state a recovered session reads.
 */
export interface ServeBootContext {
  readonly home: Home;
  /** The served environment, read once at boot. */
  readonly env: NodeJS.ProcessEnv;
  /** The port the cockpit listener holds, or undefined before it binds. */
  readonly cockpitPort: () => number | undefined;
}

/** One WebSocket endpoint on the server's one upgrade router. */
export interface ServerUpgradeRoute {
  /** `/a/:param/b` patterns this route answers. Two routes whose patterns can match one path are
   *  refused at collection, so the router's first match is the only match. */
  readonly paths: readonly string[];
  handle(req: IncomingMessage, socket: Duplex, head: Buffer, params: Record<string, string>): void;
}

/** What a hook's upgrade routes may ask the server. */
export interface ServerUpgradeContext {
  /** The cockpit's own WebSocket authority check: false refuses; otherwise whether the origin is trusted. */
  verify(req: IncomingMessage): false | { trusted: boolean };
  /** `undefined` is the boot project. An unknown, fenced or unusable project resolves to undefined. */
  resolveProject(projectId: string | undefined): Promise<{ readonly store: RunStore; readonly dataDir: string } | undefined>;
  /** The bound cockpit origin, or undefined before the listener binds. */
  cockpitOrigin(): string | undefined;
}

/** A hook's WebSocket routes and the close that terminates their open sockets. */
export interface ServerUpgradeRoutes {
  readonly routes: readonly ServerUpgradeRoute[];
  close(): void;
}

export interface ServerHookDefinition {
  readonly id: string;
  /** Early shared startup, before any store opens or manager recovers. Synchronous. */
  onServeBoot?(context: ServeBootContext): void;
  /** The serve process is closing or restarting: release what `onServeBoot` started. Awaited. */
  onServeClose?(): Promise<void>;
  /** WebSocket routes for the server's one upgrade router, built once per server. Synchronous. */
  upgradeRoutes?(context: ServerUpgradeContext): ServerUpgradeRoutes | undefined;
  onAppCreated?(context: ServerPluginContext): void;
  onServerStart?(context: ServerPluginContext, start: ServerStartContext): void | Promise<void>;
  onServerStop?(context: ServerPluginContext): void;
  onProjectStoreOpened?(project: ServerProjectStoreHandle): void;
  onProjectContextBuilt?(project: ServerProjectHandle, context: ServerPluginContext): void;
  onProjectContextDisposed?(project: ServerProjectHandle, context: ServerPluginContext): void;
}

const SYNC_HOOK_KEYS = [
  'onServeBoot',
  'upgradeRoutes',
  'onAppCreated',
  'onServerStop',
  'onProjectStoreOpened',
  'onProjectContextBuilt',
  'onProjectContextDisposed',
] as const;

const hooks = createKeyedRegistry<string, ServerHookDefinition>({
  name: 'Server hooks',
  bootHint: 'register every server hook, then call sealServerHooks() at the runtime boot boundary (boot.ts), or import a testkit that seals it.',
});

function checkShape(hook: ServerHookDefinition): void {
  if (typeof hook !== 'object' || hook === null) throw new Error('Server hooks: a hook definition must be an object.');
  if (typeof hook.id !== 'string' || hook.id.length === 0) throw new Error(`Server hooks: invalid id ${JSON.stringify(hook.id)}.`);
  for (const key of SYNC_HOOK_KEYS) {
    const fn = hook[key];
    if (fn === undefined) continue;
    if (typeof fn !== 'function') throw new Error(`Server hooks: '${hook.id}' ${key} must be a function.`);
    if (fn.constructor?.name === 'AsyncFunction') {
      throw new Error(`Server hooks: '${hook.id}' ${key} must be synchronous.`);
    }
  }
  for (const key of ['onServerStart', 'onServeClose'] as const) {
    if (hook[key] !== undefined && typeof hook[key] !== 'function') {
      throw new Error(`Server hooks: '${hook.id}' ${key} must be a function.`);
    }
  }
}

/** Throws what `registerServerHook` would throw, without writing. */
export function checkServerHookRegistration(hook: ServerHookDefinition): void {
  checkShape(hook);
  hooks.check(hook.id, hook);
}

export function registerServerHook(hook: ServerHookDefinition): void {
  checkServerHookRegistration(hook);
  hooks.register(hook.id, hook);
}

export function sealServerHooks(): void { hooks.seal(); }

/** Whether the registry is sealed. Never throws. */
export function serverHooksSealed(): boolean { return hooks.isSealed(); }

/** Registered server hooks in registration order. Throws until sealed. */
export function registeredServerHooks(): ServerHookDefinition[] {
  return hooks.values();
}
