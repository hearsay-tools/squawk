/**
 * Workspace-scoped HTTP routes for the bundled hosts feature (`GET|POST /api/v1/hosts`,
 * `GET /api/v1/hosts/projects`, `GET /api/v1/hosts/runs-index`, `GET /api/v1/hosts/runs-search`,
 * `PATCH|DELETE /api/v1/hosts/:id`, spec § Architecture 1, 4, 5 & Decision 5).
 *
 * Every session may read `GET /api/v1/hosts` (`id`, `label` and `state` only),
 * `GET /api/v1/hosts/projects`, `GET /api/v1/hosts/runs-index`, and `GET /api/v1/hosts/runs-search`
 * (never carrying admin-only fields such as `reason` stderr, `sshAlias`, or `port`). Mutations,
 * admin-only host fields, and `~/.ssh/config` alias suggestions require `settingsAdmin`
 * (ADR 0055); mutations answer `409` otherwise.
 */
import {
  createWorkspaceRoutes, jsonZodValidator, paramZodValidator, queryZodValidator,
  type RouteContext, type RouteNext,
} from '@hearsay-tools/squawk/plugin/feature';
import {
  HOST_NOT_CONNECTED_REASON,
  createHostInputSchema,
  hostRouteParamsSchema,
  hostsRunsIndexQuerySchema,
  updateHostInputSchema,
  type HostEntry,
  type HostProjectsEntry,
  type HostSignalsEntry,
  type HostSummary,
  type HostsRunsIndexResponse,
  type ProjectSignalsRecord,
} from '@hearsay-tools/squawk/plugin/contract/hosts';
import {
  changeProjectSignal,
  inFlightDelta,
  workingRoots,
  isZeroProjectSignal,
  projectSignal,
} from '@hearsay-tools/squawk/plugin/contract/project-signal';
import { projectsResponseSchema, type ProjectListEntry } from '@hearsay-tools/squawk/plugin/contract/projects';
import { runsSearchQuerySchema } from '@hearsay-tools/squawk/plugin/contract/runs';
import type { ServerPluginContext, ServerProjectEntry } from '../../core/server-hook-registry.ts';
import type { Home } from '../../home/home.ts';
import { productIdentity } from '../../home/identity.ts';
import { projectAdmissionRefusal } from '../../project-fence.ts';
import { projectPaths } from '../../project-paths.ts';
import { readRunIndexFromDisk } from '../../runs/run-index.ts';
import {
  readResponseTextBounded,
  resolveConnectedHostTunnel,
  type HostAdmissionSupervisor,
} from './admission.ts';
import {
  HostsRegistryError,
  addHost,
  checkHostRevision,
  getHostById,
  hostRevision,
  readHostsRegistry,
  removeHost,
  saveHostProjects,
  updateHost,
} from './registry.ts';
import {
  searchConnectedHosts,
  type HostSearchFetcher,
} from './runs-search.ts';
import { createPackageRoutes } from './package-routes.ts';
import { readSavedHostProjects } from './saved-projects.ts';
import { readSshConfigAliases } from './ssh-config.ts';
import { hostEntryFingerprint, type HostRuntimeSnapshot } from './supervisor.ts';

export const HOST_PROJECTS_FETCH_TIMEOUT_MS = 5_000;
export const HOST_PROJECTS_MAX_RESPONSE_BYTES = 1024 * 1024;

export interface HostRoutesSupervisor extends HostAdmissionSupervisor {
  ensureConnected?(id: string, entry: HostEntry): Promise<HostRuntimeSnapshot | undefined>;
  isRunning?(): boolean;
  reconcile?(): void;
}

export interface HostRoutesRunsIndex {
  getSnapshot(options?: { hostId?: string | undefined }): HostsRunsIndexResponse;
  getSignalsSnapshot?(): { hosts: HostSignalsEntry[]; warning?: string | undefined };
  reconcile?(): void;
}

