import { useCallback, useEffect, useRef } from 'react'
import { useLocation } from 'react-router'
import type { ProjectsResponse } from '@open-mercato/cezar-api-client'

import { ProjectScopeContext } from '@/api/project-scope-context'
import { NewTaskRoute } from '@/routes/new-task'
import { getActiveHostId } from '@/lib/host-context'
import { API_PREFIX, getApiBaseUrl } from '@open-mercato/cezar-api-client/utils/project-scope'
import { useNavigate } from '@/lib/project-router'
import { shellRoute } from '@/lib/app-shell-route'
import { defaultNewTaskProject } from '@/routes/global-tasks-states'
import { OPEN_NEW_TASK_PANEL_EVENT, type NewTaskPanelRequest } from '@/lib/new-task-panel-events'

export function NewTaskPanelHost({ projectId, registry }: { projectId: string | null; registry: ProjectsResponse | undefined }) {
  const location = useLocation()
  const navigate = useNavigate()
  const fallbackProject = defaultNewTaskProject(registry)
  const opener = useRef<HTMLElement | null>(null)
  const currentHost = getActiveHostId()
  const currentProject = projectId
  const route = shellRoute(location.pathname, location.search, false)
  const panelState = location.state as { __newTaskPanel?: boolean; newTaskPanelProject?: string; newTaskPanelHost?: string | null } | null
  const panelProject = panelState?.__newTaskPanel ? panelState.newTaskPanelProject ?? null : null
  const panelHost = panelState?.__newTaskPanel ? panelState.newTaskPanelHost ?? null : null
  const panelFits = panelProject !== null && !route.newTask && (currentProject === null || panelProject === currentProject) && panelHost === currentHost

  const close = useCallback(() => {
    if (!panelState?.__newTaskPanel) return
    void navigate({ pathname: location.pathname, search: location.search, hash: location.hash }, { replace: true, state: null })
  }, [location.hash, location.pathname, location.search, navigate, panelState?.__newTaskPanel])

  useEffect(() => {
    const onOpen = (event: Event) => {
      const request = (event as CustomEvent<NewTaskPanelRequest>).detail ?? {}
      const nextProject = request.projectId ?? currentProject ?? fallbackProject
      if (!nextProject || route.newTask) return
      event.preventDefault()
      if (panelFits) {
        const panel = document.querySelector<HTMLElement>('[data-new-task-panel]')
        panel?.querySelector<HTMLTextAreaElement>('textarea[aria-label="Describe a task for the agent"]')?.focus()
        return
      }
      opener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
      void navigate({ pathname: location.pathname, search: location.search, hash: location.hash }, {
        state: { __newTaskPanel: true, newTaskPanelProject: nextProject, newTaskPanelHost: currentHost },
      })
    }
    window.addEventListener(OPEN_NEW_TASK_PANEL_EVENT, onOpen)
    return () => window.removeEventListener(OPEN_NEW_TASK_PANEL_EVENT, onOpen)
  }, [currentHost, currentProject, location.hash, location.pathname, location.search, navigate, panelFits, route.newTask])

  useEffect(() => {
    if (panelState?.__newTaskPanel && (route.newTask || (currentProject !== null && !panelFits) || panelHost !== currentHost)) {
      void navigate({ pathname: location.pathname, search: location.search, hash: location.hash }, { replace: true, state: null })
    }
  }, [currentHost, currentProject, location.hash, location.pathname, location.search, navigate, panelFits, panelHost, panelState?.__newTaskPanel, route.newTask])

  useEffect(() => {
    if (panelProject === null) {
      if (opener.current?.isConnected) opener.current.focus()
      return
    }
    const panel = document.querySelector<HTMLElement>('[data-new-task-panel]')
    const first = panel?.querySelector<HTMLElement>('textarea,button,[tabindex="0"]')
    first?.focus()
  }, [panelProject])

  if (!panelFits) return null
  const scope = { projectId: panelProject, apiBase: `${getApiBaseUrl()}${API_PREFIX}/p/${encodeURIComponent(panelProject)}` }
  return (
    <section
      role={window.innerWidth >= 1280 ? 'region' : 'dialog'}
      aria-label="New task"
      aria-modal={window.innerWidth < 1280 ? true : undefined}
      data-new-task-panel
      onMouseDown={(event) => {
        if (window.innerWidth < 1280 && event.target === event.currentTarget) close()
      }}
    >
      <ProjectScopeContext.Provider value={scope}>
        <NewTaskRoute panelProjectId={panelProject} onClose={close} />
      </ProjectScopeContext.Provider>
    </section>
  )
}
