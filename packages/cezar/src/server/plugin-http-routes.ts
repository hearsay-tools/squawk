import type { Context, Hono, MiddlewareHandler } from 'hono';
import { matchedRoutes } from 'hono/route';
import {
  httpRoutesSealed,
  isHttpBundleRoute,
  registeredHttpRoutes,
  type HttpBundleRouteDefinition,
  type HttpRouteContext,
  type HttpRouteDefinition,
} from '../core/http-route-registry.ts';
import { overlapsSettingsPath, settingsRoutePolicy } from '../core/cockpit-settings.ts';
import type { ServerPluginContext } from '../core/server-hook-registry.ts';
import type { Home } from '../home/home.ts';
import { pluginLoadReport } from '../plugin/loader.ts';
import type { ProjectApiEnv } from './server-types.ts';

export interface MountPluginHttpRoutesBaseInput {
  home: Home;
  version: string;
  squawkPort?: (() => number | undefined) | undefined;
  settingsAdmin?: () => boolean;
  isHostedMode: () => boolean;
  httpRoutes?: readonly HttpRouteDefinition[] | undefined;
}

export interface MountPluginRouteBundlesInput extends MountPluginHttpRoutesBaseInput {
  app: Hono;
  v1: Hono<ProjectApiEnv>;
  workspaceV1: Hono;
  v1Prefix: string;
  v1ScopedPrefix: string;
  /** Called for each mounted method+path of a project-scoped route bundle. */
  onProjectRouteMounted?: ((methodAndPath: string) => void) | undefined;
  /** Shared cockpit server context forwarded to route bundles. */
  server?: ServerPluginContext | undefined;
  /** Receives one stderr line per skipped non-bundled bundle that fails to initialize. */
  warn?: ((line: string) => void) | undefined;
}

export interface MountPluginHttpHandlersInput extends MountPluginHttpRoutesBaseInput {
  routed: Hono;
  settingsMiddleware?: ReadonlySet<unknown>;
  onProjectRouteMounted?: (entry: string) => void;
  /** Shared cockpit server context forwarded to handler routes. */
  server?: ServerPluginContext | undefined;
  /** Called with the mounted Hono handler for each route whose `managesBodyLimit` is true. */
  onManagedBodyLimitMounted?: ((handler: unknown) => void) | undefined;
  /** Called with the mounted Hono handler for each route whose `skipCompression` is true. */
  onSkipCompressionMounted?: ((handler: unknown) => void) | undefined;
}

function buildRouteContext(target: Hono, input: MountPluginHttpRoutesBaseInput, server?: ServerPluginContext): HttpRouteContext {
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
    return target.fetch(internal);
  };

  return {
    home: input.home,
    version: input.version,
    squawkPort: () => input.squawkPort?.(),
    isHostedMode: input.isHostedMode,
    settingsAdmin: input.settingsAdmin ?? (() => false),
    fetchApp,
    server,
  };
}

function errorText(error: unknown): string {
  if (error instanceof Error) return error.message;
  try {
    return String(error);
  } catch {
    return 'a thrown value with no string form';
  }
}

function validateBundleSubApp(route: HttpBundleRouteDefinition, subApp: unknown): Hono<any, any, any> {
  if ((typeof subApp === 'object' || typeof subApp === 'function') && subApp !== null && typeof (subApp as PromiseLike<unknown>).then === 'function') {
    // Consume any rejection from a JS plugin that returned a Promise/thenable so Node never terminates on unhandledRejection.
    void Promise.resolve(subApp).catch(() => undefined);
    throw new Error(`HTTP route bundle '${route.id}' createRoutes() must be synchronous and return a Hono instance.`);
  }
  if (typeof subApp !== 'object' || subApp === null || !Array.isArray((subApp as Hono).routes)) {
    throw new Error(`HTTP route bundle '${route.id}' createRoutes() must return a Hono instance.`);
  }
  const app = subApp as Hono<any, any, any>;
  for (const entry of app.routes) {
    if (entry.method === 'ALL' && (entry.path === '*' || entry.path === '/*')) {
      throw new Error(`HTTP route bundle '${route.id}' cannot register a root wildcard handler ('${entry.path}').`);
    }
  }
  return app;
}

function bundledHttpRouteIds(): ReadonlySet<string> {
  const ids = new Set<string>();
  for (const plugin of pluginLoadReport().loaded) {
    if (plugin.source !== 'bundled') continue;
    for (const id of plugin.contributions.httpRoutes) ids.add(id);
  }
  return ids;
}

function joinMountedPath(prefix: string, path: string): string {
  return path === '/' ? prefix : `${prefix}${path}`;
}

/**
 * Mount project-scoped and workspace-scoped plugin route bundles onto `v1` and `workspaceV1`
 * AFTER those sub-apps fix their `AppType` types and BEFORE `app.route(...)` mounts them.
 * That preserves single-pass project scope resolution (one `resolveProjectScope` per request),
 * enforces unavailable-store and admission guards on every bundle route (including `.all()`),
 * and isolates non-bundled (host) bundle factory failures so a broken host plugin never aborts
 * cockpit startup.
 */
