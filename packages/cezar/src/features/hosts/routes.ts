/**
 * Workspace-scoped HTTP routes for the bundled hosts feature (`GET|POST /api/v1/hosts`,
 * `PATCH|DELETE /api/v1/hosts/:id`, spec § Architecture 1 & Decision 5).
 *
 * Every session may read `GET /api/v1/hosts` (`id`, `label` and `state` only). Mutations,
 * admin-only host fields (`reason`, `kind`, `sshAlias`, `installId`, `port`, `addedAt`), and
 * `~/.ssh/config` alias suggestions require `settingsAdmin` (ADR 0055); mutations answer `409`
 * otherwise.
 */
import { Hono, type Context, type Next } from 'hono';
import {
  HOST_NOT_CONNECTED_REASON,
  createHostInputSchema,
  hostRouteParamsSchema,
  updateHostInputSchema,
  type HostEntry,
  type HostSummary,
} from '@open-mercato/cezar-contract/hosts';
import type { Home } from '../../home/home.ts';
import { productIdentity } from '../../home/identity.ts';
import { jsonZodValidator, paramZodValidator } from '../../server/validators.ts';
import {
  HostsRegistryError,
  addHost,
  readHostsRegistry,
  removeHost,
  updateHost,
} from './registry.ts';
import { readSshConfigAliases } from './ssh-config.ts';
import type { HostRuntimeSnapshot, HostSupervisorManager } from './supervisor.ts';

export interface HostsRouteDeps {
  home: Home;
  capabilities: () => Readonly<Record<string, boolean | undefined>>;
  supervisorManager?: HostSupervisorManager | undefined;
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

/** Build the workspace-scoped Hono sub-app mounted under `/api/v1`. */
export function createHostsRoutes(deps: HostsRouteDeps) {
  const { home, capabilities, supervisorManager, sshConfigPath, env } = deps;
  const hasSettingsAdmin = () => Boolean(capabilities().settingsAdmin);

  const requireSettingsAdmin = async (c: Context, next: Next) => {
    if (!hasSettingsAdmin()) return c.json(remoteHostsAdminRefusal(), 409);
    return next();
  };

  return new Hono()
    .get('/hosts', (c) => {
      if (supervisorManager?.isRunning()) supervisorManager.reconcile();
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
    .post('/hosts', requireSettingsAdmin, jsonZodValidator(createHostInputSchema), (c) => {
      const body = c.req.valid('json');
      try {
        const created = addHost(home, {
          sshAlias: body.sshAlias,
          id: body.id,
          label: body.label,
          port: body.port,
        });
        supervisorManager?.reconcile();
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
          supervisorManager?.reconcile();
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
        supervisorManager?.reconcile();
        return c.json({ removed: true as const, id: removed.id }, 200);
      } catch (error) {
        return respondRegistryError(c, error);
      }
    });
}
