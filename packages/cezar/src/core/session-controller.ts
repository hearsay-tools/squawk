import { Hono, type Env, type MiddlewareHandler, type Schema } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import type { DelegationState } from '@open-mercato/cezar-contract';
import type { SpawnGrant } from '@open-mercato/cezar-contract/spawn-grant';
import type { Home } from '../home/home.ts';
import type { RunStore } from '../runs/store.ts';
import { DEFAULT_GRANTS } from '../runs/task-rights.ts';
import type { RunManager } from '../workflows/run.ts';
import type { TaskCleanupFactory, TaskCleanupManager, TaskCleanupPort } from '../workspaces/task-cleanup.ts';
import { delegationFailure } from './delegation-error.ts';
import { runPluginSeam } from './registry.ts';
import { CredentialRegistry, type Caller } from './session-credentials.ts';
import { isLoopbackSessionHost, SESSION_BEARER_TOKEN_RE } from './session-http.ts';
import { registeredSessionRoutes, sessionRoutesSealed, type SessionRouteDefinition, type SessionRouteEnv, type SessionRouteHost } from './session-route-registry.ts';
import { startSessionTransport, type SessionTransport } from './session-transport.ts';
import { isTaskActorRouteAllowed, taskActorFromCaller, type TaskSessionActor } from './task-actor-policy.ts';
import { resolveRootSpawnGrant } from './task-grants-config.ts';

export type SessionRunManager = TaskCleanupManager & Pick<RunManager,
  | 'setLaunchSession'
  | 'acknowledgeInbox'
  | 'activeWaitTurnId'
  | 'answerPendingQuestion'
  | 'canClaimInboxInput'
  | 'cancelPeerWait'
  | 'cancelWorkerWait'
  | 'continueRun'
  | 'deliverConversationInput'
  | 'dismissCard'
  | 'enqueueOwnedRun'
  | 'finishBlockedReason'
  | 'isActive'
  | 'providerOwnsInboxInput'
  | 'reconcileTaskWaits'
  | 'registerPeerWait'
  | 'registerRequestWait'
  | 'registerTaskWait'
  | 'releaseInbox'
  | 'reserveInboxInputs'
  | 'runnerSkills'
  | 'selectDelegationExecutionSettings'
  | 'setWorkerWorkspaces'
  | 'settleOrphanedWorkerExecution'
  | 'steerWorker'
  | 'submitCard'
>;

export interface SessionProject {
  readonly home: Home;
  readonly id: string;
  readonly root: string;
  readonly dataDir: string;
  readonly store: RunStore;
  readonly manager: SessionRunManager;
}

export type SessionAdmissionFn = (
  dataDir: string,
  operation: () => Promise<void>,
  onRefused: (error: Error) => Response,
) => Promise<Response | void>;

export interface TaskActorRouteEnv {
  Variables: {
    actor: TaskSessionActor;
    caller: Caller;
    sessionProject: SessionProject;
    sessionCleanup: TaskCleanupPort | undefined;
  };
}

export type TaskActorRoutesBuilder = (controller: CoreSessionController) => Hono<TaskActorRouteEnv>;

export interface CoreSessionControllerOptions {
  /** Factory for per-project `TaskCleanup` instances (`taskCleanups()`). */
  cleanup?: TaskCleanupFactory | undefined;
  /** Optional project admission fence (`withProjectAdmission` from shell). */
  withAdmission?: SessionAdmissionFn | undefined;
  /** Builds the task-actor `/runs*` router mounted on `/api/v1` and `/api/v1/p/:projectId`. */
  buildTaskRoutes?: TaskActorRoutesBuilder | undefined;
  /** Optional override for feature session routes (defaults to registered `SessionRouteDefinition`s when sealed). */
  sessionRoutes?: readonly SessionRouteDefinition[] | undefined;
  /** Optional host discovery source exposed to session routes that validate model pins. */
  discovery?: ReturnType<NonNullable<SessionRouteHost['discovery']>> | undefined;
  /** Initial URL prefix advertised to sessions via `HSQ_DELEGATION_URL` (default `/api/v1`). */
  sessionUrlPrefix?: string | undefined;
}

