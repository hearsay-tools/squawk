/**
 * Server lifecycle hook registry for bundled features and plugins (hearsay-tools/squawk#4442).
 * Follows the register → seal → read lifecycle of `core/registry.ts`. Hooks participate in
 * cockpit app setup, server start/stop, per-project context lifecycle, and archived-run search
 * without leaking feature imports into `server/`.
 */
import type { NoBootProjectErrorCode } from '@open-mercato/cezar-contract/projects';
import type { ProviderStatusResponse } from '@open-mercato/cezar-contract/workspace';
import type { Home } from '../home/home.ts';
import type { RunStore } from '../runs/store.ts';
import type { RunManager } from '../workflows/run.ts';
import type { WorkspaceProject } from '../workspace/config.ts';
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
  readonly root: string;
  readonly status: 'ok' | 'missing' | 'not-git';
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
  readonly projects: {
    /** Boot project handle, or `undefined` on a server started with no boot project. */
    readonly boot?: ServerProjectHandle | undefined;
    list(): Promise<readonly ServerProjectEntry[]>;
    peek(projectId: string): ServerProjectHandle | undefined;
    ids(): string[];
    resolve(projectId: string): Promise<ServerProjectHandle>;
    resolveId(raw: string): Promise<ResolvedProjectId>;
    registryEntry(raw: string): Promise<WorkspaceProject | undefined>;
  };
  ensureProjectReady(root: string): Promise<void>;
  ensureProjectsReady<T extends ServerProjectEntry>(projects: readonly T[], options?: { stopped?: () => boolean }): Promise<T[]>;
  resolveProjectForge(root: string): Promise<ServerForgePort | null>;
}

export interface ServerHookDefinition {
  readonly id: string;
  onAppCreated?(context: ServerPluginContext): void;
  onServerStart?(context: ServerPluginContext, start: ServerStartContext): void | Promise<void>;
  onServerStop?(context: ServerPluginContext): void;
  onProjectStoreOpened?(project: ServerProjectStoreHandle): void;
  onProjectContextBuilt?(project: ServerProjectHandle, context: ServerPluginContext): void;
  onProjectContextDisposed?(project: ServerProjectHandle, context: ServerPluginContext): void;
  /** Optional id → display label entries merged into archived-run search matching. */
  runSearchLabels?(project: ServerProjectHandle, context: ServerPluginContext): ReadonlyMap<string, string> | undefined;
}

const SYNC_HOOK_KEYS = [
  'onAppCreated',
  'onServerStop',
  'onProjectStoreOpened',
  'onProjectContextBuilt',
  'onProjectContextDisposed',
  'runSearchLabels',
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
  if (hook.onServerStart !== undefined && typeof hook.onServerStart !== 'function') {
    throw new Error(`Server hooks: '${hook.id}' onServerStart must be a function.`);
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
