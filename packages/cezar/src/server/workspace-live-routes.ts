import { Hono } from 'hono';
import { createHomeRecoveryRoutes } from './home-recovery-routes.ts';
import { createLiveRoutes, type LiveRouteDeps } from './live-routes.ts';
import type { ProjectContext } from './project-context.ts';
import { createWorkspaceIdentityRoutes } from './workspace-identity-routes.ts';

/** Workspace-only live families share the single mount and its trust boundary. */
export function createWorkspaceLiveRoutes<P extends Pick<ProjectContext, 'id' | 'store' | 'dataDir'> = ProjectContext>(
  live: LiveRouteDeps<P>,
  recovery: Parameters<typeof createHomeRecoveryRoutes>[0] & { version: string },
) {
  return new Hono()
    .route('/', createLiveRoutes(live))
    .route('/', createHomeRecoveryRoutes(recovery))
    .route('/', createWorkspaceIdentityRoutes({ home: recovery.home, version: recovery.version }));
}
