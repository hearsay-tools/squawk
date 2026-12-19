import { Hono } from 'hono';
import {
  cockpitItemIdSchema,
  cockpitScreenEntityQuerySchema,
  cockpitTaskRequestSchema,
} from '@open-mercato/cezar-contract/cockpit-items';
import { runIdParamSchema } from '@open-mercato/cezar-contract/events';
import { createCockpitPlaces } from '../core/cockpit-places/index.ts';
import { UNREADABLE_RUN_ERROR } from './runs-routes-helpers.ts';
import type { ProjectApiEnv } from './server-types.ts';
import { jsonZodValidator, paramZodValidator, queryZodValidator } from './validators.ts';

/** Mounted after the same actor and run controls as the other cockpit reads. */
export function createCockpitItemsRoutes(servesCockpitLink?: (path: string) => boolean) {
  const cockpit = createCockpitPlaces({ servesCockpitLink: servesCockpitLink ?? (() => false) });
  return new Hono<ProjectApiEnv>()
    .get('/cockpit/new-task-options', async c => c.json(await cockpit.listNewTaskOptions(c.get('project'))))
    .get('/runs/:id/cockpit-items', paramZodValidator(runIdParamSchema), async (c) => {
      const project = c.get('project');
      const { store } = project;
      const id = c.req.valid('param').id;
      const run = store.getRun(id);
      if (!run) return c.json({ error: store.isUnreadable(id) ? UNREADABLE_RUN_ERROR : 'not found' }, 404);
      return c.json(await cockpit.taskView(project, run));
    })
    .post('/runs/:id/cockpit-actions/:actionId',
      paramZodValidator(runIdParamSchema.extend({ actionId: cockpitItemIdSchema })),
      jsonZodValidator(cockpitTaskRequestSchema), async (c) => {
      const project = c.get('project');
      const { id, actionId } = c.req.valid('param');
      const run = project.store.getRun(id);
      if (!run) return c.json({ error: 'not found' }, 404);
      const result = await cockpit.taskAction(project, run, actionId, c.req.valid('json'));
      if (result === 'missing') return c.json({ error: 'not found' }, 404);
      if (result === 'failed') return c.json({ error: 'Task action failed' }, 500);
      return c.json({ ok: true });
    })
    .get('/cockpit/screen-entity', queryZodValidator(cockpitScreenEntityQuerySchema), async (c) => {
      const exists = await cockpit.screenEntityExists(c.get('project'), c.req.valid('query'));
      return c.json({ exists });
    });
}