export interface HostsRouteDeps {
  packageFetch?: (request: Request) => Promise<Response>;
  home: Home;
  capabilities: () => Readonly<Record<string, boolean | undefined>>;
  supervisorManager?: HostRoutesSupervisor | undefined;
  runsIndexManager?: HostRoutesRunsIndex | undefined;
  /** Shared registry reconciler synchronizing both supervisors and index tracking with `<config>/hosts.json`. */
  reconcileHosts?: ((mode: 'read' | 'write') => void) | undefined;
  /** Main server generation id for fallback `GET /api/v1/hosts/runs-index` answers. */
  generation?: string | undefined;
  /** Invoke the main cockpit HTTP app in-process (for local & gateway project reads). */
  fetchApp?: ((request: Request) => Promise<Response>) | undefined;
  /** Main server's project registry and open stores (for local counts in `GET /api/v1/hosts/signals`). */
  projects?: ServerPluginContext['projects'] | undefined;
  /** Prepare legacy local projects before reading run stores (`GET /api/v1/hosts/signals`). */
  ensureProjectsReady?: ServerPluginContext['ensureProjectsReady'] | undefined;
  /** Per-host deadline signal for `GET /api/v1/hosts/projects` gateway reads; defaults to `HOST_PROJECTS_FETCH_TIMEOUT_MS`. */
  hostProjectsDeadline?: ((hostId: string) => AbortSignal) | undefined;
  /** Optional per-host search timeout override (ms) for `GET /api/v1/hosts/runs-search`. */
  hostSearchTimeoutMs?: number | undefined;
  /** Optional connected-host fetcher override for `GET /api/v1/hosts/runs-search` tests. */
  hostSearchFetch?: HostSearchFetcher | undefined;
  /** Optional `~/.ssh/config` path override for tests. */
  sshConfigPath?: string | undefined;
  env?: NodeJS.ProcessEnv | undefined;
}

function remoteHostsAdminRefusal(): { error: string } {
  return {
    error: `Host management is disabled on this remote cockpit. Run \`${productIdentity().command} remote-settings enable\` on the host to allow it.`,
  };
}

function toHostSummary(
  entry: HostEntry,
  isAdmin: boolean,
  runtime?: HostRuntimeSnapshot,
): HostSummary {
  const state = runtime?.state ?? 'unreachable';
  const reason = runtime ? runtime.reason : HOST_NOT_CONNECTED_REASON;
  const base: HostSummary = {
    id: entry.id,
    label: entry.label,
    state,
  };
  if (!isAdmin) return base;
  return {
    ...base,
    revision: hostRevision(entry),
    ...(runtime?.remoteVersion ? { remoteVersion: runtime.remoteVersion } : {}),
    ...(runtime?.state === 'connected' ? { connectedAt: runtime.updatedAt, connectionId: runtime.connectionId } : {}),
    ...(reason !== undefined ? { reason } : {}),
    kind: entry.kind,
    sshAlias: entry.sshAlias,
    ...(entry.installId !== undefined ? { installId: entry.installId } : {}),
    ...(entry.port !== undefined ? { port: entry.port } : {}),
    addedAt: entry.addedAt,
  };
}

function respondRegistryError(c: RouteContext, error: unknown) {
  if (error instanceof HostsRegistryError) {
    if (error.code === 'not_found') return c.json({ error: error.message }, 404);
    if (error.code === 'invalid_input') return c.json({ error: error.message }, 400);
    if (error.code === 'corrupt') {
      return c.json({ error: 'hosts.json could not be parsed; refusing to overwrite it.' }, 409);
    }
    return c.json({ error: error.message }, 409);
  }
  return c.json({ error: error instanceof Error ? error.message : String(error) }, 500);
}

async function readLocalProjects(
  fetchApp: ((request: Request) => Promise<Response>) | undefined,
  signal: AbortSignal,
): Promise<{ projects: ProjectListEntry[]; bootProject: string | null }> {
  if (!fetchApp) return { projects: [], bootProject: null };
  try {
    const res = await fetchApp(new Request('http://127.0.0.1/api/v1/projects', { signal }));
    if (!res.ok) {
      await res.body?.cancel().catch(() => undefined);
      return { projects: [], bootProject: null };
    }
    const parsed = projectsResponseSchema.safeParse(await res.json());
    if (!parsed.success) return { projects: [], bootProject: null };
    return { projects: parsed.data.projects, bootProject: parsed.data.bootProject };
  } catch {
    return { projects: [], bootProject: null };
  }
}

