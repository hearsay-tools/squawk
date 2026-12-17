import { QueryClientContext } from '@tanstack/react-query'
import { useContext, useMemo, type ReactNode } from 'react'
import { useInRouterContext, useParams } from 'react-router'
import { useCockpitScreens } from '@/lib/capabilities'
import { TaskFileContext } from './file-links'

type ScopeProps = { runId: string; projectId?: string | undefined; screenRoutes?: readonly string[] | undefined; children: ReactNode }

export function TaskFileScope({ runId, projectId, children }: { runId: string; projectId?: string | undefined; children: ReactNode }) {
  return useContext(QueryClientContext) !== undefined
    ? <TaskFileScopeWithScreens runId={runId} projectId={projectId}>{children}</TaskFileScopeWithScreens>
    : <TaskFileScopeRoute runId={runId} projectId={projectId}>{children}</TaskFileScopeRoute>
}

function TaskFileScopeWithScreens({ runId, projectId, children }: Omit<ScopeProps, 'screenRoutes'>) {
  const screens = useCockpitScreens()
  const screenRoutes = useMemo(() => {
    const routes = screens?.map((screen) => screen.route)
    return routes && routes.length > 0 ? routes : undefined
  }, [screens])
  return <TaskFileScopeRoute runId={runId} projectId={projectId} screenRoutes={screenRoutes}>{children}</TaskFileScopeRoute>
}

function TaskFileScopeRoute({ runId, projectId, screenRoutes, children }: ScopeProps) {
  return useInRouterContext() && !projectId
    ? <ScopedTaskFiles runId={runId} screenRoutes={screenRoutes}>{children}</ScopedTaskFiles>
    : <ProvideTaskFiles runId={runId} projectId={projectId} screenRoutes={screenRoutes}>{children}</ProvideTaskFiles>
}

function ScopedTaskFiles({ runId, screenRoutes, children }: Omit<ScopeProps, 'projectId'>) {
  // File links use the run’s route owner, never ambient viewer scope.
  // A route without a project stays unscoped so owner resolution remains possible.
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
