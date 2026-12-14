import { createWorkspaceRoutes, queryZodValidator } from '@hearsay-tools/squawk/plugin/feature';
import { activityQuerySchema } from '@hearsay-tools/squawk/plugin/contract/activity';
import type { HttpBundleRouteDefinition } from '@hearsay-tools/squawk/plugin';
import { activityServiceFor, type ActivityService } from './service.ts';

/**
 * `GET /workspace/activity` (spec 2026-11-05-live-activity-view, Live transport): the activity
 * snapshot of one project (`project`), or of every visible project. The global read never builds a
 * project context, which would recover its runs: a project this process has not loaded answers
 * `loaded: false` with empty lists. A loaded project whose store cannot open carries the failure
 * its project routes answer in `unavailable`. The topics `activity:project:<id>` and
 * `activity:workspace` send the same snapshots and hold the same demand (`service.ts`).
 */
export function createActivityRoutes(service: ActivityService) {
  return createWorkspaceRoutes().get('/workspace/activity', queryZodValidator(activityQuerySchema), async (c) => {
    const { project: raw } = c.req.valid('query');
    if (raw !== undefined) {
      let project: Awaited<ReturnType<ActivityService['projects']['resolveLive']>>;
      try {
        project = await service.projects.resolveLive(raw);
      } catch (error) {
        const failure = service.projects.failure(error, raw);
        return c.json({ error: failure.error, ...(failure.code ? { code: failure.code } : {}) }, failure.status);
      }
      if (project.store.unavailable) {
        const failure = service.projects.failure(project.store.unavailable, project.id);
        return c.json({ error: failure.error }, failure.status);
      }
      return c.json(service.snapshot([await service.sources.project(project)]), 200);
    }
    return c.json(service.snapshot(await service.sources.workspace()), 200);
  });
}

/** `/api/v1/workspace/activity`: workspace-scoped, so never under `/api/v1/p/:projectId`. */
export const activityHttpRoute: HttpBundleRouteDefinition = {
  kind: 'bundle',
  id: 'activity',
  scope: 'workspace',
  createRoutes: (context) => {
    if (!context.server) throw new Error('The activity route needs the server context.');
    return createActivityRoutes(activityServiceFor(context.server));
  },
};
