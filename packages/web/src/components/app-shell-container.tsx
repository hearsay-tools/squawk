import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { useLocation } from 'react-router'

import { useHealth, useProjectRun, useProjectRuns, useProjects, useRunsIndex } from '@/api/queries'
import { useHostConnection } from '@/api/host-connection'
import { useActiveHostStatus, useMainHealth, useMainHostsProjects, useMainHostsSignals, type ActiveHostStatus } from '@/api/hosts'
import { toRunSummary } from '@open-mercato/cezar-api-client/contract/runs'
import { isHostPrefixed } from '@/lib/host-context'
import { API_PREFIX, getApiBaseUrl } from '@open-mercato/cezar-api-client/utils/project-scope'
import { ProjectScopeContext } from '@/api/project-scope-context'
import { useRunners } from '@/api/runners'
import type { HealthResponse, HostsProjectsResponse, ProjectListEntry, ProjectsResponse, RunSummary, RunsIndexResponse } from '@open-mercato/cezar-api-client'
import type { HostsData } from '@/components/mobile-projects'
import type { HostSignalsSnapshot } from '@/lib/host-signals'
import { AppShell, type AppShellProps } from '@/components/app-shell'
import { CommandPalette } from '@/components/command-palette'
import { SidebarOriginProvider } from '@/components/sidebar-origin-filter'
import { useHostHealth } from '@/lib/capabilities'
import { isToolsPathname } from '@/lib/app-shell-route'
import { HostOfflineBanner } from '@/components/host-offline-banner'
import { ProviderBannerContainer } from '@/components/provider-banner-container'
import { HomeRecoveryBanner } from '@/components/home-recovery-banner'
import { SavedWebhooksBanner } from '@/components/saved-webhooks-banner'
import { SkippedPluginsBanner } from '@/components/skipped-plugins-banner'
import { VersionReloadNotice } from '@/components/version-reload-notice'
import { useProjectSwitch } from '@/components/use-project-switch'
import { useWorkspaceSignals } from '@/components/use-workspace-signals'
import { TaskQuickListContainer } from '@/components/task-quick-list'
import { useDocumentTitle } from '@/lib/use-document-title'
import { toolsBlocker } from '@/lib/tool-status'
import { awaitingFirstAnswer } from '@/routes/task-list-parts'
import { projectSignalsEqual, type ProjectSignal } from '@/lib/project-signal'
import { indexRuns, mergeStationData, navCounts, stableStationData, withOpenSignal, type StationData } from '@/lib/station-data'
import { WorkspaceProjectContext, useActiveProjectId } from '@/lib/project-router'
import { stationOfTask, type StationId } from '@/lib/station-model'
import { runTitle } from '@/lib/task-groups'
import { pageTitleContext, type PageTitleContext } from '@/lib/page-title'
import { repoChipOf, type RepoChip } from '@/lib/repo-chip'
import { projectForgeInfo } from '@/lib/git-actions'
import { OPEN_NEW_TASK_PANEL_EVENT, type NewTaskPanelRequest } from '@/lib/new-task-panel-events'
import { getActiveHostId } from '@/lib/host-context'
import { useNavigate } from '@/lib/project-router'
import { shellRoute } from '@/lib/app-shell-route'
import { defaultNewTaskProject } from '@/routes/global-tasks-states'
import { NewTaskRoute } from '@/routes/new-task'

type ShellTitleRun = Pick<RunSummary, 'title' | 'titleSummary' | 'titleOrigin'>

// The index disables structural sharing. Keep count objects stable across unrelated event ticks.
function workspaceCountsSelector() {
  let previous: ProjectSignal | undefined
  return (index: RunsIndexResponse) => {
    const next = navCounts(index.runs)
    if (!projectSignalsEqual(previous, next)) previous = next
    return previous
  }
}

// Moved to `lib/repo-chip`; kept importable from here.
export { repoChipOf } from '@/lib/repo-chip'

