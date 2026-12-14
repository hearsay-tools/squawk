import { reportsQuerySchema } from './contract.ts';
import type { HttpBundleRouteDefinition } from '@hearsay-tools/squawk/plugin';
import { createProjectRoutes, queryZodValidator } from '@hearsay-tools/squawk/plugin/feature';
import { reportsIndex } from './reports-index.ts';

/** Project-scoped Hono routes for `/reports` and `/reports/state`. */
export function createReportsRoutes() {
  return createProjectRoutes()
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
