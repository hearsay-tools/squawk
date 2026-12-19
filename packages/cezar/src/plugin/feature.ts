/** Shared services for bundled and external features. Keep the primary entry off Hono. */
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Hono, type Context, type Next } from 'hono';
import type { SessionRouteEnv } from '../core/session-route-registry.ts';
import type { ProjectApiEnv } from '../server/server-types.ts';

export { jsonZodValidator, paramZodValidator, queryZodValidator } from '../server/validators.ts';
export { artifactIndex, type ArtifactVersionGroup } from '../runs/artifact-index.ts';
export type { IndexedArtifact, ArtifactCursor } from '../runs/artifact-rows.ts';
export type { RunSummary } from '@open-mercato/cezar-contract/runs';
export { matchesRunSearch, RUN_SEARCH_FIELDS, type RunSearchField } from '@open-mercato/cezar-contract/run-search';

export type RouteContext = Context;
export type ProjectRouteContext = Context<ProjectApiEnv>;
export type SessionRouteContext = Context<SessionRouteEnv>;
export type RouteNext = Next;

export function createWorkspaceRoutes() {
  return new Hono();
}

export function createProjectRoutes() {
  return new Hono<ProjectApiEnv>();
}

export function createSessionRoutes() {
  return new Hono<SessionRouteEnv>();
}

/** Resolve `entryPath` and optional built `stylePath` for a bundled feature's `screen-src/components.tsx`. */
export function bundledComponentAssets(moduleUrl: string): { entryPath: string; stylePath?: string } {
  const source = moduleUrl.endsWith('.ts');
  const entryPath = fileURLToPath(new URL(source ? './screen-src/components.tsx' : './components.mjs', moduleUrl));
  const stylePath = fileURLToPath(new URL('./components.css', moduleUrl));
  return { entryPath, ...(!source && existsSync(stylePath) ? { stylePath } : {}) };
}
