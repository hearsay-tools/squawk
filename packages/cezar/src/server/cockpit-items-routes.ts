import { Hono } from 'hono';
import { runIdParamSchema } from '@open-mercato/cezar-contract/events';
import { automationIdOf } from '@open-mercato/cezar-contract/runs';
import { cockpitTaskLines } from '../core/cockpit-items.ts';
import { UNREADABLE_RUN_ERROR } from './runs-routes-helpers.ts';
import type { ProjectApiEnv } from './server-types.ts';
import { paramZodValidator } from './validators.ts';

/** Mounted after the same actor and run controls as the other cockpit reads. */
export function createCockpitItemsRoutes(servesCockpitLink?: (path: string) => boolean) {
  return new Hono<ProjectApiEnv>()
    .get('/runs/:id/cockpit-items', paramZodValidator(runIdParamSchema), (c) => {
      const { store } = c.get('project');
      const id = c.req.valid('param').id;
      const run = store.getRun(id);
      if (!run) return c.json({ error: store.isUnreadable(id) ? UNREADABLE_RUN_ERROR : 'not found' }, 404);
      const task = { id, status: run.status, automationId: automationIdOf(run) };
      const lines = cockpitTaskLines(task, process.env).filter(({ link }) =>
        link?.target.kind !== 'route' || servesCockpitLink?.(link.target.path));
      return c.json({ lines });
    });
}