export function defaultRootDelegation(repoRoot?: string, workflowSpawnGrant?: SpawnGrant): DelegationState {
  const spawnGrant = resolveRootSpawnGrant(repoRoot, workflowSpawnGrant);
  return {
    role: 'root',
    permissions: [...DEFAULT_GRANTS.root.operate],
    ...(spawnGrant ? { spawnGrant } : {}),
    receipts: [],
  };
}

/** Bind one project's manager to a loopback session URL and credential registry. */
export function attachLaunchSession(
  project: Pick<SessionProject, 'id' | 'store' | 'manager'> & Partial<Pick<SessionProject, 'root'>>,
  url: string,
  credentials: CredentialRegistry,
): () => void {
  return project.manager.setLaunchSession({
    projectId: project.id,
    session: {
      url,
      issueCredential: (projectId, runId, generation) => credentials.issue(projectId, runId, generation),
      revokeCredential: (runId, generation) => credentials.revoke(runId, generation),
      registerSessionSecret: token => project.store.redaction.registerSessionSecret(token),
    },
    ensureRootDelegation: runId => {
      const run = project.store.getRun(runId);
      if (!run?.delegation) {
        project.store.commitDelegation([{ id: runId, delegation: defaultRootDelegation(project.root, run?.workflowDef?.spawnGrant) }]);
      }
    },
  });
}

function hasLoopbackSessionHeaders(host: string | undefined, origin: string | undefined, reqUrl: string, secFetchSite: string | undefined): boolean {
  let originOk = origin === undefined;
  try {
    if (origin !== undefined) {
      originOk = new URL(origin).origin === new URL(reqUrl).origin && new URL(origin).host === host;
    }
  } catch {
    originOk = false;
  }
  return isLoopbackSessionHost(host) && originOk && secFetchSite !== 'cross-site';
}

function bearerTokenFromHeader(authorization: string | undefined): string | undefined {
  const match = authorization?.match(/^Bearer ([A-Za-z0-9_-]+)$/);
  return match && SESSION_BEARER_TOKEN_RE.test(match[1]!) ? match[1]! : undefined;
}

function normalizePrefix(prefix: string): string {
  const trimmed = prefix.trim();
  return trimmed.length > 1 && trimmed.endsWith('/') ? trimmed.slice(0, -1) : trimmed;
}

interface AttachedProject {
  project: SessionProject;
  cleanup?: TaskCleanupPort | undefined;
  detach(): void;
}

/**
 * Core loopback session controller (spec 2026-12-03-task-actors Decision 1, ADR 0046).
 *
 * Owns one private `127.0.0.1:0` `SessionTransport` and `CredentialRegistry`, mounts the
 * task-actor `/runs*` route family with a default-deny allowlist under `/api/v1` and
 * `/api/v1/p/:projectId`, and stays open for feature route mounts (`/api/v1/delegation` in S1–S4;
 * `/api/v1/conversations` in S5). Works identically in cockpit (`hsq serve`) and headless
 * (`hsq run`) processes without exposing any route on hosted listeners.
 */
export class CoreSessionController {
  readonly credentials = new CredentialRegistry();
  private transport?: SessionTransport | undefined;
  private readonly cleanupFactory?: TaskCleanupFactory | undefined;
  private readonly withAdmission?: SessionAdmissionFn | undefined;
  private readonly discovery?: ReturnType<NonNullable<SessionRouteHost['discovery']>> | undefined;
  private readonly projects = new Map<string, AttachedProject>();
  private readonly serialQueues = new Map<string, Promise<unknown>>();
  private readonly externalPrefixes = new Set<string>();
  private readonly mountedSessionRoutes: Array<{ url: string; unmount(): void }> = [];
  private mountedUnscoped?: { url: string; unmount(): void } | undefined;
  private mountedScoped?: { url: string; unmount(): void } | undefined;
  private sessionUrlPrefix: string;
  private closed = false;
  private warned = false;

