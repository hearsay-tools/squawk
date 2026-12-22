/**
 * Process-wide sealed session-route registry (spec 2026-12-03-task-actors Decision 4).
 *
 * Bundled features (such as `features/conversations/` mounting `/api/v1/conversations`) register
 * loopback-only session route groups here. `CoreSessionController` mounts every registered group
 * behind its ADR 0046 loopback Host/Origin/Sec-Fetch-Site check, 43-char Bearer credential auth,
 * project lookup, admission fence, 1 MiB body limit and `delegationFailure` mapping.
 * When sealed with none, only core `/runs*` routes mount. Register first, seal at `boot.ts`, read.
 */
import type { Hono } from 'hono';
import type { ProviderStatusResponse } from '@open-mercato/cezar-contract/workspace';
import type { RunnerModelCatalog } from './runner-model-catalog.ts';
import type { Caller } from './session-credentials.ts';
import type { SessionProject } from './session-controller.ts';
import { createKeyedRegistry, detachedChecksActive } from './registry.ts';

/** Authenticated session route environment provided by `CoreSessionController`. */
export interface SessionRouteEnv {
  Variables: {
    caller: Caller;
    sessionProject: SessionProject;
  };
}

/** Narrow host interface a session-route plugin receives when mounted on `CoreSessionController`. */
export interface SessionRouteHost {
  projectFor(projectId: string): SessionProject | undefined;
  serialized<T>(key: string, operation: () => Promise<T>): Promise<T>;
  discovery?(): { models: Pick<RunnerModelCatalog, 'get'>; providers(): Promise<ProviderStatusResponse> } | undefined;
}

/** A feature route group mounted on `CoreSessionController`'s private loopback listener. */
export interface SessionRouteDefinition {
  readonly id: string;
  /** Mount prefix under `/api/v1/` (for example `/api/v1/conversations`). */
  readonly prefix: string;
  createRoutes(host: SessionRouteHost): Hono<SessionRouteEnv>;
}

const RESERVED_PREFIX_ROOTS = ['/api/v1/runs', '/api/v1/run-summaries', '/api/v1/discover', '/api/v1/p'] as const;
const SESSION_PREFIX_RE = /^\/api\/v1\/[a-z0-9][a-z0-9-]*(?:\/[a-z0-9][a-z0-9-]*)*$/;

function isReservedPrefix(prefix: string): boolean {
  if (prefix === '/api/v1') return true;
  return RESERVED_PREFIX_ROOTS.some(reserved => prefix === reserved || prefix.startsWith(`${reserved}/`));
}

const routes = createKeyedRegistry<string, SessionRouteDefinition>({
  name: 'Session routes',
  bootHint: 'register every session route, then call sealSessionRoutes() at the runtime boot boundary (boot.ts), or import a testkit that seals it.',
});
const prefixOwners = new Map<string, SessionRouteDefinition>();

function checkShape(definition: SessionRouteDefinition): void {
  if (typeof definition !== 'object' || definition === null) {
    throw new Error('Session routes: a route definition must be an object.');
  }
  if (typeof definition.id !== 'string' || definition.id.length === 0) {
    throw new Error(`Session routes: invalid id ${JSON.stringify(definition.id)}.`);
  }
  if (typeof definition.prefix !== 'string' || !SESSION_PREFIX_RE.test(definition.prefix) || isReservedPrefix(definition.prefix)) {
    throw new Error(`Session routes: '${definition.id}' has invalid prefix ${JSON.stringify(definition.prefix)}.`);
  }
  if (typeof definition.createRoutes !== 'function') {
    throw new Error(`Session routes: '${definition.id}' needs a createRoutes function.`);
  }
}

function checkPrefixConflict(definition: SessionRouteDefinition): void {
  if (detachedChecksActive()) return;
  const owner = prefixOwners.get(definition.prefix);
  if (owner && owner !== definition) {
    throw new Error(`Session routes: prefix '${definition.prefix}' is already registered by '${owner.id}'.`);
  }
}

/** Throws what `registerSessionRoute` would throw, without writing. */
export function checkSessionRouteRegistration(definition: SessionRouteDefinition): void {
  checkShape(definition);
  routes.check(definition.id, definition);
  checkPrefixConflict(definition);
}

export function registerSessionRoute(definition: SessionRouteDefinition): void {
  checkShape(definition);
  routes.check(definition.id, definition);
  checkPrefixConflict(definition);
  routes.register(definition.id, definition);
  prefixOwners.set(definition.prefix, definition);
}

export function sealSessionRoutes(): void { routes.seal(); }

/** Whether the registry is sealed. Never throws. */
export function sessionRoutesSealed(): boolean { return routes.isSealed(); }

/** Registered session route definitions in registration order. Throws until sealed. */
export function registeredSessionRoutes(): SessionRouteDefinition[] {
  return routes.values();
}