async function fetchRemoteProjectsList(
  hostId: string,
  fetchApp: (request: Request) => Promise<Response>,
  signal: AbortSignal,
): Promise<ProjectListEntry[] | undefined> {
  try {
    const res = await fetchApp(
      new Request(`http://127.0.0.1/api/v1/hosts/${encodeURIComponent(hostId)}/api/v1/projects`, {
        signal,
      }),
    );
    if (!res.ok) {
      await res.body?.cancel().catch(() => undefined);
      return undefined;
    }
    const text = await readResponseTextBounded(res, HOST_PROJECTS_MAX_RESPONSE_BYTES);
    if (text === undefined) return undefined;
    const parsed = projectsResponseSchema.safeParse(JSON.parse(text));
    return parsed.success ? parsed.data.projects : undefined;
  } catch {
    return undefined;
  }
}

/** The host's state and, when it is connected and answered, its live project list; else `null`. */
async function readRemoteHostProjects(
  entry: HostEntry,
  deps: {
    supervisorManager?: HostRoutesSupervisor | undefined;
    fetchApp?: ((request: Request) => Promise<Response>) | undefined;
    deadline: (hostId: string) => AbortSignal;
    requestSignal: AbortSignal;
    save: (projects: ProjectListEntry[]) => void;
  },
): Promise<HostProjectsEntry> {
  const admitted = resolveConnectedHostTunnel(entry, deps.supervisorManager);
  if (!admitted.ok || !deps.fetchApp) {
    const state = admitted.ok ? 'connected' : admitted.state;
    const previousState = state === 'connecting' ? deps.supervisorManager?.getState(entry.id)?.previousState : undefined;
    return {
      id: entry.id,
      label: entry.label,
      state,
      ...(previousState !== undefined ? { previousState } : {}),
      projects: null,
    };
  }
  const signal = AbortSignal.any([deps.requestSignal, deps.deadline(entry.id)]);
  const projects = await fetchRemoteProjectsList(entry.id, deps.fetchApp, signal);
  if (projects !== undefined) {
    deps.save(projects);
    return { id: entry.id, label: entry.label, state: 'connected', projects };
  }
  const latest = deps.supervisorManager?.getState(entry.id);
  const latestState = latest?.state ?? 'connected';
  const previousState = latestState === 'connecting' ? latest?.previousState : undefined;
  return {
    id: entry.id,
    label: entry.label,
    state: latestState,
    ...(previousState !== undefined ? { previousState } : {}),
    projects: null,
  };
}

/**
 * Save each host's list when it arrives, so a slow host does not hold back the others. A read that
 * started before the last saved one of its host saves nothing: its list can be older.
 */
function hostProjectsSaver(home: Home): (entry: HostEntry) => (projects: ProjectListEntry[]) => void {
  let started = 0;
  const lastSaved = new Map<string, number>();
  return (entry) => {
    const read = ++started;
    return (projects) => {
      if (read < (lastSaved.get(entry.id) ?? 0)) return;
      lastSaved.set(entry.id, read);
      saveHostProjects(home, [{ entry, projects }]);
    };
  };
}

/**
 * Turn the settled per-host reads into the response, with the saved list of each host that is not
 * connected or did not answer. `reads[i]` is the read of `entries[i]`. Membership is rechecked
 * once here, so a host removed or replaced (changed sshAlias, port, or addedAt) during the call is
 * omitted.
 */
function settleHostProjects(home: Home, entries: readonly HostEntry[], reads: readonly HostProjectsEntry[]): HostProjectsEntry[] {
  const current = readHostsRegistry(home).hosts;
  const saved = readSavedHostProjects(home, current);
  const currentById = new Map(current.map((entry) => [entry.id, entry]));
  return reads.flatMap((read, index) => {
    const host = currentById.get(read.id);
    if (!host || hostEntryFingerprint(host) !== hostEntryFingerprint(entries[index]!)) return [];
    const list = saved.get(read.id);
    if (read.state !== 'connected') return [{ ...read, projects: list ?? [] }];
    return [read.projects === null && list ? { ...read, projects: list, projectsSaved: true as const } : read];
  });
}

