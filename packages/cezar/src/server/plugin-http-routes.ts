import type { Context, Hono } from 'hono';
import {
  httpRoutesSealed,
  isHttpBundleRoute,
  registeredHttpRoutes,
  type HttpBundleRouteDefinition,
  type HttpRouteBundleContext,
  type HttpRouteDefinition,
} from '../core/http-route-registry.ts';
import type { ServerPluginContext } from '../core/server-hook-registry.ts';
import type { Home } from '../home/home.ts';
import { pluginLoadReport } from '../plugin/loader.ts';
import type { ProjectApiEnv } from './server-types.ts';

export interface MountPluginHttpRoutesBaseInput {
  home: Home;
  version: string;
  squawkPort?: (() => number | undefined) | undefined;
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
  /** Shared cockpit server context forwarded to handler routes. */
  server?: ServerPluginContext | undefined;
}

/**
 * Compile a Hono route path pattern (exact path, `:param` segments, and optional trailing `*`
 * wildcard) into a segment-boundary pathname matcher.
 */
export function compileHttpRoutePattern(pattern: string): (pathname: string) => boolean {
  const segments = pattern.split('/');
  const trailingWildcard = segments[segments.length - 1] === '*';
  const fixedSegments = trailingWildcard ? segments.slice(0, -1) : segments;

  return (pathname: string): boolean => {
    const parts = pathname.split('/');
    if (parts.includes('..')) return false;
    if (trailingWildcard) {
      if (parts.length < fixedSegments.length) return false;
    } else if (parts.length !== fixedSegments.length) {
      return false;
    }
    for (let i = 0; i < fixedSegments.length; i++) {
      const expected = fixedSegments[i]!;
      const actual = parts[i]!;
      if (expected.startsWith(':') || expected === '*') {
        if (actual.length === 0) return false;
        continue;
      }
      if (actual !== expected) return false;
    }
    return true;
  };
}

/**
 * Predicate matching requests whose plugin route manages its own streaming body limit (exact
 * paths such as `/api/v1/mcp` or path patterns such as `/api/v1/hosts/:hostId/api/v1/*`), so
 * the global 32 MiB `bodyLimit` middleware skips them without buffering request bytes.
 */
export function pluginManagedBodyLimitMatcher(
  httpRoutes?: readonly HttpRouteDefinition[],
): (pathname: string, method?: string) => boolean {
  const routes = httpRoutes ?? (httpRoutesSealed() ? registeredHttpRoutes() : []);
  const entries: Array<{ method: string; matchesPath: (pathname: string) => boolean }> = [];
  for (const route of routes) {
    if (!isHttpBundleRoute(route) && route.managesBodyLimit) {
      entries.push({
        method: route.method,
        matchesPath: compileHttpRoutePattern(route.path),
      });
    }
  }
  if (entries.length === 0) return () => false;
  return (pathname: string, method?: string): boolean => {
    const upperMethod = method?.toUpperCase();
    for (const entry of entries) {
      if (upperMethod !== undefined && entry.method !== 'ALL' && entry.method !== upperMethod) {
        continue;
      }
      if (entry.matchesPath(pathname)) return true;
    }
    return false;
  };
}

function buildRouteContext(target: Hono, input: MountPluginHttpRoutesBaseInput, server?: ServerPluginContext): HttpRouteBundleContext {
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
 * Mount single-path plugin HTTP handlers (hearsay-tools/squawk#4402) outside the `AppType` RPC
 * chain, after the global `/api/*` request-origin guard and before the SPA catch-all.
 */
export function mountPluginHttpRoutes(input: MountPluginHttpHandlersInput): void {
  const pluginHttpRoutes = input.httpRoutes ?? (httpRoutesSealed() ? registeredHttpRoutes() : []);
  const handlers = pluginHttpRoutes.filter((route) => !isHttpBundleRoute(route));
  if (handlers.length === 0) return;

  const routeContext = buildRouteContext(input.routed, input, input.server);
  for (const route of handlers) {
    const handler = (c: Context) => route.handle(c.req.raw, routeContext);
    if (route.method === 'ALL') input.routed.all(route.path, handler);
    else input.routed.on(route.method, route.path, handler);
  }
}
