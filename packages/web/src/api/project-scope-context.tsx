import { createContext, useContext, useLayoutEffect, useMemo, type ReactNode } from 'react'

import { API_PREFIX, getApiBaseUrl, getApiScope, setApiScope } from '@open-mercato/cezar-api-client/utils/project-scope'

/**
 * The React face of the project scope: components read `{projectId, apiBase}` from context,
 * and `ProjectScopeProvider` keeps the module-level client seam (`project-scope.ts`) in sync.
 * Every routed `/p/:projectId` page mounts the provider with its real project id (boot included);
 * `null` is only the unmounted/workspace fallback.
 */
export interface ProjectScope {
  /** The registered project id from the URL, or null when unmounted / on workspace routes. */
  projectId: string | null
  /** `/api/p/<id>` when scoped, `/api` when unmounted — for the rare caller that builds URLs itself. */
  apiBase: string
}

const UNSCOPED: ProjectScope = { projectId: null, apiBase: API_PREFIX }

export const ProjectScopeContext = createContext<ProjectScope>(UNSCOPED)

/** The active scope. Outside a provider this returns the unmounted/workspace fallback (`null`). */
export function useProjectScope(): ProjectScope {
  return useContext(ProjectScopeContext)
}

/**
 * Bind the module API scope before children derive query keys. Reassert after mount; reset only
 * on real unmount, never during a project-change cleanup.
 */
export function ProjectScopeProvider({
  projectId,
  children,
}: {
  projectId: string | null
  children: ReactNode
}) {
  if (getApiScope() !== projectId) setApiScope(projectId)

  useLayoutEffect(() => {
    setApiScope(projectId)
  }, [projectId])

  // Unmount only — see the note above on why this cannot be the cleanup of the effect above, and
  // why both are layout effects: destroys run before creates, so the re-created `[projectId]`
  // effect re-asserts the scope after this one nulled it, and the whole exchange happens in the
  // layout phase — before the passive effects where every request of the commit is made.
  useLayoutEffect(() => () => setApiScope(null), [])

  const baseUrl = getApiBaseUrl()
  const value = useMemo<ProjectScope>(
    // Built from the same prefix the request path uses — the version and host base are one fact.
    () => (
      projectId === null
        ? { projectId: null, apiBase: `${baseUrl}${API_PREFIX}` }
        : { projectId, apiBase: `${baseUrl}${API_PREFIX}/p/${encodeURIComponent(projectId)}` }
    ),
    [baseUrl, projectId],
  )
  return <ProjectScopeContext.Provider value={value}>{children}</ProjectScopeContext.Provider>
}
