import type { Context, Hono } from 'hono';
import {
  httpRoutesSealed,
  isHttpBundleRoute,
  registeredHttpRoutes,
  type HttpRouteBundleContext,
  type HttpRouteDefinition,
} from '../core/http-route-registry.ts';
import type { Home } from '../home/home.ts';

export interface MountPluginHttpRoutesInput {
  routed: Hono;
  v1Prefix: string;
  v1ScopedPrefix: string;
  home: Home;
  version: string;
  squawkPort?: (() => number | undefined) | undefined;
  isHostedMode: () => boolean;
  httpRoutes?: readonly HttpRouteDefinition[] | undefined;
  /** Called for each mounted method+path of a project-scoped route bundle. */
  onProjectRouteMounted?: ((methodAndPath: string) => void) | undefined;
  /** Per-app bridge forwarded to route bundles until S2 introduces `ServerPluginContext`. */
  appBridge?: unknown;
}

/**
 * Paths whose plugin route enforces its own auth and streaming body limit, so the global 32 MiB
 * `bodyLimit` middleware skips them instead of pre-buffering unauthenticated chunked uploads.
 */
export function pluginManagedBodyLimitPaths(httpRoutes?: readonly HttpRouteDefinition[]): ReadonlySet<string> {
  const routes = httpRoutes ?? (httpRoutesSealed() ? registeredHttpRoutes() : []);
  const paths = new Set<string>();
  for (const route of routes) {
    if (!isHttpBundleRoute(route) && route.managesBodyLimit) paths.add(route.path);
  }
  return paths;
}

/**
 * Mount plugin HTTP routes (hearsay-tools/squawk#4402, hearsay-tools/squawk#4441) outside the
 * `AppType` RPC chain, after the global `/api/*` request-origin guard and before the SPA
 * catch-all. Project-scoped bundles mount under both `/api/v1/p/:projectId` and `/api/v1` and
 * inherit the project-scope middleware already attached to those prefixes.
 */
export function mountPluginHttpRoutes(input: MountPluginHttpRoutesInput): void {
  const pluginHttpRoutes = input.httpRoutes ?? (httpRoutesSealed() ? registeredHttpRoutes() : []);
  if (pluginHttpRoutes.length === 0) return;

  const fetchApp = async (request: Request): Promise<Response> => {
    const headers = new Headers(request.headers);
    headers.delete('origin');
    headers.delete('sec-fetch-site');
    headers.set('host', '127.0.0.1');
    const body = request.body !== null ? await request.arrayBuffer() : undefined;
    const internal = new Request(request.url, {
      method: request.method,
      headers,
      ...(body !== undefined ? { body } : {}),
      signal: request.signal,
    });
    return input.routed.fetch(internal);
  };

  const routeContext: HttpRouteBundleContext = {
    home: input.home,
    version: input.version,
    squawkPort: () => input.squawkPort?.(),
    isHostedMode: input.isHostedMode,
    fetchApp,
    appBridge: input.appBridge,
  };

  for (const route of pluginHttpRoutes) {
    if (isHttpBundleRoute(route)) {
      const subApp = route.createRoutes(routeContext);
      if (route.scope === 'project') {
        const before = input.routed.routes.length;
        input.routed.route(input.v1ScopedPrefix, subApp);
        input.routed.route(input.v1Prefix, subApp);
        for (const mounted of input.routed.routes.slice(before)) {
          if (mounted.method !== 'ALL') input.onProjectRouteMounted?.(`${mounted.method} ${mounted.path}`);
        }
      } else {
        input.routed.route(input.v1Prefix, subApp);
      }
      continue;
    }
    const handler = (c: Context) => route.handle(c.req.raw, routeContext);
    if (route.method === 'ALL') input.routed.all(route.path, handler);
    else input.routed.on(route.method, route.path, handler);
  }
}
