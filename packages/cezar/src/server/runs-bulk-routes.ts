import { Hono } from 'hono';
import {
  archiveFinishedRequestSchema,
  markAllReadRequestSchema,
} from '@open-mercato/cezar-contract/run-requests';
import { resolveCockpitTaskFilterPredicate } from '../core/cockpit-items.ts';
import type { ProjectApiEnv } from './server-types.ts';
import { jsonZodValidator } from './validators.ts';

/** Bulk run sweeps scoped by optional server-registered task-list filter (`archive-finished`, `read-all`). */
export function createRunBulkRoutes() {
  return new Hono<ProjectApiEnv>()
    .post('/runs/archive-finished', jsonZodValidator(archiveFinishedRequestSchema, { absent: {}, malformed: null }), (c) => {
      const { scope, filter } = c.req.valid('json');
      const predicate = resolveCockpitTaskFilterPredicate(filter, process.env);
      if (predicate === null) return c.json({ code: 'unknown_filter' as const, error: `unknown task filter: ${filter}` }, 400);
      return c.json(c.get('project').store.archive.archiveFinished(scope, predicate));
    })
    .post('/runs/read-all', jsonZodValidator(markAllReadRequestSchema, { absent: {}, malformed: null }), (c) => {
      const { filter } = c.req.valid('json');
      const predicate = resolveCockpitTaskFilterPredicate(filter, process.env);
      if (predicate === null) return c.json({ code: 'unknown_filter' as const, error: `unknown task filter: ${filter}` }, 400);
      return c.json({ read: c.get('project').store.readFlags.markAllRead(predicate) });
    });
}