function fallbackHostsRunsIndexSnapshot(
  home: Home,
  supervisorManager: HostRoutesSupervisor | undefined,
  generation: string,
  hostId?: string,
): HostsRunsIndexResponse {
  const loaded = readHostsRegistry(home);
  const filtered = hostId !== undefined ? loaded.hosts.filter((entry) => entry.id === hostId) : loaded.hosts;
  return {
    runs: [],
    hosts: filtered.map((entry) => ({
      id: entry.id,
      label: entry.label,
      state: supervisorManager?.getState(entry.id)?.state ?? 'unreachable',
      stale: true,
      loaded: false,
      truncated: [],
      referenceStatuses: {},
    })),
    generation,
    eventSeq: 0,
    ...(loaded.httpWarning !== undefined ? { warning: loaded.httpWarning } : {}),
  };
}

type LocalProjectSignalResult =
  | { status: 'ok'; inFlight: number; signal?: ReturnType<typeof projectSignal> | undefined }
  | { status: 'unreadable' };

function readSingleLocalProjectSignal(
  project: ServerProjectEntry,
  projects: ServerPluginContext['projects'],
  bootId: string | null,
): LocalProjectSignalResult {
  if (project.status === 'missing') return { status: 'ok', inFlight: 0 };
  const dataDir = projectPaths(project.root).write;
  if (projectAdmissionRefusal(dataDir)) return { status: 'unreadable' };
  const owned = projects.boot && bootId !== null && project.id === bootId
    ? projects.boot
    : projects.peek(project.id);
  try {
    const result = owned
      ? owned.store.queries.listRunSummaries({ archivedWindow: 0 })
      : readRunIndexFromDisk(dataDir, { archivedWindow: 0 });
    if ('unreadable' in result && result.unreadable) return { status: 'unreadable' };
    const signal = projectSignal(result.runs);
    return { status: 'ok', inFlight: workingRoots(result.runs).length, signal: isZeroProjectSignal(signal) ? undefined : signal };
  } catch {
    return { status: 'unreadable' };
  }
}

async function readLocalProjectSignals(
  projects: ServerPluginContext['projects'] | undefined,
  ensureProjectsReady: ServerPluginContext['ensureProjectsReady'] | undefined,
): Promise<{ known: boolean; inFlight?: number; signals: ProjectSignalsRecord }> {
  if (!projects) return { known: false, signals: {} };
  let listed: readonly ServerProjectEntry[];
  try {
    listed = await projects.list();
  } catch {
    return { known: false, signals: {} };
  }
  const ready = ensureProjectsReady
    ? await ensureProjectsReady(listed).catch(() => listed)
    : listed;
  const resolvedBoot = projects.boot
    ? await projects.resolveId('default').catch(() => undefined)
    : undefined;
  const bootId = resolvedBoot && 'id' in resolvedBoot ? resolvedBoot.id : null;
  const signals: ProjectSignalsRecord = {};
  let inFlight = 0;
  for (const project of ready) {
    const result = readSingleLocalProjectSignal(project, projects, bootId);
    if (result.status === 'unreadable') return { known: false, signals: {} };
    inFlight += result.inFlight;
    if (result.signal) signals[project.id] = result.signal;
  }
  return { known: true, signals, inFlight };
}

function deriveHostsSignalsFromSnapshot(
  snapshot: HostsRunsIndexResponse,
): { hosts: HostSignalsEntry[]; warning?: string | undefined } {
  const byHost = new Map<string, ProjectSignalsRecord>();
  const counts = new Map<string, number>();
  for (const run of snapshot.runs) {
    counts.set(run.hostId, (counts.get(run.hostId) ?? 0) + inFlightDelta(undefined, run));
    const hostMap = byHost.get(run.hostId) ?? {};
    const signal = changeProjectSignal(hostMap[run.projectId], undefined, run, () => []);
    if (!signal) continue;
    hostMap[run.projectId] = signal;
    byHost.set(run.hostId, hostMap);
  }
  const hosts: HostSignalsEntry[] = snapshot.hosts.map((host) => {
    const known = host.state === 'connected' && host.loaded && !host.stale;
    return {
      id: host.id,
      state: host.state,
      known,
      ...(known ? { inFlight: counts.get(host.id) ?? 0 } : {}),
      signals: known ? (byHost.get(host.id) ?? {}) : {},
    };
  });
  return {
    hosts,
    ...(snapshot.warning !== undefined ? { warning: snapshot.warning } : {}),
  };
}

