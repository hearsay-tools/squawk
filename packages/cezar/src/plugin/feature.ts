/** Shared project services for bundled and external features. Keep the primary entry off Hono. */
import { Hono } from 'hono';
import type { ProjectApiEnv } from '../server/server-types.ts';

export { queryZodValidator } from '../server/validators.ts';
export { artifactIndex, type ArtifactVersionGroup } from '../runs/artifact-index.ts';
export type { IndexedArtifact, ArtifactCursor } from '../runs/artifact-rows.ts';
export type { RunSummary } from '@open-mercato/cezar-contract/runs';
export { matchesRunSearch, RUN_SEARCH_FIELDS, type RunSearchField } from '@open-mercato/cezar-contract/run-search';

export function createProjectRoutes() {
  return new Hono<ProjectApiEnv>();
}