function fallbackSidebarProjectId(
  registry: ProjectsResponse | undefined,
  health: HealthResponse | undefined,
): string | null {
  if (registry !== undefined) {
    if (registry.bootProject !== null) return registry.bootProject
    return registry.projects.find((project) => project.status !== 'missing')?.id ?? registry.projects[0]?.id ?? null
  }
  if (health !== undefined && health.bootProject === null) return null
  return health?.bootProject ?? 'default'
}

/** Boot project, sidebar scope and the URL's registry row — the identity the rest of the shell
 *  reads, including the `default` alias while discovery has not yet said whether a boot project
 *  exists, or `null` on a server started with `--no-project` and zero registered projects. */
function shellProjectScope(
  projectId: string | null,
  registry: ProjectsResponse | undefined,
  health: HealthResponse | undefined,
) {
  const bootProjectId = registry !== undefined ? registry.bootProject : (health?.bootProject ?? null)
  const sidebarProjectId = projectId ?? fallbackSidebarProjectId(registry, health)
  const isBootProject = projectId !== null && projectId === bootProjectId
  const activeProject = projectId === null ? undefined : registry?.projects.find((project) => project.id === projectId)
  const projectQueriesEnabled =
    sidebarProjectId !== null && (projectId !== null || bootProjectId !== null || registry !== undefined)
  return { bootProjectId, sidebarProjectId, isBootProject, activeProject, projectQueriesEnabled }
}

/** Global settings intentionally has no selected project. Everywhere else the URL id selects
 *  the authoritative registry entry; health may name only the CONFIRMED boot project while
 *  the registry is unavailable, never a non-boot project whose root health does not describe. */
function shellTitleParts(
  pathname: string,
  activeProject: ProjectListEntry | undefined,
  isBootProject: boolean,
  health: HealthResponse | undefined,
  titleContext: PageTitleContext,
  titleRun: ShellTitleRun | undefined,
) {
  const globalSettings = isToolsPathname(pathname) || pathname === '/settings/global' || pathname.startsWith('/settings/global/')
  const projectName = globalSettings
    ? null
    : (activeProject?.name ??
      (isBootProject ? (repoChipOf(health)?.name ?? null) : null))
  const pageLabel = titleRun ? runTitle(titleRun) : titleContext.pageLabel
  return { globalSettings, projectName, pageLabel }
}

/** The GitHub page and its nav item belong to a project on the GitHub forge (spec
 *  2026-11-28-forge-plugin-seam, decision 3); other forges keep PR links, state and waits.
 *  `projectForgeInfo` also answers for a boot project the registry does not list. */
function shellForgeAvailable(
  sidebarProjectId: string | null,
  registry: ProjectsResponse | undefined,
  bootProjectId: string | null,
  health: HealthResponse | undefined,
): boolean {
  return projectForgeInfo(sidebarProjectId, registry?.projects, bootProjectId, health?.forge)?.kind === 'github'
}

type AnswerState = { isPending: boolean; failureCount: number; isFetched: boolean }

/** `awaitingFirstAnswer` (hearsay-tools/squawk#4433), latched: a refetch of an errored query is
 *  pending again with no failure yet, but it has answered once. */
function unanswered(query: AnswerState): boolean {
  return awaitingFirstAnswer(query) && !query.isFetched
}

/** Registry first for project scope and forge. Health can add plugin rows later. */
function shellNavPending(shellHealth: HealthResponse | undefined, health: AnswerState, registry: AnswerState): AppShellProps['navPending'] {
  if (unanswered(registry)) return 'registry'
  return shellHealth === undefined && unanswered(health) ? 'health' : undefined
}

function shellRepoChip(
  pathname: string,
  globalSettings: boolean,
  activeProject: ProjectListEntry | undefined,
  bootProjectId: string | null,
  health: HealthResponse | undefined,
): RepoChip | null {
  return isToolsPathname(pathname) ? repoChipOf(health) : globalSettings ? null : activeProject ? { name: activeProject.name, branch: activeProject.id === bootProjectId ? health?.repo?.branch ?? '' : '' } : repoChipOf(health)
}

