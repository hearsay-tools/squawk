import { Hono } from 'hono';
import { pluginMarketplaceQuerySchema } from '@open-mercato/cezar-contract/plugin-marketplace';
import type { PluginDiscovery } from '../plugin-marketplace/discovery/discovery.ts';
import { queryZodValidator } from './validators.ts';

/** `/api/v1/plugins/marketplace` (spec 2026-12-25-plugin-marketplace § HTTP routes). Browsing needs no `settingsAdmin`. */
export function createPluginMarketplaceRoutes(discovery: Pick<PluginDiscovery, 'browse'>) {
  return new Hono()
    .use('/plugins/marketplace', async (c, next) => {
      c.header('Cache-Control', 'no-store');
      await next();
    })
    .get('/plugins/marketplace', queryZodValidator(pluginMarketplaceQuerySchema), async c => {
      const { q, refresh } = c.req.valid('query');
      return c.json(await discovery.browse(q ?? '', refresh === '1'));
    });
}
