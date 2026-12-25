import { Hono } from 'hono';
import { pluginOperationRequestSchema } from '@open-mercato/cezar-contract/plugin-management';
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
export function createPluginMarketplaceRoutes({ discovery, management, settingsAdmin, localHandoff }: {
  discovery: Pick<PluginDiscovery, 'browse'>;
  management: Pick<PluginManagement, 'installed' | 'current' | 'start'>;
  settingsAdmin(): boolean;
  /** Whether the user's machine is the host, so an answer may name its paths. */
  localHandoff(): boolean;
}) {
  const view = () => ({ hostDetails: localHandoff() });
  const app = new Hono();
  for (const path of ['/plugins/marketplace', '/plugins/installed', ...OPERATION_PATHS]) {
    app.use(path, async (c, next) => {
      c.header('Cache-Control', 'no-store');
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
    .post('/plugins/operations', jsonZodValidator(pluginOperationRequestSchema), c => {
      const answer = management.start(c.req.valid('json'), view());
      return answer.ok ? c.json(answer.operation, 202) : c.json({ error: answer.error }, 409);
    });
}
