import { Hono } from 'hono';
import type { CockpitNavigationItem, CockpitTaskFilterItem } from '@open-mercato/cezar-contract/cockpit-items';
import { runIdParamSchema } from '@open-mercato/cezar-contract/events';
import { automationIdOf } from '@open-mercato/cezar-contract/runs';
import { cockpitNavigation, cockpitTaskFilters, cockpitTaskLines, cockpitTaskTabGroups } from '../core/cockpit-items.ts';
import { UNREADABLE_RUN_ERROR } from './runs-routes-helpers.ts';
import type { ProjectApiEnv } from './server-types.ts';
import { paramZodValidator } from './validators.ts';

/** Visible cockpit navigation links and task-list filters published on `GET /api/v1/health`. */
export function cockpitHealthItems(
  servesCockpitLink: (path: string) => boolean,
  env: NodeJS.ProcessEnv = process.env,
): { navigation?: CockpitNavigationItem[]; cockpitTaskFilters?: CockpitTaskFilterItem[] } {
  const navigation = cockpitNavigation(env).filter(({ target }) =>
    target.kind !== 'route' || servesCockpitLink(target.path));
  const taskFilters = cockpitTaskFilters(env);
  return {
    ...(navigation.length ? { navigation } : {}),
    ...(taskFilters.length ? { cockpitTaskFilters: taskFilters } : {}),
  };
}

/** Mounted after the same actor and run controls as the other cockpit reads. */
export function createCockpitItemsRoutes(servesCockpitLink?: (path: string) => boolean) {
  return new Hono<ProjectApiEnv>()
    .get('/runs/:id/cockpit-items', paramZodValidator(runIdParamSchema), async (c) => {
      const project = c.get('project');
      const { store } = project;
      const id = c.req.valid('param').id;
      const run = store.getRun(id);
      if (!run) return c.json({ error: store.isUnreadable(id) ? UNREADABLE_RUN_ERROR : 'not found' }, 404);
      const task = { id, status: run.status, archived: run.archived, automationId: automationIdOf(run) };
      const lines = cockpitTaskLines(task, process.env).filter(({ link }) =>
        link?.target.kind !== 'route' || servesCockpitLink?.(link.target.path));
      const tabGroups = await cockpitTaskTabGroups(project, task, process.env, servesCockpitLink);
      return c.json({ lines, tabGroups });
    });
}
