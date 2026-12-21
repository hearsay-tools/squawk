import type { HealthResponse } from '@open-mercato/cezar-api-client'
import { QueryClientContext, type QueryClient } from '@tanstack/react-query'
import { useCallback, useContext, useMemo, useSyncExternalStore, type ReactNode } from 'react'
import { useInRouterContext, useParams } from 'react-router'
import { workspaceQueryKeys } from '@/api/query-keys'
import { TaskFileContext } from './file-links'

type ScopeProps = { runId: string; projectId?: string | undefined; screenRoutes?: readonly string[] | undefined; children: ReactNode }

const NOOP_UNSUBSCRIBE = () => {}

function readCachedScreens(queryClient: QueryClient | undefined): HealthResponse['cockpitScreens'] {
  return queryClient?.getQueryData<HealthResponse>(workspaceQueryKeys.health)?.cockpitScreens
}

export function TaskFileScope({ runId, projectId, children }: { runId: string; projectId?: string | undefined; children: ReactNode }) {
  const queryClient = useContext(QueryClientContext)
  const subscribe = useCallback(
    (onStoreChange: () => void) => {
      if (!queryClient) return NOOP_UNSUBSCRIBE
      return queryClient.getQueryCache().subscribe((event) => {
        const key = event.query.queryKey
        if (key.length === 2 && key[0] === workspaceQueryKeys.health[0] && key[1] === workspaceQueryKeys.health[1]) onStoreChange()
      })
    },
    [queryClient],
  )
  const getSnapshot = useCallback(() => readCachedScreens(queryClient), [queryClient])
  const screens = useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
  const screenRoutes = useMemo(() => {
    const routes = screens?.map((screen) => screen.route)
    return routes && routes.length > 0 ? routes : undefined
  }, [screens])
  return useInRouterContext() && !projectId
    ? <ScopedTaskFiles runId={runId} screenRoutes={screenRoutes}>{children}</ScopedTaskFiles>
    : <ProvideTaskFiles runId={runId} projectId={projectId} screenRoutes={screenRoutes}>{children}</ProvideTaskFiles>
}

function ScopedTaskFiles({ runId, screenRoutes, children }: Omit<ScopeProps, 'projectId'>) {
  // File links use the run’s route owner, never ambient viewer scope.
  // A route without a project stays unscoped rather than guessing the owner.
  const { projectId } = useParams<{ projectId?: string | undefined }>()
  return <ProvideTaskFiles runId={runId} projectId={projectId} screenRoutes={screenRoutes}>{children}</ProvideTaskFiles>
}

function ProvideTaskFiles({ runId, projectId, screenRoutes, children }: ScopeProps) {
  const value = useMemo(
    () => ({ runId, ...(projectId ? { projectId } : {}), ...(screenRoutes ? { screenRoutes } : {}) }),
    [runId, projectId, screenRoutes],
  )
  return <TaskFileContext.Provider value={value}>{children}</TaskFileContext.Provider>
}