export function toHostsData(
  response: HostsProjectsResponse | undefined,
  activeHostStatus?: ActiveHostStatus | null,
  reportedConnected = false,
  hostSignals?: HostSignalsSnapshot | null,
): HostsData | undefined {
  if (!response || (response.hosts.length === 0 && !response.warning)) return undefined
  const hosts = activeHostStatus
    ? response.hosts.map((host) => {
        if (host.id !== activeHostStatus.hostId) return host
        const nextState =
          activeHostStatus.offline && activeHostStatus.state !== null
            ? activeHostStatus.state
            : !activeHostStatus.offline && reportedConnected
              ? 'connected'
              : host.state
        const previousState = nextState === 'connecting'
          ? host.state === 'connecting' ? host.previousState : host.state
          : undefined
        if (nextState === host.state && previousState === host.previousState) return host
        const { previousState: _oldPreviousState, ...hostWithoutPreviousState } = host
        return {
          ...hostWithoutPreviousState,
          state: nextState,
          ...(previousState !== undefined ? { previousState } : {}),
        }
      })
    : response.hosts
  return {
    localProjects: response.local.projects,
    hosts,
    warning: response.warning,
    ...(hostSignals !== undefined ? { hostSignals } : {}),
  }
}

function shellBundleVersion(
  shellHealth: HealthResponse | undefined,
  mainHealth: HealthResponse | undefined,
): { version: string | null; latestVersion: string | null } {
  const source = isHostPrefixed() ? mainHealth : shellHealth
  return { version: source?.version ?? null, latestVersion: source?.latestVersion ?? null }
}

function shellMobileProjects(
  workspace: ReturnType<typeof useWorkspaceSignals>,
  hostsData: HostsData | undefined,
) {
  if (workspace) return hostsData ? { ...workspace, hostsData } : workspace
  return hostsData ? { projects: [], signals: null, hostsData } : null
}

/** The task list calls the API of its project by name: the shell is outside the page's project scope. */
function shellTaskList(projectId: string | null, queriesEnabled: boolean): ReactNode {
  if (projectId === null) return undefined
  const scope = { projectId, apiBase: `${getApiBaseUrl()}${API_PREFIX}/p/${encodeURIComponent(projectId)}` }
  return <ProjectScopeContext.Provider value={scope}><TaskQuickListContainer projectId={projectId} enabled={queriesEnabled} /></ProjectScopeContext.Provider>
}

function shellDocumentPageLabel(hasProjects: boolean, pathname: string, pageLabel: string | null): string | null {
  return !hasProjects && pathname === '/' ? 'Projects' : pageLabel
}

/**
 * What the stations show: of the routed project, or of every project on a workspace route.
 * `mergeStationData` says which source has which count. `unread` is true when no source could read
 * the tasks: their counts are then unknown, where undefined data alone still loads.
 */
function useStationData(projectId: string | null, listsProject: boolean): { data: StationData | undefined; unread: boolean } {
  const selectIndex = useMemo(() => {
    const select = stableStationData()
    return (index: RunsIndexResponse) => {
      const runs = indexRuns(index, projectId)
      return runs ? select(runs) : null
    }
  }, [projectId])
  const selectProject = useMemo(() => stableStationData(), [])
  const index = useRunsIndex(true, undefined, selectIndex)
  const enabled = projectId !== null && listsProject
  const project = useProjectRuns(projectId ?? '', enabled, selectProject)
  const data = useMemo(() => mergeStationData(index.data ?? undefined, project.data), [index.data, project.data])
  const indexFailed = index.data === null || (index.data === undefined && index.isError)
  return { data, unread: !data && indexFailed && (!enabled || project.isError) }
}

