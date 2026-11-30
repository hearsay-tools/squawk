import { Hono } from 'hono';
import { reportsQuerySchema } from '@open-mercato/cezar-contract/reports';
import type { HttpBundleRouteDefinition } from '../../plugin/index.ts';
import type { ProjectApiEnv } from '../../server/server-types.ts';
import { queryZodValidator } from '../../server/validators.ts';
import { reportsIndex } from './reports-index.ts';

/** Project-scoped Hono routes for `/reports` and `/reports/state`. */
export function createReportsRoutes() {
  return new Hono<ProjectApiEnv>()
    .get('/reports/state', c => {
      const store = c.get('project').store;
      if (store.unavailable) return c.json({ error: store.unavailable.message }, 409);
      reportsIndex(store).markRead();
      return c.json(reportsIndex(store).state());
    })
    .get('/reports', queryZodValidator(reportsQuerySchema), async c => {
      const store = c.get('project').store;
      if (store.unavailable) return c.json({ error: store.unavailable.message }, 409);
      const page = await reportsIndex(store).list(c.req.valid('query'));
      if ('error' in page) return c.json(page, 400);
      return c.json(page);
    });
}

/** Project-scoped HTTP route bundle for `/reports` and `/reports/state`. */
export const reportsHttpRoute: HttpBundleRouteDefinition = {
  kind: 'bundle',
  id: 'reports',
  scope: 'project',
  createRoutes: () => createReportsRoutes(),
};
