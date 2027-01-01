import type { Hono } from 'hono';
import type { BlankEnv, BlankInput, MergeSchemaPath } from 'hono/types';
import type { HealthResponse } from '@open-mercato/cezar-contract/health';
import type { createCockpitScreenRoutes } from './cockpit-screen-serve.ts';
import type { createForgeRoutes } from './forge-routes.ts';
import type { createHomeRecoveryRoutes } from './home-recovery-routes.ts';
import type { createUpdateGuidanceRoutes } from './update-guidance-routes.ts';
import type { createLiveRoutes } from './live-routes.ts';
import type { createGithubLoginRoutes } from './github-login-routes.ts';
import type { createModelsRoutes } from './models-routes.ts';
import type {
  createAgentConfigRoutes,
  createConfigRoutes,
  createPlanRoutes,
  createSkillsRoutes,
  createSseRoutes,
  createUiStateRoutes,
  createWorkflowsRoutes,
} from './project-settings-routes.ts';
import type { createPluginMarketplaceRoutes } from './plugin-marketplace-routes.ts';
import type { createProjectsRoutes } from './projects-routes.ts';
import type { createProviderSignInRoutes } from './provider-sign-in-routes.ts';
import type { createAgentProfilesRoutes, createProvidersRoutes } from './providers-routes.ts';
import type { createOpenTargetsRoutes, createRepoRoutes, createWorktreesRoutes } from './repo-routes.ts';
import type { createRunnersRoutes } from './runners-routes.ts';
import type { createRunsRoutes } from './runs-routes.ts';
import type { createSessionContextRoutes } from './session-context-routes.ts';
import type { createWorkspaceIdentityRoutes } from './workspace-identity-routes.ts';
import type {
  createFsBrowseRoutes,
  createRunsIndexRoutes,
  createWorkspaceConfigRoutes,
  createWorkspaceEventsRoutes,
} from './workspace-routes.ts';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type RouteSchemaOf<T> = T extends Hono<any, infer S, any> ? S : never;
type Mounted<T, Prefix extends string> = MergeSchemaPath<RouteSchemaOf<T>, Prefix>;

type HealthRouteSchema = {
  '/health': {
    $get: {
      input: BlankInput;
      output: HealthResponse;
      outputFormat: 'json';
      status: 200;
    };
  };
};

type MountedProjectRoutes<Prefix extends string> =
  & Mounted<ReturnType<typeof createSkillsRoutes>, Prefix>
  & Mounted<ReturnType<typeof createUiStateRoutes>, Prefix>
  & Mounted<ReturnType<typeof createWorkflowsRoutes>, Prefix>
  & Mounted<ReturnType<typeof createPlanRoutes>, Prefix>
  & Mounted<ReturnType<typeof createRunsRoutes>, Prefix>
  & Mounted<ReturnType<typeof createOpenTargetsRoutes>, Prefix>
  & Mounted<ReturnType<typeof createWorktreesRoutes>, Prefix>
  & Mounted<ReturnType<typeof createSseRoutes>, Prefix>
  & Mounted<ReturnType<typeof createForgeRoutes>, Prefix>
  & Mounted<ReturnType<typeof createRepoRoutes>, Prefix>
  & Mounted<ReturnType<typeof createConfigRoutes>, Prefix>
  & Mounted<ReturnType<typeof createAgentConfigRoutes>, Prefix>
  & Mounted<ReturnType<typeof createGithubLoginRoutes>, Prefix>
  & Mounted<ReturnType<typeof createSessionContextRoutes>, Prefix>;

type MountedWorkspaceRoutes<Prefix extends string> =
  & Mounted<ReturnType<typeof createCockpitScreenRoutes>, Prefix>
  & Mounted<ReturnType<typeof createLiveRoutes>, Prefix>
  & Mounted<ReturnType<typeof createHomeRecoveryRoutes>, Prefix>
  & Mounted<ReturnType<typeof createWorkspaceIdentityRoutes>, Prefix>
  & Mounted<ReturnType<typeof createUpdateGuidanceRoutes>, Prefix>
  & MergeSchemaPath<HealthRouteSchema, Prefix>
  & Mounted<ReturnType<typeof createRunnersRoutes>, Prefix>
  & Mounted<ReturnType<typeof createPluginMarketplaceRoutes>, Prefix>
  & Mounted<ReturnType<typeof createModelsRoutes>, Prefix>
  & Mounted<ReturnType<typeof createProvidersRoutes>, Prefix>
  & Mounted<ReturnType<typeof createProviderSignInRoutes>, Prefix>
  & Mounted<ReturnType<typeof createProjectsRoutes>, Prefix>
  & Mounted<ReturnType<typeof createAgentProfilesRoutes>, Prefix>
  & Mounted<ReturnType<typeof createWorkspaceConfigRoutes>, Prefix>
  & Mounted<ReturnType<typeof createFsBrowseRoutes>, Prefix>
  & Mounted<ReturnType<typeof createRunsIndexRoutes>, Prefix>
  & Mounted<ReturnType<typeof createWorkspaceEventsRoutes>, Prefix>;

/**
 * Type-only HTTP route table composed from the chained versioned family builders.
 * Named explicitly so `server.d.ts` does not inline-expand every route family twice (TS7056).
 * This module must introduce no runtime imports.
 */
export type AppType = Hono<
  BlankEnv,
  & MountedProjectRoutes<'/api/v1/p/:projectId'>
  & MountedProjectRoutes<'/api/v1'>
  & MountedWorkspaceRoutes<'/api/v1'>,
  '/'
>;
