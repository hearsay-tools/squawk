import { Hono } from 'hono';
import {
  archiveFinishedRequestSchema,
  markAllReadRequestSchema,
} from '@open-mercato/cezar-contract/run-requests';
import { createCockpitPlaces } from '../core/cockpit-places/index.ts';
import type { ProjectApiEnv } from './server-types.ts';
import { jsonZodValidator } from './validators.ts';

/** Bulk run sweeps scoped by optional server-registered task-list filter (`archive-finished`, `read-all`). */
export function createRunBulkRoutes() {
  const cockpit = createCockpitPlaces();
  return new Hono<ProjectApiEnv>()
    .post('/runs/archive-finished', jsonZodValidator(archiveFinishedRequestSchema, { absent: {}, malformed: null }), (c) => {
      const { scope, filter, results } = c.req.valid('json');
      const predicate = cockpit.taskList().filterPredicate(filter);
      if (predicate === null) return c.json({ code: 'unknown_filter' as const, error: `unknown task filter: ${filter}` }, 400);
      return c.json(c.get('project').store.archive.archiveFinished(scope, predicate, results));
    })
    .post('/runs/read-all', jsonZodValidator(markAllReadRequestSchema, { absent: {}, malformed: null }), (c) => {
      const { filter } = c.req.valid('json');
      const predicate = cockpit.taskList().filterPredicate(filter);
      if (predicate === null) return c.json({ code: 'unknown_filter' as const, error: `unknown task filter: ${filter}` }, 400);
      return c.json({ read: c.get('project').store.readFlags.markAllRead(predicate) });
    });
}