function fallbackHostsSignalsSnapshot(
  home: Home,
  supervisorManager: HostRoutesSupervisor | undefined,
): { hosts: HostSignalsEntry[]; warning?: string | undefined } {
  const loaded = readHostsRegistry(home);
  return {
    hosts: loaded.hosts.map((entry) => ({
      id: entry.id,
      state: supervisorManager?.getState(entry.id)?.state ?? 'unreachable',
      known: false,
      signals: {},
    })),
    ...(loaded.httpWarning !== undefined ? { warning: loaded.httpWarning } : {}),
  };
}

/** Build the workspace-scoped Hono sub-app mounted under `/api/v1`. */
export function createHostsRoutes(deps: HostsRouteDeps) {
  const {
    home,
    capabilities,
    supervisorManager,
    runsIndexManager,
    reconcileHosts,
    generation = 'fallback',
    fetchApp,
    projects,
    ensureProjectsReady,
    hostProjectsDeadline,
    hostSearchTimeoutMs,
    hostSearchFetch,
    sshConfigPath,
    env,
  } = deps;
  const hasSettingsAdmin = () => Boolean(capabilities().settingsAdmin);
  const projectsDeadline = hostProjectsDeadline ?? (() => AbortSignal.timeout(HOST_PROJECTS_FETCH_TIMEOUT_MS));
  const startHostRead = hostProjectsSaver(home);
  const syncHosts = (mode: 'read' | 'write') => {
    if (mode === 'read' && !supervisorManager?.isRunning?.()) return;
    if (reconcileHosts) {
      reconcileHosts(mode);
      return;
    }
    supervisorManager?.reconcile?.();
    runsIndexManager?.reconcile?.();
  };

  const requireSettingsAdmin = async (c: RouteContext, next: RouteNext) => {
    if (!hasSettingsAdmin()) return c.json(remoteHostsAdminRefusal(), 409);
    return next();
  };

  return createWorkspaceRoutes()
    .route('/', createPackageRoutes(deps, productIdentity().command))
    .get('/hosts', (c) => {
      syncHosts('read');
      const isAdmin = hasSettingsAdmin();
      const loaded = readHostsRegistry(home);
      const hosts = loaded.hosts.map((entry) =>
        toHostSummary(entry, isAdmin, supervisorManager?.getState(entry.id)),
      );
      return c.json(
        {
          hosts,
          ...(loaded.httpWarning !== undefined ? { warning: loaded.httpWarning } : {}),
          ...(isAdmin ? { sshSuggestions: readSshConfigAliases({ env, path: sshConfigPath }) } : {}),
        },
        200,
      );
    })
    .get('/hosts/projects', async (c) => {
      syncHosts('read');
      const loaded = readHostsRegistry(home);
      const [local, rawHosts] = await Promise.all([
        readLocalProjects(fetchApp, c.req.raw.signal),
        Promise.all(
          loaded.hosts.map((entry) =>
            readRemoteHostProjects(entry, {
              supervisorManager,
              fetchApp,
              deadline: projectsDeadline,
              requestSignal: c.req.raw.signal,
              save: startHostRead(entry),
            }),
          ),
        ),
      ]);
      const hosts = rawHosts.length === 0 ? [] : settleHostProjects(home, loaded.hosts, rawHosts);
      return c.json(
        {
          local,
          hosts,
          ...(loaded.httpWarning !== undefined ? { warning: loaded.httpWarning } : {}),
        },
        200,
      );
    })
    .get('/hosts/signals', async (c) => {
      syncHosts('read');
      const local = await readLocalProjectSignals(projects, ensureProjectsReady);
      const remote = runsIndexManager
        ? runsIndexManager.getSignalsSnapshot
          ? runsIndexManager.getSignalsSnapshot()
          : deriveHostsSignalsFromSnapshot(runsIndexManager.getSnapshot())
        : fallbackHostsSignalsSnapshot(home, supervisorManager);
      return c.json(
        {
          local,
          hosts: remote.hosts,
          ...(remote.warning !== undefined ? { warning: remote.warning } : {}),
        },
        200,
      );
    })
    .get('/hosts/runs-index', queryZodValidator(hostsRunsIndexQuerySchema), (c) => {
      syncHosts('read');
      const { hostId } = c.req.valid('query');
      const snapshot = runsIndexManager
        ? runsIndexManager.getSnapshot(hostId !== undefined ? { hostId } : undefined)
        : fallbackHostsRunsIndexSnapshot(home, supervisorManager, generation, hostId);
      return c.json(snapshot, 200);
    })
    .get('/hosts/runs-search', queryZodValidator(runsSearchQuerySchema), async (c) => {
      syncHosts('read');
      const query = c.req.valid('query');
      const result = await searchConnectedHosts(query, {
        home,
        supervisorManager,
        requestSignal: c.req.raw.signal,
        timeoutMs: hostSearchTimeoutMs,
        fetchHost: hostSearchFetch,
      });
      return c.json(result, 200);
    })
    .post('/hosts', requireSettingsAdmin, jsonZodValidator(createHostInputSchema), (c) => {
      const body = c.req.valid('json');
      try {
        const created = addHost(home, {
          sshAlias: body.sshAlias,
          id: body.id,
          label: body.label,
          port: body.port,
        });
        syncHosts('write');
        return c.json({ host: toHostSummary(created, true, supervisorManager?.getState(created.id)) }, 201);
      } catch (error) {
        return respondRegistryError(c, error);
      }
    })
    .post('/hosts/:id/retry', requireSettingsAdmin, paramZodValidator(hostRouteParamsSchema), async (c) => {
      const { id } = c.req.valid('param');
      try {
        const { host, httpWarning } = getHostById(home, id);
        if (httpWarning) return c.json({ error: httpWarning }, 409);
        if (!host) return c.json({ error: 'Host not found.' }, 404);
        checkHostRevision(host, c.req.header('If-Match'));
        if (!supervisorManager?.ensureConnected) return c.json({ error: 'Host connections unavailable.' }, 409);
        const runtime = await supervisorManager.ensureConnected(id, host);
        if (!hasSettingsAdmin()) return c.json(remoteHostsAdminRefusal(), 409);
        const current = getHostById(home, id).host;
        if (!current || hostEntryFingerprint(current) !== hostEntryFingerprint(host)) {
          return c.json({ error: 'The saved connection changed.' }, 409);
        }
        return c.json({ host: toHostSummary(current, true, runtime) }, 200);
      } catch (error) {
        return respondRegistryError(c, error);
      }
    })
    .patch(
      '/hosts/:id',
      requireSettingsAdmin,
      paramZodValidator(hostRouteParamsSchema),
      jsonZodValidator(updateHostInputSchema),
      (c) => {
        const { id } = c.req.valid('param');
        const body = c.req.valid('json');
        try {
          const updated = updateHost(home, id, {
            label: body.label,
            sshAlias: body.sshAlias,
            port: body.port,
          }, c.req.header('If-Match'));
          syncHosts('write');
          return c.json({ host: toHostSummary(updated, true, supervisorManager?.getState(updated.id)) }, 200);
        } catch (error) {
          return respondRegistryError(c, error);
        }
      },
    )
    .delete('/hosts/:id', requireSettingsAdmin, paramZodValidator(hostRouteParamsSchema), (c) => {
      const { id } = c.req.valid('param');
      try {
        const removed = removeHost(home, id, c.req.header('If-Match'));
        syncHosts('write');
        return c.json({ removed: true as const, id: removed.id }, 200);
      } catch (error) {
        return respondRegistryError(c, error);
      }
    });
}