  constructor(options: CoreSessionControllerOptions = {}) {
    this.cleanupFactory = options.cleanup;
    this.withAdmission = options.withAdmission;
    this.discovery = options.discovery;
    this.sessionUrlPrefix = normalizePrefix(options.sessionUrlPrefix ?? '/api/v1');
  }

  static async start(options: CoreSessionControllerOptions = {}): Promise<CoreSessionController> {
    const controller = new CoreSessionController(options);
    try {
      controller.transport = await startSessionTransport();
      const routes = options.sessionRoutes ?? (sessionRoutesSealed() ? registeredSessionRoutes() : []);
      if (routes.length > 0) controller.mountSessionRoutes(routes);
      if (options.buildTaskRoutes) controller.mountTaskRoutes(options.buildTaskRoutes);
    } catch {
      await controller.close().catch(() => {});
      controller.unavailable();
    }
    return controller;
  }

  get origin(): string | undefined { return this.transport?.origin; }

  /** Full URL for `/api/v1` on the loopback listener, or undefined if unavailable/closed. */
  get url(): string | undefined { return this.transport?.urlFor('/api/v1'); }

  /** Full URL for any mounted prefix on the loopback listener. */
  urlFor(prefix: string): string | undefined { return this.transport?.urlFor(prefix); }

  /** Full URL advertised via `HSQ_DELEGATION_URL` to launched agent sessions. */
  get sessionUrl(): string | undefined { return this.transport?.urlFor(this.sessionUrlPrefix); }

  /** Override the advertised session URL prefix (used in S1–S4 when `/api/v1/delegation` shares this transport). */
  setSessionUrlPrefix(prefix: string): void {
    this.sessionUrlPrefix = normalizePrefix(prefix);
  }

  /** Dispatch a synthetic request directly through the loopback transport (for unit tests). */
  fetch(request: Request): Response | Promise<Response> {
    if (!this.transport) throw new Error('Session transport is unavailable');
    return this.transport.fetch(request);
  }

  /** Serialize async operations sharing `key` (for example per-worker cleanup attempts). */
  serialized<T>(key: string, operation: () => Promise<T>): Promise<T> {
    const prior = this.serialQueues.get(key) ?? Promise.resolve();
    const next = prior.catch(() => undefined).then(operation);
    const tracked = next.catch(() => undefined).finally(() => { if (this.serialQueues.get(key) === tracked) this.serialQueues.delete(key); });
    this.serialQueues.set(key, tracked);
    return next;
  }

  /** Mount a feature router on the shared loopback transport (e.g. `/api/v1/delegation` or `/api/v1/conversations`). */
  mount<E extends Env, S extends Schema, BasePath extends string>(
    prefix: string,
    routes: Hono<E, S, BasePath>,
  ): { url: string; unmount(): void } | undefined {
    if (this.closed || !this.transport) return undefined;
    const normalized = normalizePrefix(prefix);
    this.externalPrefixes.add(normalized);
    const handle = this.transport.mount(normalized, routes);
    return {
      url: handle.url,
      unmount: () => {
        this.externalPrefixes.delete(normalized);
        handle.unmount();
      },
    };
  }

