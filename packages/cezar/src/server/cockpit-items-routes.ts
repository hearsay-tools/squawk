import { cockpitNewTaskOptions } from '../core/cockpit-new-task-options.ts';
import { Hono } from 'hono';
import {
  cockpitItemIdSchema, cockpitTaskRequestSchema,
  cockpitScreenEntityQuerySchema,
  type CockpitSettingsSection,
  type CockpitSettingsEmbeddedField,
  type CockpitNavigationItem,
  type CockpitPageAction,
  type CockpitTaskFilterItem,
} from '@open-mercato/cezar-contract/cockpit-items';
import { runIdParamSchema } from '@open-mercato/cezar-contract/events';
import { automationIdOf } from '@open-mercato/cezar-contract/runs';
import {
  cockpitNavigation,
  cockpitPageActions,
  cockpitTaskFilters,
  cockpitTaskLines,
  cockpitTaskTabGroups,
} from '../core/cockpit-items.ts';
import { cockpitSettingsSections, cockpitSettingsFields } from '../core/cockpit-settings.ts';
import { checkCockpitScreenEntity } from '../core/cockpit-screen-registry.ts';
import { UNREADABLE_RUN_ERROR } from './runs-routes-helpers.ts';
import type { ProjectApiEnv } from './server-types.ts';
import { cockpitTaskBadges } from '../core/cockpit-task-badges.ts';
import { cockpitTaskActions, dispatchTaskAction } from '../core/cockpit-task-actions.ts';
import { jsonZodValidator, paramZodValidator, queryZodValidator } from './validators.ts';

/** Visible cockpit navigation links, task-list filters, and page actions published on `GET /api/v1/health`. */
export function cockpitHealthItems(
  servesCockpitLink: (path: string, method?: string) => boolean,
  env: NodeJS.ProcessEnv = process.env,
): {
  cockpitSettingsFields?: CockpitSettingsEmbeddedField[];
  cockpitSettingsSections?: CockpitSettingsSection[];
  navigation?: CockpitNavigationItem[];
  cockpitTaskFilters?: CockpitTaskFilterItem[];
  cockpitPageActions?: CockpitPageAction[];
} {
  const served = (s: CockpitSettingsSection | CockpitSettingsEmbeddedField) =>
    s.kind === 'component' || (servesCockpitLink(s.readRoute) && servesCockpitLink(s.writeRoute, s.writeMethod));
  const settings = cockpitSettingsSections(env).filter(served);
  const fields = cockpitSettingsFields(env).filter(served);
  const navigation = cockpitNavigation(env).filter(({ target }) =>
    target.kind !== 'route' || servesCockpitLink(target.path));
  const taskFilters = cockpitTaskFilters(env);
  const pageActions = cockpitPageActions(env, servesCockpitLink);
  return {
    ...(fields.length ? { cockpitSettingsFields: fields } : {}),
    ...(settings.length ? { cockpitSettingsSections: settings } : {}),
    ...(navigation.length ? { navigation } : {}),
    ...(taskFilters.length ? { cockpitTaskFilters: taskFilters } : {}),
    ...(pageActions.length ? { cockpitPageActions: pageActions } : {}),
  };
}

/** Mounted after the same actor and run controls as the other cockpit reads. */
export function createCockpitItemsRoutes(servesCockpitLink?: (path: string) => boolean) {
  return new Hono<ProjectApiEnv>()
    .get('/cockpit/new-task-options', async c => c.json(await cockpitNewTaskOptions(c.get('project'), process.env)))
    .get('/runs/:id/cockpit-items', paramZodValidator(runIdParamSchema), async (c) => {
      const project = c.get('project');
      const { store } = project;
      const id = c.req.valid('param').id;
      const run = store.getRun(id);
      if (!run) return c.json({ error: store.isUnreadable(id) ? UNREADABLE_RUN_ERROR : 'not found' }, 404);
      const task = { id, status: run.status, archived: run.archived, automationId: automationIdOf(run) };
      const lines = cockpitTaskLines(task, process.env).filter(({ link }) =>
        link?.target.kind !== 'route' || servesCockpitLink?.(link.target.path));
      const status = Object.freeze({ ...task, notify: run.notify });
      const [tabGroups, actions, badges] = await Promise.all([
        cockpitTaskTabGroups(project, task, process.env, servesCockpitLink),
        cockpitTaskActions(project, status, process.env),
        cockpitTaskBadges(project, status, process.env),
      ]);
      return c.json({ lines, tabGroups, actions, badges });
    })
    .post('/runs/:id/cockpit-actions/:actionId',
      paramZodValidator(runIdParamSchema.extend({ actionId: cockpitItemIdSchema })),
      jsonZodValidator(cockpitTaskRequestSchema), async (c) => {
      const project = c.get('project');
      const { id, actionId } = c.req.valid('param');
      const run = project.store.getRun(id);
      if (!run) return c.json({ error: 'not found' }, 404);
      const task = Object.freeze({ id, status: run.status, archived: run.archived, automationId: automationIdOf(run), notify: run.notify });
      const result = await dispatchTaskAction(project, task, actionId, c.req.valid('json'), process.env);
      if (result === 'missing') return c.json({ error: 'not found' }, 404);
      if (result === 'failed') return c.json({ error: 'Task action failed' }, 500);
      return c.json({ ok: true });
    })
    .get('/cockpit/screen-entity', queryZodValidator(cockpitScreenEntityQuerySchema), async (c) => {
      const project = c.get('project');
      const { screenId, path, ...params } = c.req.valid('query');
      const exists = await checkCockpitScreenEntity(screenId, path, params, project, process.env);
      return c.json({ exists });
    });
}