/** The open task: its title, and the station it belongs to. Null station while it loads. */
function useOpenTask(projectId: string | null, taskId: string | null, listsProject: boolean): { title: ShellTitleRun | undefined; station: StationId | null } {
  const selectTitle = useCallback((runs: RunSummary[]): ShellTitleRun | undefined => {
    const run = runs.find((row) => row.id === taskId)
    return run ? { title: run.title, titleSummary: run.titleSummary, titleOrigin: run.titleOrigin } : undefined
  }, [taskId])
  // From the list: only the list has the workers of a finished task.
  const selectStation = useCallback((runs: RunSummary[]) => {
    const run = runs.find((row) => row.id === taskId)
    return run && stationOfTask(run, runs)
  }, [taskId])
  const enabled = listsProject && taskId !== null
  const listed = useProjectRuns(projectId ?? '', enabled, selectTitle).data
  const station = useProjectRuns(projectId ?? '', enabled, selectStation).data
  // The shell sits above ProjectScopeProvider. Explicitly address scoped tasks so a
  // direct link cannot fetch a different project's task from the boot project.
  const fallback = useProjectRun(projectId ?? undefined, listed || taskId === null ? undefined : taskId).data
  return { title: listed ?? fallback, station: station ?? (fallback ? stationOfTask(toRunSummary(fallback), []) : null) }
}

/**
 * The app shell, wired to live data.
 *
 * AppShell stays presentational. This container reads health for repo/version/update state,
 * and owns the mutation hook.
 *
 * The last good health payload protects the shell through a failed reconciliation; the root
 * health subscription remains the live source, with reconnect/visibility HTTP reconciliation.
 */
