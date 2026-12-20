import type { ProjectContext, ProjectContexts } from './project-context.ts';

/**
 * Resolves with the context of `projectId` once `contexts` has built it: at once when it is built
 * already, else on the `onContextBuilt` call for it, which comes after the context is stored, so
 * `peek` finds it then. It subscribes before it reads `peek`, so no build falls between the two. A
 * build that fails never resolves it: the test's own timeout is the hang guard.
 */
export function contextBuilt(contexts: ProjectContexts, projectId: string): Promise<ProjectContext> {
  return new Promise(resolve => {
    const stop = contexts.onContextBuilt(ctx => {
      if (ctx.id !== projectId) return;
      stop();
      resolve(ctx);
    });
    const built = contexts.peek(projectId);
    if (built) { stop(); resolve(built); }
  });
}
