import type { QueryClient } from '@tanstack/react-query'
import type { HealthResponse, ProjectsResponse } from '@open-mercato/cezar-api-client'
import { getApiScope } from '@open-mercato/cezar-api-client/utils/project-scope'
import { queryKeys, workspaceQueryKeys } from './query-keys'

export function bootProjectOf(queryClient: QueryClient): string | undefined {
  const registry = queryClient.getQueryData<ProjectsResponse>(workspaceQueryKeys.projects)
  if (registry?.bootProject === null) return undefined
  if (typeof registry?.bootProject === 'string' && registry.bootProject !== '') return registry.bootProject
  return queryClient.getQueryData<HealthResponse>(queryKeys.health)?.bootProject ?? undefined
}

/** Resolve cache scope(s) for an event's `project` stamp: canonical single key when mounted
 *  (normalizing `'default'` to the boot slug), bridging `[boot, 'default']` only when unmounted. */
export function projectCacheScopes(client: QueryClient, project: string): string[] {
  const boot = bootProjectOf(client)
  const canonical = project === 'default' ? (boot ?? project) : project
  if (getApiScope() !== null) return [canonical]
  return boot && (project === boot || project === 'default') ? [boot, 'default'] : [project]
}

/** Both the DELETE response and the stream can arrive first. Clear the active host’s aliases
 * before navigation, without touching a different host that happens to use the same slug. */
export function dropProjectFromCache(client: QueryClient, id: string): void {
  client.setQueryData<ProjectsResponse>(workspaceQueryKeys.projects, current => current && ({
    ...current,
    bootProject: current.bootProject === id ? null : current.bootProject,
    projects: current.projects.filter(project => project.id !== id),
  }))
  client.setQueryData<HealthResponse>(queryKeys.health, current => current && ({
    ...current,
    ...(current.bootProject === id ? { bootProject: null, repoRoot: null, repo: null, forge: null } : {}),
    projects: current.projects?.filter(project => project.id !== id),
  }))
}
