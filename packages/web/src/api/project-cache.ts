import type { QueryClient } from '@tanstack/react-query'
import type { HealthResponse, ProjectsResponse } from '@open-mercato/cezar-api-client'
import { queryKeys, workspaceQueryKeys } from './query-keys'

export function bootProjectOf(queryClient: QueryClient): string | undefined {
  // Registry first: sidebar groups key boot as `'default'` from `projects.bootProject`, and
  // that cache is workspace-led. Health is scope-led, so a mounted non-boot project reads a
  // different entry than the unscoped bootstrap — fall back to `'default'` health last.
  const registry = queryClient.getQueryData<ProjectsResponse>(workspaceQueryKeys.projects)
  if (registry?.bootProject === null) return undefined
  if (typeof registry?.bootProject === 'string' && registry.bootProject !== '') return registry.bootProject
  const healthBoot =
    queryClient.getQueryData<HealthResponse>(queryKeys.health)?.bootProject ??
    queryClient.getQueryData<HealthResponse>(['default', 'health'])?.bootProject
  return healthBoot ?? undefined
}

/** The boot project can have both explicitly addressed and unscoped readers. */
export function projectCacheScopes(client: QueryClient, project: string): string[] {
  const boot = bootProjectOf(client)
  return boot && (project === boot || project === 'default') ? [boot, 'default'] : [project]
}
