import type {
  HttpBundleRouteDefinition,
  HttpRouteBundleContext,
  ServerHookDefinition,
} from '../../plugin/index.ts';
import { getAutomationsServerRuntime } from './automations-routes.ts';

function automationsBundles(context: HttpRouteBundleContext) {
  if (!context.server) throw new Error('HTTP routes: automations bundle requires server plugin context.');
  return getAutomationsServerRuntime(context.server).bundles;
}

/** Project-scoped `/automations*` and `/automation-log*` HTTP route bundle. */
export const automationsHttpRoute: HttpBundleRouteDefinition = {
  kind: 'bundle',
  id: 'automations',
  scope: 'project',
  createRoutes: (context) => automationsBundles(context).automationsRoutes,
};

/** Workspace-scoped `/automation-checks/:checkId` HTTP route bundle. */
export const automationChecksHttpRoute: HttpBundleRouteDefinition = {
  kind: 'bundle',
  id: 'automation-checks',
  scope: 'workspace',
  createRoutes: (context) => automationsBundles(context).automationChecksRoutes,
};

/** Server lifecycle hook owning coordinator, scheduler, tool-service attachment, and search labels. */
export const automationsServerHook: ServerHookDefinition = {
  id: 'automations',
  onAppCreated: (context) => { getAutomationsServerRuntime(context); },
  onProjectContextBuilt: (project, context) => getAutomationsServerRuntime(context).onProjectContextBuilt(project),
  onProjectContextDisposed: (project, context) => getAutomationsServerRuntime(context).onProjectContextDisposed(project),
  onServerStart: (context, start) => getAutomationsServerRuntime(context).onServerStart(start),
  onServerStop: (context) => getAutomationsServerRuntime(context).onServerStop(),
  runSearchLabels: (project, context) => getAutomationsServerRuntime(context).runSearchLabels(project),
};
