import { QueryClientContext } from '@tanstack/react-query'
import { useContext, useMemo, type ReactNode } from 'react'
import { useInRouterContext, useParams } from 'react-router'
import { useCockpitScreens } from '@/lib/capabilities'
import { TaskFileContext } from './file-links'

export function TaskFileScope({ runId, projectId, children }: { runId: string; projectId?: string | undefined; children: ReactNode }) {
  const hasQueryClient = useContext(QueryClientContext) !== undefined
  return hasQueryClient
    ? <TaskFileScopeWithScreens runId={runId} projectId={projectId}>{children}</TaskFileScopeWithScreens>
    : <TaskFileScopeBase runId={runId} projectId={projectId}>{children}</TaskFileScopeBase>
}

function TaskFileScopeWithScreens({ runId, projectId, children }: { runId: string; projectId?: string | undefined; children: ReactNode }) {
  const screens = useCockpitScreens()
  const screenRoutes = useMemo(() => {
    const routes = screens?.map((screen) => screen.route)
    return routes && routes.length > 0 ? routes : undefined
  }, [screens])
  return <TaskFileScopeBase runId={runId} projectId={projectId} screenRoutes={screenRoutes}>{children}</TaskFileScopeBase>
}

function TaskFileScopeBase({ runId, projectId, screenRoutes, children }: {
  runId: string
  projectId?: string | undefined
  screenRoutes?: readonly string[] | undefined
  children: ReactNode
}) {
  const routed = useInRouterContext()
  const value = useMemo(
    () => ({ runId, ...(projectId ? { projectId } : {}), ...(screenRoutes ? { screenRoutes } : {}) }),
    [runId, projectId, screenRoutes],
  )
  return routed && !projectId
    ? <ScopedTaskFiles runId={runId} screenRoutes={screenRoutes}>{children}</ScopedTaskFiles>
    : <TaskFileContext.Provider value={value}>{children}</TaskFileContext.Provider>
}

function ScopedTaskFiles({ runId, screenRoutes, children }: {
  runId: string
  screenRoutes?: readonly string[] | undefined
  children: ReactNode
}) {
  // File links use the run’s route owner, never ambient viewer scope.
  // A route without a project stays unscoped so owner resolution remains possible.
  const { projectId } = useParams<{ projectId?: string | undefined }>()
  const value = useMemo(
    () => ({ runId, ...(projectId ? { projectId } : {}), ...(screenRoutes ? { screenRoutes } : {}) }),
    [runId, projectId, screenRoutes],
  )
  return <TaskFileContext.Provider value={value}>{children}</TaskFileContext.Provider>
}
