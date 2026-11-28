/**
 * Temporary built-in HTTP route bundle registrations for automations (hearsay-tools/squawk#4441).
 * Moves into `features/automations/index.ts` and is deleted in `hearsay-tools/squawk#4444`.
 */
import {
  registerHttpRoute,
  type HttpBundleRouteDefinition,
  type HttpRouteBundleContext,
  type HttpRouteDefinition,
} from './core/http-route-registry.ts';
import { createAutomationsRouteBundles, type AutomationsRouteDeps } from './server/automations-routes.ts';

const bundlesByBridge = new WeakMap<object, ReturnType<typeof createAutomationsRouteBundles>>();

function automationsBundles(context: HttpRouteBundleContext): ReturnType<typeof createAutomationsRouteBundles> {
  const bridge = context.appBridge as AutomationsRouteDeps | undefined;
  if (!bridge || typeof bridge !== 'object') {
    throw new Error('HTTP routes: automations bundle requires server app context.');
  }
  let created = bundlesByBridge.get(bridge);
  if (!created) {
    created = createAutomationsRouteBundles(bridge);
    bundlesByBridge.set(bridge, created);
  }
  return created;
}

export const automationsHttpRoute: HttpBundleRouteDefinition = {
  kind: 'bundle',
  id: 'automations',
  scope: 'project',
  createRoutes: (context) => automationsBundles(context).automationsRoutes,
};

export const automationChecksHttpRoute: HttpBundleRouteDefinition = {
  kind: 'bundle',
  id: 'automation-checks',
  scope: 'workspace',
  createRoutes: (context) => automationsBundles(context).automationChecksRoutes,
};

export const BUILT_IN_HTTP_ROUTES: readonly HttpRouteDefinition[] = [
  automationsHttpRoute,
  automationChecksHttpRoute,
];

/** Register the temporary built-in HTTP routes. Idempotent for the same objects. */
export function registerBuiltInHttpRoutes(): void {
  for (const route of BUILT_IN_HTTP_ROUTES) registerHttpRoute(route);
}
