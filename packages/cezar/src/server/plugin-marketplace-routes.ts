import { Hono, type Context } from 'hono';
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
  function proof(c: Context) {
    const exchange = c.req.header('x-hsq-package-peer');
    const expected = c.req.header('x-hsq-package-generation');
    if (exchange === undefined) {
      const live = currentIdentity();
      if (!live || !settingsAdmin() || (expected && expected !== live.generation)) return;
      return { header: 'x-hsq-package-generation', value: live.generation };
    }
    let peer: unknown;
    try { peer = JSON.parse(exchange); } catch { return; }
    const live = matchesPeer(peer);
    if (!live || (expected !== undefined && expected !== live.generation)) return;
    const value = JSON.stringify({ generation: live.generation, port: live.port, settingsAdmin: settingsAdmin() });
    return { header: 'x-hsq-package-target', value };
  }
  const view = () => ({ hostDetails: localHandoff() });
  const app = new Hono();
  for (const path of ['/plugins/marketplace', '/plugins/installed', ...OPERATION_PATHS]) {
    app.use(path, async (c, next) => {
      c.header('Cache-Control', 'no-store');
      if (!c.req.raw.headers.has('x-hsq-package-peer') && !c.req.raw.headers.has('x-hsq-package-main')) return next();
      const before = proof(c);
      if (!before) return c.json({ error: 'Check the package target again.' }, 409);
      await next();
      if (before.value !== proof(c)?.value) {
        c.res = c.json({ error: 'The package target changed.' }, c.req.method === 'POST' ? 502 : 409);
        return;
      }
      c.header(before.header, before.value);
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
