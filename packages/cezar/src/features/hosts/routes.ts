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
import { Hono, type Context, type Next } from 'hono';
import {
  HOST_NOT_CONNECTED_REASON,
  createHostInputSchema,
  hostRouteParamsSchema,
  hostsRunsIndexQuerySchema,
  updateHostInputSchema,
  type HostEntry,
  type HostProjectsEntry,
  type HostSummary,
  type HostsRunsIndexResponse,
} from '@open-mercato/cezar-contract/hosts';
import { projectsResponseSchema, type ProjectListEntry } from '@open-mercato/cezar-contract/projects';
import { runsSearchQuerySchema } from '@open-mercato/cezar-contract/runs';
import type { Home } from '../../home/home.ts';
import { productIdentity } from '../../home/identity.ts';
import { jsonZodValidator, paramZodValidator, queryZodValidator } from '../../server/validators.ts';
import {
  readResponseTextBounded,
  resolveConnectedHostTunnel,
  type HostAdmissionSupervisor,
} from './admission.ts';
import {
  HostsRegistryError,
  addHost,
  readHostsRegistry,
  removeHost,
  updateHost,
} from './registry.ts';
import {
  searchConnectedHosts,
  type HostSearchFetcher,
} from './runs-search.ts';
import { readSshConfigAliases } from './ssh-config.ts';
import { hostEntryFingerprint, type HostRuntimeSnapshot } from './supervisor.ts';

export const HOST_PROJECTS_FETCH_TIMEOUT_MS = 5_000;
export const HOST_PROJECTS_MAX_RESPONSE_BYTES = 1024 * 1024;

export interface HostRoutesSupervisor extends HostAdmissionSupervisor {
  isRunning?(): boolean;
  reconcile?(): void;
}

export interface HostRoutesRunsIndex {
  getSnapshot(options?: { hostId?: string | undefined }): HostsRunsIndexResponse;
  reconcile?(): void;
}

export interface HostsRouteDeps {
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
    ...(reason !== undefined ? { reason } : {}),
    kind: entry.kind,
    sshAlias: entry.sshAlias,
    ...(entry.installId !== undefined ? { installId: entry.installId } : {}),
    ...(entry.port !== undefined ? { port: entry.port } : {}),
    addedAt: entry.addedAt,
  };
}

function respondRegistryError(c: Context, error: unknown) {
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

async function readRemoteHostProjects(
  entry: HostEntry,
  deps: {
    supervisorManager?: HostRoutesSupervisor | undefined;
    fetchApp?: ((request: Request) => Promise<Response>) | undefined;
    deadline: (hostId: string) => AbortSignal;
    requestSignal: AbortSignal;
  },
): Promise<HostProjectsEntry> {
  const admitted = resolveConnectedHostTunnel(entry, deps.supervisorManager);
  if (!admitted.ok || !deps.fetchApp) {
    const state = admitted.ok ? 'connected' : admitted.state;
    return { id: entry.id, label: entry.label, state, projects: state === 'connected' ? null : [] };
  }
  const signal = AbortSignal.any([deps.requestSignal, deps.deadline(entry.id)]);
  const projects = await fetchRemoteProjectsList(entry.id, deps.fetchApp, signal);
  if (projects !== undefined) {
    return { id: entry.id, label: entry.label, state: 'connected', projects };
  }
  const latestState = deps.supervisorManager?.getState(entry.id)?.state ?? 'connected';
  return { id: entry.id, label: entry.label, state: latestState, projects: null };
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
    hostProjectsDeadline,
    hostSearchTimeoutMs,
    hostSearchFetch,
    sshConfigPath,
    env,
  } = deps;
  const hasSettingsAdmin = () => Boolean(capabilities().settingsAdmin);
  const projectsDeadline = hostProjectsDeadline ?? (() => AbortSignal.timeout(HOST_PROJECTS_FETCH_TIMEOUT_MS));
  const syncHosts = (mode: 'read' | 'write') => {
    if (mode === 'read' && !supervisorManager?.isRunning?.()) return;
    if (reconcileHosts) {
      reconcileHosts(mode);
      return;
    }
    supervisorManager?.reconcile?.();
    runsIndexManager?.reconcile?.();
  };

  const requireSettingsAdmin = async (c: Context, next: Next) => {
    if (!hasSettingsAdmin()) return c.json(remoteHostsAdminRefusal(), 409);
    return next();
  };

  return new Hono()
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
            }),
          ),
        ),
      ]);
      // Recheck membership once after all per-host reads settle so any host removed or replaced
      // (changed sshAlias, port, or addedAt) during the call is omitted from the response.
      const hosts = rawHosts.length === 0
        ? []
        : (() => {
            const currentById = new Map(readHostsRegistry(home).hosts.map((entry) => [entry.id, entry]));
            return rawHosts.filter((host, index) => {
              const saved = loaded.hosts[index];
              const current = currentById.get(host.id);
              return current !== undefined
                && saved !== undefined
                && hostEntryFingerprint(current) === hostEntryFingerprint(saved);
            });
          })();
      return c.json(
        {
          local,
          hosts,
          ...(loaded.httpWarning !== undefined ? { warning: loaded.httpWarning } : {}),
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
          });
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
        const removed = removeHost(home, id);
        syncHosts('write');
        return c.json({ removed: true as const, id: removed.id }, 200);
      } catch (error) {
        return respondRegistryError(c, error);
      }
    });
}