function NewTaskPanelHost({ projectId, registry }: { projectId: string | null; registry: ProjectsResponse | undefined }) {
  const location = useLocation()
  const navigate = useNavigate()
  const fallbackProject = defaultNewTaskProject(registry)
  const [panelProject, setPanelProject] = useState<string | null>(null)
  const [panelHost, setPanelHost] = useState<string | null>(null)
  const opener = useRef<HTMLElement | null>(null)
  const currentHost = getActiveHostId()
  const currentProject = projectId ?? fallbackProject ?? null
  const route = shellRoute(location.pathname, location.search, false)
  const panelState = location.state as { __newTaskPanel?: boolean; newTaskPanelProject?: string; newTaskPanelHost?: string | null } | null
  const close = useCallback(() => {
    if (panelState?.__newTaskPanel) void navigate(-1)
    else setPanelProject(null)
  }, [navigate, panelState?.__newTaskPanel])
  useEffect(() => {
    const onOpen = (event: Event) => {
      const request = (event as CustomEvent<NewTaskPanelRequest>).detail ?? {}
      const nextProject = request.projectId ?? currentProject
      if (!nextProject || route.newTask) return
      event.preventDefault()
      opener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
      if (panelProject !== null) {
        document.querySelector<HTMLTextAreaElement>('[data-new-task-surface="panel"] textarea[aria-label="Describe a task for the agent"]')?.focus()
        return
      }
      void navigate({ pathname: location.pathname, search: location.search, hash: location.hash }, {
        state: { __newTaskPanel: true, newTaskPanelProject: nextProject, newTaskPanelHost: currentHost },
      })
    }
    window.addEventListener(OPEN_NEW_TASK_PANEL_EVENT, onOpen)
    return () => window.removeEventListener(OPEN_NEW_TASK_PANEL_EVENT, onOpen)
  }, [currentHost, currentProject, location.hash, location.pathname, location.search, navigate, panelProject, route.newTask])
  useEffect(() => {
    if (panelProject !== null && !panelState?.__newTaskPanel && !route.newTask && (currentProject === null || currentProject === panelProject)) {
      void navigate({ pathname: location.pathname, search: location.search, hash: location.hash }, {
        replace: true,
        state: { __newTaskPanel: true, newTaskPanelProject: panelProject, newTaskPanelHost: panelHost },
      })
    }
  }, [currentProject, location.hash, location.pathname, location.search, navigate, panelHost, panelProject, panelState?.__newTaskPanel, route.newTask])
  useEffect(() => {
    if (panelState?.__newTaskPanel && panelState.newTaskPanelProject) {
      setPanelProject(panelState.newTaskPanelProject)
      setPanelHost(panelState.newTaskPanelHost ?? null)
    } else if (panelProject !== null && route.newTask) {
      setPanelProject(null)
    }
  }, [panelProject, panelState?.__newTaskPanel, panelState?.newTaskPanelHost, panelState?.newTaskPanelProject, route.newTask])
  useEffect(() => {
    if (panelProject === null) return
    const workspaceChange = currentProject === null && panelProject !== (fallbackProject ?? null)
    if (route.newTask || (panelProject !== currentProject && !workspaceChange) || panelHost !== currentHost) setPanelProject(null)
  }, [currentHost, currentProject, fallbackProject, panelHost, panelProject, route.newTask])
  useEffect(() => {
    if (panelProject === null) {
      if (opener.current?.isConnected) opener.current.focus()
      return
    }
    const panel = document.querySelector<HTMLElement>('[data-new-task-panel]')
    const first = panel?.querySelector<HTMLElement>('textarea,button,[tabindex="0"]')
    first?.focus()
    const shell = document.querySelector<HTMLElement>('[data-slot="app-shell"]')
    const pageNodes = shell ? Array.from(shell.children).flatMap((child) => [...child.querySelectorAll<HTMLElement>('[data-slot="main"], [data-slot="desktop-bar"], [data-slot="mobile-top-bar"]')]) : []
    const modal = window.innerWidth < 1280
    pageNodes.forEach((node) => { if (modal) node.inert = true })
    const onKeyDown = (event: KeyboardEvent) => {
      const currentPanel = document.querySelector<HTMLElement>('[data-new-task-panel]')
      if (!currentPanel || !currentPanel.contains(document.activeElement)) return
      if (event.key === 'Escape' && !currentPanel.querySelector('[role="dialog"]:not([data-new-task-panel]), [role="menu"], [role="listbox"][data-state="open"]')) {
        event.preventDefault(); close()
        return
      }
      if (modal && event.key === 'Tab') {
        const focusable = [...currentPanel.querySelectorAll<HTMLElement>('button,a,textarea,input,select,[tabindex]:not([tabindex="-1"])')].filter((node) => !node.hasAttribute('disabled'))
        if (focusable.length === 0) return
        const index = focusable.indexOf(document.activeElement as HTMLElement)
        const next = event.shiftKey ? (index <= 0 ? focusable.length - 1 : index - 1) : (index === focusable.length - 1 ? 0 : index + 1)
        event.preventDefault(); focusable[next]?.focus()
      }
    }
    document.addEventListener('keydown', onKeyDown, true)
    return () => { document.removeEventListener('keydown', onKeyDown, true); pageNodes.forEach((node) => { node.inert = false }) }
  }, [close, panelProject])
  if (panelProject === null) return null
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

export function AppShellContainer({ children }: { children: ReactNode }) {
  const { pathname } = useLocation()
  const projectId = useActiveProjectId()
  const hostPrefixed = isHostPrefixed()
  const health = useHealth()
  const mainHealth = useMainHealth(hostPrefixed)
  // Read here, at the shell, so the runners list is in the cache before any runner picker opens.
  const runners = useRunners()
  const shellHealth = useHostHealth(health.data)
  const { navigation, cockpitScreens } = shellHealth ?? {}
  const projectsQuery = useProjects()
  const registry = projectsQuery.data
  // The registry and every project's counts, read once: the switch and the
  // elsewhere chip paint from this one result.
  const workspace = useWorkspaceSignals()
  const hostConnection = useHostConnection()
  const activeHostStatus = useActiveHostStatus()
  // Shared cache observer with `useWorkspaceSignals` so an offline/unloaded remote host still
  // renders live counts for "This server" and other connected servers in the project switch.
  const prefixedHostSignals = useMainHostsSignals({ enabled: hostPrefixed })
  const switchHostSignals = workspace?.hostSignals ?? (hostPrefixed ? (prefixedHostSignals.data ?? null) : undefined)
  // One main-server read for the saved remote hosts (zero extra UI when `hosts` is empty).
  // Align the open remote host's state with `useActiveHostStatus()` so the host chip
  // and the offline banner never disagree (one fact, one treatment).
  const hostsData = toHostsData(
    useMainHostsProjects().data,
    activeHostStatus,
    hostConnection.reportedState === 'connected',
    switchHostSignals,
  )
  const mobileProjects = shellMobileProjects(workspace, hostsData)
  const projectSwitch = useProjectSwitch()
  const titleContext = pageTitleContext(pathname, navigation, cockpitScreens, shellHealth?.cockpitSettingsSections)
  const { bootProjectId, sidebarProjectId, isBootProject, activeProject, projectQueriesEnabled } =
    shellProjectScope(projectId, registry, health.data)
  const hasProjects = sidebarProjectId !== null
  const workspaceCounts = useRunsIndex(true, undefined, useMemo(workspaceCountsSelector, [])).data
  // The index files the boot project's tasks under its id, never under the `default` alias.
  const openProjectId = projectId === 'default' ? bootProjectId ?? projectId : projectId
  const { data: stationData, unread: countsUnread } = useStationData(openProjectId, projectQueriesEnabled)
  const switchProjects = useMemo(
    () => mobileProjects && withOpenSignal(mobileProjects, openProjectId, stationData),
    [mobileProjects, openProjectId, stationData],
  )
  const openTask = useOpenTask(projectId, titleContext.taskId, activeProject !== undefined)

  const { globalSettings, projectName, pageLabel } = shellTitleParts(
    pathname,
    activeProject,
    isBootProject,
    health.data,
    titleContext,
    openTask.title,
  )

  useDocumentTitle({ projectName, pageLabel: shellDocumentPageLabel(hasProjects, pathname, pageLabel) })

  const forgeAvailable = shellForgeAvailable(sidebarProjectId, registry, bootProjectId, health.data)
  const { version, latestVersion } = shellBundleVersion(shellHealth, mainHealth.data)
  const navPending = shellNavPending(shellHealth, health, projectsQuery)
  const hostOffline = hostConnection.offline

  return (
    // The sidebar's origin filter. The Tasks table owns a separate copy and is not a
    // consumer.
    <WorkspaceProjectContext.Provider value={sidebarProjectId}>
      <SidebarOriginProvider>
        <AppShell
          repo={shellRepoChip(pathname, globalSettings, activeProject, bootProjectId, health.data)}
          version={version}
          latestVersion={latestVersion}
          // Hidden until health confirms the forge driver (R6 Step 1.1) — same honesty rule as
          // the chips: the bar must not claim an Intake it cannot back. The Tools page says why
          // it is absent.
          forgeAvailable={forgeAvailable}
          navigation={navigation}
          navPending={navPending}
          hostLive={hostOffline ? 'false' : undefined}
          hasProjects={hasProjects}
          taskList={shellTaskList(sidebarProjectId, projectQueriesEnabled)}
          taskStation={openTask.station}
          banner={<><HostOfflineBanner /><VersionReloadNotice /><HomeRecoveryBanner /><SkippedPluginsBanner /><SavedWebhooksBanner /><ProviderBannerContainer /></>}
          mobileProjects={switchProjects}
          workspaceCounts={workspaceCounts}
          toolsProblem={health.data ? toolsBlocker(health.data, runners.data) : null}
          stationData={stationData}
          countsUnread={countsUnread}
          projectSwitch={{ projectTarget: projectSwitch.target, onSwitchProject: (id) => void projectSwitch.go(id), onReorder: workspace?.canReorder ? workspace.onReorder : undefined }}
          newTaskPanel={<NewTaskPanelHost projectId={projectId} registry={registry} />}
        >
          {children}
        </AppShell>
        {/* Global chrome, not a route: ⌘K must work on every URL. Mounted here (not in AppShell)
            because it needs the query client and router this container already assumes. */}
        <CommandPalette canCreateTask={hasProjects} />
      </SidebarOriginProvider>
    </WorkspaceProjectContext.Provider>
  )
}
