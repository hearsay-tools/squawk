/** Shared services for bundled and external features. Keep the primary entry off Hono. */
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Hono, type Context, type Next } from 'hono';
import { openQuestionCardAsk, pendingAskOf, type AskContent } from '@open-mercato/cezar-contract/pending-ask';
import type { ApiRun } from '@open-mercato/cezar-contract/runs';
import { asksQuestion } from '@open-mercato/cezar-contract/waiting-on';
import type { SessionRouteEnv } from '../core/session-route-registry.ts';
import { deriveRunContextEvents } from '../runs/event-history.ts';
import type { RunAccess, RunLookup } from '../runs/ports.ts';
import type { RunRecord } from '../runs/store.ts';
import type { ProjectApiEnv } from '../server/server-types.ts';
import { projectStatus } from '../task-cli/projections.ts';

export { jsonZodValidator, paramZodValidator, queryZodValidator } from '../server/validators.ts';
export { artifactIndex, type ArtifactVersionGroup } from '../runs/artifact-index.ts';
export type { IndexedArtifact, ArtifactCursor } from '../runs/artifact-rows.ts';
export type { RunSummary } from '@open-mercato/cezar-contract/runs';
export { cockpitNoteEventSchema, runIdParamSchema, type CockpitNotePayload, type RunEvent } from '@open-mercato/cezar-contract/events';
export { setTaskOption } from '../runs/task-options.ts';
export { compareSemVer, parseSemVer, type SemVer } from './semver.ts';
export { projectPluginData } from '../workspace/project-plugin-data.ts';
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

/**
 * The files of a plugin's cockpit components, for `registerCockpitComponent`. Pass `import.meta.url`
 * of your entry module: beside it, a built plugin has `components.mjs` and, when it has styles,
 * `components.css`. An entry that runs from TypeScript source has `screen-src/components.tsx`.
 */
export function componentAssets(moduleUrl: string): { entryPath: string; stylePath?: string } {
  const source = moduleUrl.endsWith('.ts');
  const entryPath = fileURLToPath(new URL(source ? './screen-src/components.tsx' : './components.mjs', moduleUrl));
  const stylePath = fileURLToPath(new URL('./components.css', moduleUrl));
  return { entryPath, ...(!source && existsSync(stylePath) ? { stylePath } : {}) };
}

/**
 * A task as `hsq task status` prints it, for text or data that leaves the cockpit. `url` is the
 * task's page; `question` is what the task waits on, from `openTaskQuestion`.
 */
export function taskStatus(run: RunRecord, url: string, question?: AskContent) {
  return projectStatus(run as unknown as ApiRun, url, question);
}

/**
 * The question a task waits on, from its open question card or else from its transcript, or
 * undefined when it waits on none. The card is read when you call this, before the first await. A
 * transcript that cannot be read answers undefined.
 */
export async function openTaskQuestion(
  store: RunLookup & { readonly claims: Pick<RunAccess, 'sourceDataDir'> },
  runId: string,
): Promise<AskContent | undefined> {
  const run = store.getRun(runId);
  if (!run) return undefined;
  const card = openQuestionCardAsk(run);
  if (card || !asksQuestion(run)) return card;
  try {
    return pendingAskOf((await deriveRunContextEvents(store.claims.sourceDataDir(runId), runId)).contextEvents);
  } catch {
    return undefined;
  }
}
