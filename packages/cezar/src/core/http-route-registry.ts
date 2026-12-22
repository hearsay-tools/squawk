/**
 * Plugin HTTP route registry for bundled features and plugins (hearsay-tools/squawk#4402,
 * hearsay-tools/squawk#4441). Follows the register → seal → read lifecycle of `core/registry.ts`.
 * Routes mounted here sit outside `AppType` RPC inference, behind the global `/api/*`
 * request-origin guard and before the SPA catch-all.
 */
import type { Hono } from 'hono';
import type { Home } from '../home/home.ts';
import { createKeyedRegistry, detachedChecksActive } from './registry.ts';
import type { ServerPluginContext } from './server-hook-registry.ts';

export const HTTP_ROUTE_METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'ALL'] as const;
export type HttpRouteMethod = typeof HTTP_ROUTE_METHODS[number];

export const HTTP_ROUTE_SCOPES = ['project', 'workspace'] as const;
export type HttpRouteScope = typeof HTTP_ROUTE_SCOPES[number];

export interface HttpRouteContext {
  readonly settingsAdmin: () => boolean;
  readonly home: Home;
  readonly version: string;
  readonly squawkPort: () => number | undefined;
  readonly isHostedMode: () => boolean;
  /** Invoke the cockpit HTTP app in-process (synthetic loopback Host, no Origin). */
  fetchApp(request: Request): Promise<Response>;
  /** Shared cockpit server context (hearsay-tools/squawk#4442, hearsay-tools/squawk#4540). */
  readonly server?: ServerPluginContext | undefined;
}

export interface HttpHandlerRouteDefinition {
  readonly kind?: 'handler' | undefined;
  readonly id: string;
  readonly method: HttpRouteMethod;
  /** Must start with `/api/v1/`. */
  readonly path: string;
  /**
   * When true, the global 32 MiB `bodyLimit` middleware skips this path so the route handler
   * enforces auth and its own streaming body cap before buffering request bytes.
   */
  readonly managesBodyLimit?: boolean | undefined;
  /**
   * When true, the main server's response-compression middleware skips this route so streaming
   * proxy responses are never buffered or re-compressed after the upstream applied `Accept-Encoding`.
   */
  readonly skipCompression?: boolean | undefined;
  handle(request: Request, context: HttpRouteContext): Response | Promise<Response>;
}

export interface HttpBundleRouteDefinition {
  readonly kind: 'bundle';
  readonly id: string;
  readonly scope: HttpRouteScope;
  /**
   * Build the Hono sub-app mounted under `/api/v1/p/:projectId` and `/api/v1` (when `scope` is
   * `'project'`) or under `/api/v1` only (when `scope` is `'workspace'`).
   */
  createRoutes(context: HttpRouteContext): Hono<any, any, any>;
}

export type HttpRouteDefinition = HttpHandlerRouteDefinition | HttpBundleRouteDefinition;

export function isHttpBundleRoute(route: HttpRouteDefinition): route is HttpBundleRouteDefinition {
  return route.kind === 'bundle';
}

const API_V1_PREFIX = '/api/v1/';

const routes = createKeyedRegistry<string, HttpRouteDefinition>({
  name: 'HTTP routes',
  bootHint: 'register every HTTP route, then call sealHttpRoutes() at the runtime boot boundary (boot.ts), or import a testkit that seals it.',
});

const claimedPaths = new Map<string, HttpHandlerRouteDefinition>();

/** The live handler routes, or none while detached registry checks run. */
export function claimedHttpHandlers(): HttpHandlerRouteDefinition[] {
  return detachedChecksActive() ? [] : [...claimedPaths.values()];
}

function checkHandlerShape(route: HttpHandlerRouteDefinition): void {
  if (!(HTTP_ROUTE_METHODS as readonly string[]).includes(route.method)) {
    throw new Error(`HTTP routes: '${route.id}' has unsupported method ${JSON.stringify(route.method)}.`);
  }
  if (typeof route.path !== 'string' || !route.path.startsWith(API_V1_PREFIX) || route.path.length <= API_V1_PREFIX.length) {
    throw new Error(`HTTP routes: '${route.id}' path must start with '${API_V1_PREFIX}', got ${JSON.stringify(route.path)}.`);
  }
  if (route.path === `${API_V1_PREFIX}*`) {
    throw new Error(`HTTP routes: '${route.id}' cannot register a root wildcard path ('${route.path}').`);
  }
  if (route.managesBodyLimit !== undefined && typeof route.managesBodyLimit !== 'boolean') {
    throw new Error(`HTTP routes: '${route.id}' managesBodyLimit must be a boolean.`);
  }
  if (route.skipCompression !== undefined && typeof route.skipCompression !== 'boolean') {
    throw new Error(`HTTP routes: '${route.id}' skipCompression must be a boolean.`);
  }
  if (typeof route.handle !== 'function') throw new Error(`HTTP routes: '${route.id}' needs a handle function.`);
}

function checkBundleShape(route: HttpBundleRouteDefinition): void {
  if (!(HTTP_ROUTE_SCOPES as readonly string[]).includes(route.scope)) {
    throw new Error(`HTTP routes: '${route.id}' has unsupported scope ${JSON.stringify(route.scope)}.`);
  }
  if (typeof route.createRoutes !== 'function') {
    throw new Error(`HTTP routes: '${route.id}' needs a createRoutes function.`);
  }
  if (route.createRoutes.constructor?.name === 'AsyncFunction') {
    throw new Error(`HTTP routes: '${route.id}' createRoutes must be synchronous.`);
  }
}

function checkShape(route: HttpRouteDefinition): void {
  if (typeof route !== 'object' || route === null) throw new Error('HTTP routes: a route definition must be an object.');
  if (typeof route.id !== 'string' || route.id.length === 0) throw new Error(`HTTP routes: invalid id ${JSON.stringify(route.id)}.`);
  if (route.kind === 'bundle') {
    checkBundleShape(route);
    return;
  }
  if (route.kind !== undefined && route.kind !== 'handler') {
    throw new Error(`HTTP routes: '${route.id}' has unsupported kind ${JSON.stringify(route.kind)}.`);
  }
  checkHandlerShape(route);
}

/** Throws what `registerHttpRoute` would throw, without writing. */
export function checkHttpRouteRegistration(route: HttpRouteDefinition): void {
  checkShape(route);
  routes.check(route.id, route);
  if (!isHttpBundleRoute(route) && !detachedChecksActive()) {
    const owner = claimedPaths.get(route.path);
    if (owner !== undefined && owner !== route) {
      throw new Error(`HTTP routes: path '${route.path}' is already registered by '${owner.id}'.`);
    }
  }
}

export function registerHttpRoute(route: HttpRouteDefinition): void {
  checkHttpRouteRegistration(route);
  routes.register(route.id, route);
  if (!isHttpBundleRoute(route)) claimedPaths.set(route.path, route);
}

export function sealHttpRoutes(): void { routes.seal(); }

/** Whether the registry is sealed. Never throws. */
export function httpRoutesSealed(): boolean { return routes.isSealed(); }

/** Registered plugin HTTP routes in registration order. Throws until sealed. */
export function registeredHttpRoutes(): HttpRouteDefinition[] {
  return routes.values();
}