export function mountPluginRouteBundles(input: MountPluginRouteBundlesInput): void {
  const pluginHttpRoutes = input.httpRoutes ?? (httpRoutesSealed() ? registeredHttpRoutes() : []);
  const bundles = pluginHttpRoutes.filter(isHttpBundleRoute);
  if (bundles.length === 0) return;

  const routeContext = buildRouteContext(input.app, input, input.server);
  const bundledIds = bundledHttpRouteIds();
  const warn = input.warn ?? ((line: string) => { process.stderr.write(`${line}\n`); });

  for (const route of bundles) {
    let subApp: Hono<any, any, any>;
    try {
      subApp = validateBundleSubApp(route, route.createRoutes(routeContext));
    } catch (error) {
      if (bundledIds.has(route.id)) throw error;
      warn(`[hsq] plugin HTTP route bundle "${route.id}" skipped: ${errorText(error)}`);
      continue;
    }

    if (route.scope === 'project') {
      const before = input.v1.routes.length;
      input.v1.route('/', subApp);
      for (const mounted of input.v1.routes.slice(before)) {
        for (const prefix of [input.v1Prefix, input.v1ScopedPrefix]) {
          input.onProjectRouteMounted?.(`${mounted.method} ${joinMountedPath(prefix, mounted.path)}`);
        }
      }
    } else {
      input.workspaceV1.route('/', subApp);
    }
  }
}

/**
 * Middleware gates for plugin HTTP handlers that opt out of global 32 MiB body buffering
 * (`managesBodyLimit`) or main-server response compression (`skipCompression`), decided from
 * Hono's own `matchedRoutes(c)` so exemptions never disagree with Hono's router.
 */
export function createPluginHandlerMiddlewareGates() {
  const managedBodyLimitHandlers = new Set<unknown>();
  const skipCompressionHandlers = new Set<unknown>();
  const bypassWhenMatched = (
    handlers: ReadonlySet<unknown>,
    middleware: MiddlewareHandler,
  ): MiddlewareHandler => (c, next) => {
    // Only exempt when the first terminal route handler (arity < 2, i.e. not a `(c, next)`
    // middleware) is one of the registered plugin handlers, so a wildcard plugin pattern
    // overlapping an earlier core route never strips the global cap from that core route.
    const firstHandler = matchedRoutes(c).find((route) => route.handler.length < 2);
    return firstHandler !== undefined && handlers.has(firstHandler.handler)
      ? next()
      : middleware(c, next);
  };
  return {
    bypassCompression: (middleware: MiddlewareHandler) => bypassWhenMatched(skipCompressionHandlers, middleware),
    bypassBodyLimit: (middleware: MiddlewareHandler) => bypassWhenMatched(managedBodyLimitHandlers, middleware),
    onManagedBodyLimitMounted: (handler: unknown) => { managedBodyLimitHandlers.add(handler); },
    onSkipCompressionMounted: (handler: unknown) => { skipCompressionHandlers.add(handler); },
  };
}

/**
 * Mount single-path plugin HTTP handlers (hearsay-tools/squawk#4402) outside the `AppType` RPC
 * chain, after the global `/api/*` request-origin guard and before the SPA catch-all.
 */
export function mountPluginHttpRoutes(input: MountPluginHttpHandlersInput): (path: string, method?: string) => boolean {
  const pluginHttpRoutes = input.httpRoutes ?? (httpRoutesSealed() ? registeredHttpRoutes() : []);
  const handlers = pluginHttpRoutes.filter((route) => !isHttpBundleRoute(route));
  if (handlers.length === 0) return () => false;
  const mounted = new Map<string, { handler: unknown; settings: boolean }>();

  const routeContext = buildRouteContext(input.routed, input, input.server);
  for (const route of handlers) {
    const policy = settingsRoutePolicy(route.path);
    const key = `${route.method} ${route.path}`;
    if (policy?.project) input.onProjectRouteMounted?.(key);
    const handler = (c: Context) => {
      if (policy?.admin && !routeContext.settingsAdmin()) return c.json({ error: 'Run hsq remote-settings enable on the host.' }, 409);
      return route.handle(c.req.raw, routeContext);
    };
    // Bundles are mounted only after setup. Unlike a navigation link, a
    // project section must reach this handler for every possible project id.
    const shadowed = policy?.project && input.routed.routes.some(earlier =>
      !input.settingsMiddleware?.has(earlier.handler) && (earlier.method === route.method || earlier.method === 'ALL')
      && overlapsSettingsPath(earlier.path, route.path));
    if (!shadowed) mounted.set(key, { handler, settings: !!policy });
    if (route.managesBodyLimit) input.onManagedBodyLimitMounted?.(handler);
    if (route.skipCompression) input.onSkipCompressionMounted?.(handler);
    if (route.method === 'ALL') input.routed.all(route.path, handler);
    else input.routed.on(route.method, route.path, handler);
  }
  // Resolve only after mounting finishes: Hono freezes its router on the first match.
  // Hono wraps sub-app error boundaries in two-argument handlers. For settings
  // skip only known middleware; leave navigation's existing matching rule intact.
  return (path, method = 'GET') => {
    const expected = mounted.get(`${method} ${path}`);
    if (!expected) return false;
    const matches = input.routed.router.match(method, path.replace('/:projectId/', '/default/'))[0];
    const first = matches.find(([[handler]]) => expected.settings
      ? !input.settingsMiddleware?.has(handler) : handler.length < 2);
    return first?.[0][0] === expected.handler;
  };
}
