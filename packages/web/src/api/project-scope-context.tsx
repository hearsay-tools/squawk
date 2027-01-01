import { createContext, useContext, useLayoutEffect, useMemo, type ReactNode } from 'react'

import { API_PREFIX, getApiBaseUrl, getApiScope, queryScope, setApiScope } from '@open-mercato/cezar-api-client/utils/project-scope'
import { hostApiBase } from './client-core'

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
  /**
   * The host that everything in this scope belongs to, for a decision of another host on Tower.
   * Absent is the active host: this server, or the host of the `/h/<host>/` page.
   */
  hostId?: string | undefined
}

const UNSCOPED: ProjectScope = { projectId: null, apiBase: API_PREFIX }

export const ProjectScopeContext = createContext<ProjectScope>(UNSCOPED)

/** The active scope. Outside a provider this returns the unmounted/workspace fallback (`null`). */
export function useProjectScope(): ProjectScope {
  return useContext(ProjectScopeContext)
}

/**
 * The project that a component's requests and cache entries belong to. The shared query hooks use
 * it: the New task panel stands beside a page of another project or of none, and the module scope
 * belongs to that page.
 */
export function useQueryScope(): string {
  return useContext(ProjectScopeContext).projectId ?? queryScope()
}

/** The other host that a component's requests and cache entries belong to, or undefined for the active one. */
export function useHostScope(): string | undefined {
  return useContext(ProjectScopeContext).hostId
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

  return <ProjectScopeContext.Provider value={useScopeOf(projectId)}>{children}</ProjectScopeContext.Provider>
}

/** The scope of a part that stands beside the page. The module scope stays that of the page. */
export function BesideProjectScope({ projectId, hostId, children }: { projectId: string | null; hostId?: string | undefined; children: ReactNode }) {
  return <ProjectScopeContext.Provider value={useScopeOf(projectId, hostId)}>{children}</ProjectScopeContext.Provider>
}

function useScopeOf(projectId: string | null, hostId?: string): ProjectScope {
  const baseUrl = getApiBaseUrl()
  return useMemo<ProjectScope>(
    // Built from the same prefix the request path uses — the version and host base are one fact.
    () => (
      projectId === null
        ? { projectId: null, apiBase: `${baseUrl}${API_PREFIX}` }
        : hostId !== undefined
        ? { projectId, hostId, apiBase: hostApiBase({ projectId, hostId }) }
        : { projectId, apiBase: `${baseUrl}${API_PREFIX}/p/${encodeURIComponent(projectId)}` }
    ),
    [baseUrl, projectId, hostId],
  )
}
