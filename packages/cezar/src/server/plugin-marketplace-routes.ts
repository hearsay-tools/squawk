import { Hono } from 'hono';
import { packagePeerSchema, pluginStartSchema } from '@open-mercato/cezar-contract/plugin-management';
import { pluginMarketplaceQuerySchema } from '@open-mercato/cezar-contract/plugin-marketplace';
import type { PluginDiscovery } from '../plugin-marketplace/discovery/discovery.ts';
import type { PluginManagement } from '../plugin-marketplace/manage/management.ts';
import { jsonZodValidator, queryZodValidator } from './validators.ts';

const OPERATION_PATHS = ['/plugins/operations', '/plugins/operations/current'];
const DISABLED = 'Plugin changes are disabled on this remote cockpit. Run `hsq remote-settings enable` on the host to allow them.';

/**
 * `/api/v1/plugins/marketplace`, `/installed` and `/operations` (spec 2026-12-25-plugin-marketplace
 * § HTTP routes). A change of the plugins, and each answer about one, needs `settingsAdmin`.
 */
export function createPluginMarketplaceRoutes({ discovery, management, settingsAdmin, localHandoff, identity }: {
  discovery: Pick<PluginDiscovery, 'browse'>;
  management: Pick<PluginManagement, 'installed' | 'current' | 'start'>;
  identity?(): { generation: string; version?: string; port?: number | undefined; installId?: string | undefined };
  settingsAdmin(): boolean;
  /** Whether the user's machine is the host, so an answer may name its paths. */
  localHandoff(): boolean;
}) {
  const currentIdentity = () => {
    try { return identity?.(); } catch { return undefined; }
  };
  const matchesPeer = (peer: unknown) => {
    const parsed = packagePeerSchema.safeParse(peer);
    const live = currentIdentity();
    return parsed.success && live && !localHandoff() && live.port === parsed.data.port
      && live.version === parsed.data.version && live.installId === parsed.data.installId ? live : undefined;
  };
  const view = () => ({ hostDetails: localHandoff() });
  const app = new Hono();
  for (const path of ['/plugins/marketplace', '/plugins/installed', ...OPERATION_PATHS]) {
    app.use(path, async (c, next) => {
      c.header('Cache-Control', 'no-store');
      const exchange = c.req.header('x-hsq-package-peer');
      if (exchange !== undefined) {
        let peer: unknown;
        try { peer = JSON.parse(exchange); } catch { return c.json({ error: 'Invalid package target.' }, 400); }
        const live = matchesPeer(peer);
        const expected = c.req.header('x-hsq-package-generation');
        if (!live || (expected !== undefined && expected !== live.generation)) return c.json({ error: 'Package target changed.' }, 409);
        c.header('x-hsq-package-target', JSON.stringify({ generation: live.generation, port: live.port, settingsAdmin: settingsAdmin() }));
      } else if (c.req.header('x-hsq-package-main') === '1') {
        const live = currentIdentity();
        if (!live || !settingsAdmin() || (c.req.header('x-hsq-package-generation') ?? live.generation) !== live.generation) {
          return c.json({ error: 'Check this server again.' }, 409);
        }
        c.header('x-hsq-package-generation', live.generation);
      }
      await next();
    });
  }
  // Exact paths: `/plugins/<id>/…` belongs to the plugin with that id.
  for (const path of OPERATION_PATHS) app.use(path, async (c, next) => settingsAdmin() ? next() : c.json({ error: DISABLED }, 409));
  return app
    .get('/plugins/marketplace', queryZodValidator(pluginMarketplaceQuerySchema), async c => {
      const { q, refresh } = c.req.valid('query');
      return c.json(await discovery.browse(q ?? '', refresh === '1'));
    })
    .get('/plugins/installed', c => c.json(management.installed(view())))
    .get('/plugins/operations/current', c => c.json(management.current(view())))
    .post('/plugins/operations', jsonZodValidator(pluginStartSchema), c => {
      const body = c.req.valid('json');
      if ('request' in body) {
        const live = body.peer ? matchesPeer(body.peer) : currentIdentity();
        if (!live || live.generation !== body.generation) return c.json({ error: 'Package target changed.' }, 409);
      } else if (c.req.header('x-hsq-package-peer') !== undefined || c.req.header('x-hsq-package-main') !== undefined) {
        return c.json({ error: 'Missing package target.' }, 400);
      }
      if (!settingsAdmin()) return c.json({ error: DISABLED }, 409);
      const answer = management.start('request' in body ? body.request : body, view());
      return answer.ok ? c.json(answer.operation, 202) : c.json({ error: answer.error }, 409);
    });
}