  /** Mount registered loopback-only feature session route groups behind core auth and admission. */
  mountSessionRoutes(definitions: readonly SessionRouteDefinition[]): void {
    if (this.closed || !this.transport) return;
    for (const handle of this.mountedSessionRoutes.splice(0)) handle.unmount();
    const host: SessionRouteHost = {
      projectFor: projectId => this.projectFor(projectId),
      serialized: (key, operation) => this.serialized(key, operation),
      discovery: () => this.discovery,
    };
    for (const definition of definitions) {
      const handle = runPluginSeam('Session route', definition.id, () => {
        const featureRoutes = definition.createRoutes(host);
        const app = new Hono<SessionRouteEnv>()
          .onError((error, c) => {
            const failure = delegationFailure(error);
            return c.json(failure.body, failure.status);
          })
          .use('*', this.authenticateFeatureSession())
          .use('*', bodyLimit({
            maxSize: 1_048_576,
            onError: c => c.json({ code: 'invalid_input' as const, error: 'Delegation request too large' }, 400),
          }));
        app.route('/', featureRoutes);
        return this.mount(definition.prefix, app);
      }, undefined);
      if (handle) this.mountedSessionRoutes.push(handle);
    }
  }

  private resolveSessionContext(
    c: Parameters<MiddlewareHandler>[0],
    extraCheck?: (caller: Caller) => Response | undefined,
  ): { caller: Caller; entry: AttachedProject } | { response: Response } {
    if (!hasLoopbackSessionHeaders(c.req.header('host'), c.req.header('origin'), c.req.url, c.req.header('sec-fetch-site'))) {
      return { response: c.json({ code: 'denied_scope' as const, error: 'Worker scope denied' }, 403) };
    }
    const token = bearerTokenFromHeader(c.req.header('authorization'));
    const caller = token ? this.credentials.authenticate(token) : undefined;
    if (!caller) {
      return { response: c.json({ code: 'unauthenticated' as const, error: 'Delegation authentication required' }, 401) };
    }
    const denied = extraCheck?.(caller);
    if (denied) return { response: denied };
    const entry = this.projects.get(caller.projectId);
    if (!entry) {
      return { response: c.json({ code: 'denied_scope' as const, error: 'Worker scope denied' }, 403) };
    }
    return { caller, entry };
  }

  private runWithAdmission(
    c: Parameters<MiddlewareHandler>[0],
    dataDir: string,
    next: () => Promise<void>,
  ): Promise<Response | void> {
    if (!this.withAdmission) return next();
    return this.withAdmission(
      dataDir,
      next,
      error => c.json({ code: 'incompatible_state' as const, error: error.message }, 409),
    );
  }

  private authenticateFeatureSession(): MiddlewareHandler<SessionRouteEnv> {
    return async (c, next) => {
      const auth = this.resolveSessionContext(c);
      if ('response' in auth) return auth.response;
      c.set('caller', auth.caller);
      c.set('sessionProject', auth.entry.project);
      return this.runWithAdmission(c, auth.entry.project.dataDir, next);
    };
  }

  /** Mount the task-actor `/runs*` router under `/api/v1` and `/api/v1/p/:projectId`. */
  mountTaskRoutes(buildRoutes: TaskActorRoutesBuilder): void {
    if (this.closed || !this.transport) return;
    this.mountedUnscoped?.unmount();
    this.mountedScoped?.unmount();
    const wrap = (scoped: boolean) => {
      const app = new Hono<TaskActorRouteEnv>()
        .onError((error, c) => {
          const failure = delegationFailure(error);
          return c.json(failure.body, failure.status);
        })
        .use('*', this.authenticateTaskSession(scoped))
        .use('*', bodyLimit({
          maxSize: 1_048_576,
          onError: c => c.json({ code: 'invalid_input' as const, error: 'Delegation request too large' }, 400),
        }));
      app.route('/', buildRoutes(this));
      // Explicit fallback so unmatched routes inside the allowlist shape still fail closed with 403.
      app.all('*', c => c.json({ code: 'denied_scope' as const, error: 'Worker scope denied' }, 403));
      return app;
    };
    this.mountedScoped = this.transport.mount('/api/v1/p/:projectId', wrap(true));
    this.mountedUnscoped = this.transport.mount('/api/v1', wrap(false));
  }

  private matchesExternalPrefix(path: string): boolean {
    for (const prefix of this.externalPrefixes) {
      if (path === prefix || path.startsWith(`${prefix}/`)) return true;
    }
    return false;
  }

  private authenticateTaskSession(scoped: boolean): MiddlewareHandler<TaskActorRouteEnv> {
    return async (c, next) => {
      // Unmatched paths under an external feature prefix (e.g. `/api/v1/delegation/*`) must not
      // fall through into `/api/v1`'s task-actor catch-all 403.
      if (!scoped && this.matchesExternalPrefix(c.req.path)) return c.notFound();
      const auth = this.resolveSessionContext(c, caller => {
        if (scoped && c.req.param('projectId') !== caller.projectId) {
          return c.json({ code: 'denied_scope' as const, error: 'Worker scope denied' }, 403);
        }
        if (!isTaskActorRouteAllowed(c.req.method, c.req.path)) {
          return c.json({ code: 'denied_scope' as const, error: 'Worker scope denied' }, 403);
        }
        return undefined;
      });
      if ('response' in auth) return auth.response;
      c.set('caller', auth.caller);
      c.set('actor', taskActorFromCaller(auth.caller));
      c.set('sessionProject', auth.entry.project);
      c.set('sessionCleanup', auth.entry.cleanup);
      return this.runWithAdmission(c, auth.entry.project.dataDir, next);
    };
  }

  /** Look up an attached project by ID. */
  projectFor(projectId: string): SessionProject | undefined {
    return this.projects.get(projectId)?.project;
  }

  /** Look up an attached project's `TaskCleanupPort` by ID. */
  cleanupFor(projectId: string): TaskCleanupPort | undefined {
    return this.projects.get(projectId)?.cleanup;
  }

  /** Look up an authenticated caller's project `dataDir`. */
  projectDataDir(caller: Caller): string | undefined {
    return this.projects.get(caller.projectId)?.project.dataDir;
  }

  /** Arm persisted destroy retries for `projectId` after manager recovery finishes. */
  armDestroyRetries(projectId: string): void {
    this.projects.get(projectId)?.cleanup?.armAfterRecovery();
  }

  /** Attach a project to the core session controller: installs `TaskCleanup` and session credentials on its manager. */
  attachProject(project: SessionProject, options: { installLaunchSession?: boolean } = {}): () => void {
    if (this.closed) return () => {};
    this.projects.get(project.id)?.detach();
    let active = true;
    const isAttached = () => active && this.projects.get(project.id)?.project === project;
    const cleanup = this.cleanupFactory?.(
      { home: project.home, id: project.id, root: project.root, store: project.store, manager: project.manager },
      isAttached,
      (key, op) => this.serialized(key, op),
    );
    let clearSession: () => void = () => {};
    try {
      const url = options.installLaunchSession === false ? undefined : this.sessionUrl;
      if (url) clearSession = attachLaunchSession(project, url, this.credentials);
    } catch (error) {
      cleanup?.detach();
      throw error;
    }
    const detach = () => {
      if (!active) return;
      active = false;
      clearSession();
      cleanup?.detach();
      this.credentials.revokeProject(project.id);
      if (this.projects.get(project.id)?.detach === detach) this.projects.delete(project.id);
    };
    this.projects.set(project.id, { project, cleanup, detach });
    return detach;
  }

  private unavailable(): void {
    if (!this.warned) {
      this.warned = true;
      console.warn('Core session controller unavailable; ordinary runs remain enabled.');
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    for (const { detach } of [...this.projects.values()]) detach();
    this.credentials.close();
    this.mountedUnscoped?.unmount();
    this.mountedUnscoped = undefined;
    this.mountedScoped?.unmount();
    this.mountedScoped = undefined;
    for (const handle of this.mountedSessionRoutes.splice(0)) handle.unmount();
    this.externalPrefixes.clear();
    const transport = this.transport;
    this.transport = undefined;
    await transport?.close();
  }
}
