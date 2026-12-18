import { projectAddress } from '@/api/run-address'
import { useCallback, useMemo, type ReactNode } from 'react'
import { useLocation } from 'react-router'

import { useHealth, useProjectRun, useProjectRuns, useProjects, useRunsIndex } from '@/api/queries'
import { useHostConnection } from '@/api/host-connection'
import { useActiveHostStatus, useMainHealth, useMainHostsProjects, useMainHostsSignals, type ActiveHostStatus } from '@/api/hosts'
import { isHostPrefixed } from '@/lib/host-context'
import { useRunners } from '@/api/runners'
import type { HealthResponse, HostsProjectsResponse, ProjectListEntry, ProjectsResponse, RunSummary, RunsIndexResponse } from '@open-mercato/cezar-api-client'
import type { RailHostsData } from '@/components/rail-hosts'
import type { HostSignalsSnapshot } from '@/lib/host-signals'
import { AppShell, type AppShellProps } from '@/components/app-shell'
import { CommandPalette } from '@/components/command-palette'
import { SidebarOriginProvider } from '@/components/sidebar-origin-filter'
import { useHostHealth } from '@/lib/capabilities'
import { isToolsPathname } from '@/lib/app-shell-route'
import { HostOfflineBanner } from '@/components/host-offline-banner'
import { ProviderBannerContainer } from '@/components/provider-banner-container'
import { HomeRecoveryBanner } from '@/components/home-recovery-banner'
import { VersionReloadNotice } from '@/components/version-reload-notice'
import { SidebarProjectHeader } from '@/components/sidebar-project-header'
import { ProjectRail, ProjectRailPlaceholder } from '@/components/project-rail'
import { useProjectSwitch } from '@/components/use-project-switch'
import { useWorkspaceSignals } from '@/components/use-workspace-signals'
import { TaskQuickListContainer } from '@/components/task-quick-list'
import { ToolsMenu, forgeNote, toolsBlocker } from '@/components/tools-menu'
import { useDocumentTitle } from '@/lib/use-document-title'
import { GitSidebar } from '@/routes/repo-git/git-sidebar'
import { GithubSidebar } from '@/routes/github/github-sidebar'
import { SettingsSidebar } from '@/routes/settings/settings-sidebar'
import { awaitingFirstAnswer } from '@/routes/task-list-parts'
import { isWorkingRun } from '@/lib/working-run'
import { projectSignal, projectSignalsEqual, type ProjectSignal } from '@/lib/project-signal'
import { needsYouDecisionCount } from '@/lib/needs-you-model'
import { PROJECT_ONLY, WorkspaceProjectContext, pathnameProjectId, useActiveProjectId, stripProjectPrefix } from '@/lib/project-router'
import { runTitle } from '@/lib/task-groups'
import { pageTitleContext, type PageTitleContext } from '@/lib/page-title'
import { repoChipOf, type RepoChip } from '@/lib/repo-chip'
import { projectForgeInfo } from '@/lib/git-actions'

type ShellTitleRun = Pick<RunSummary, 'title' | 'titleSummary' | 'titleOrigin' | 'worktreePath'>
// Unlike the rail, page counts overlap: a live task with optional actions also appears on Working.
function navCounts(runs: readonly RunSummary[]): ProjectSignal {
  return { ...projectSignal(runs), needsYou: needsYouDecisionCount(runs), inMotion: runs.filter(isWorkingRun).length }
}

// The index disables structural sharing. Keep count objects stable across unrelated event ticks.
function indexCountsSelector(projectId?: string | null) {
  let previous: ProjectSignal | undefined
  return (index: RunsIndexResponse) => {
    if (projectId === null) return undefined
    const runs = projectId === undefined ? index.runs : index.runs.filter(row => row.projectId === projectId)
    const next = navCounts(runs)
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
  const sidebarBoot = sidebarProjectId !== null && sidebarProjectId === bootProjectId
  const isBootProject = projectId !== null && projectId === bootProjectId
  const activeProject = projectId === null ? undefined : registry?.projects.find((project) => project.id === projectId)
  const projectQueriesEnabled =
    sidebarProjectId !== null && (projectId !== null || bootProjectId !== null || registry !== undefined)
  return { bootProjectId, sidebarProjectId, sidebarBoot, isBootProject, activeProject, projectQueriesEnabled }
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
  return { globalSettings, projectName, titleRun, pageLabel }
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

/** Views that have their own sidebar list; everything else keeps the task list. */
function shellViewSidebar(
  flatPathname: string,
  forgeAvailable: boolean,
  sidebarProjectId: string | null,
  sidebarBoot: boolean,
  registry: ProjectsResponse | undefined,
  health: HealthResponse | undefined,
): ReactNode {
  if (/^\/settings(?:\/|$)/.test(flatPathname)) {
    return (
      <SettingsSidebar
        navigation={health?.navigation}
        settings={health?.cockpitSettingsSections}
        projectId={sidebarProjectId}
        projectName={
          sidebarProjectId === null
            ? null
            : (registry?.projects.find((project) => project.id === sidebarProjectId)?.name ??
              (sidebarBoot ? (repoChipOf(health)?.name ?? null) : null))
        }
      />
    )
  }
  if (sidebarProjectId === null) return undefined
  return /^\/github(?:\/|$)/.test(flatPathname) && forgeAvailable ? (
    // Explicit scope, not `queryScope()`: this subtree sits above the ProjectScopeProvider.
    <GithubSidebar scope={projectAddress({ projectId: sidebarProjectId, boot: sidebarBoot }).cacheScope} />
  ) : /^\/git(?:\/|$)/.test(flatPathname) ? (
    <GitSidebar scope={projectAddress({ projectId: sidebarProjectId, boot: sidebarBoot }).cacheScope} />
  ) : undefined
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

/** A global route names the workspace, never a project. A task that is still loading has no
 *  title yet; any other route without a label is one the route map does not know. */
function shellBreadcrumb(
  pathname: string,
  projectName: string | null,
  titleRun: ShellTitleRun | undefined,
  titleContext: PageTitleContext,
  pageLabel: string | null,
  hasProjects: boolean,
  loadingNavigation: boolean,
) {
  const global = pathnameProjectId(pathname) === null
  const page = titleRun ? `Tasks / ${pageLabel}`
    : isToolsPathname(pathname) ? 'Tools'
    : !hasProjects && pathname === '/' ? 'Projects'
    : pageLabel ?? (titleContext.taskId !== null ? 'Tasks' : loadingNavigation ? 'Loading…' : 'Not found')
  return { project: global ? 'Workspace' : projectName, page, branch: titleRun?.worktreePath ? 'Isolated worktree' : undefined }
}

export function toRailHostsData(
  response: HostsProjectsResponse | undefined,
  activeHostStatus?: ActiveHostStatus | null,
  reportedConnected = false,
  hostSignals?: HostSignalsSnapshot | null,
): RailHostsData | undefined {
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
        return nextState === host.state ? host : { ...host, state: nextState }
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
  hostsData: RailHostsData | undefined,
) {
  if (workspace) return hostsData ? { ...workspace, hostsData } : workspace
  return hostsData ? { projects: [], signals: null, hostsData } : null
}

function shellProjectRail(
  workspace: ReturnType<typeof useWorkspaceSignals>,
  projectSwitch: ReturnType<typeof useProjectSwitch>,
  projectsPending: boolean,
  version: string | null,
  hostsData: RailHostsData | undefined,
  navigation: HealthResponse['navigation'],
  workspaceCounts: ProjectSignal | undefined,
) {
  if (workspace) {
    return (
      <ProjectRail
        {...workspace}
        hostsData={hostsData}
        projectTarget={projectSwitch.target}
        onSwitchProject={(id) => void projectSwitch.go(id)}
        version={version}
        navigation={navigation}
        workspaceCounts={workspaceCounts}
      />
    )
  }
  if (hostsData) {
    return (
      <ProjectRail
        projects={[]}
        signals={null}
        hostsData={hostsData}
        version={version}
        navigation={navigation}
        workspaceCounts={workspaceCounts}
      />
    )
  }
  return projectsPending ? <ProjectRailPlaceholder /> : null
}

function shellProjectSlots(sidebarProjectId: string | null, sidebarBoot: boolean, queriesEnabled: boolean) {
  if (sidebarProjectId === null) return { hasProjects: false, taskQuickList: undefined, projectHeader: undefined, sidebarProjectId: undefined }
  return {
    hasProjects: true,
    taskQuickList: <TaskQuickListContainer projectId={sidebarProjectId} boot={sidebarBoot} enabled={queriesEnabled} />,
    projectHeader: <SidebarProjectHeader />,
    sidebarProjectId,
  }
}

function shellDocumentPageLabel(hasProjects: boolean, pathname: string, pageLabel: string | null): string | null {
  return !hasProjects && pathname === '/' ? 'Projects' : pageLabel
}

function useNavCounts(
  sidebarProjectId: string | null,
  projectId: string | null,
  registry: ProjectsResponse | undefined,
  projectQueriesEnabled: boolean,
  sidebarBoot: boolean,
) {
  const projectCounts = useProjectRuns(sidebarProjectId ?? '', projectQueriesEnabled, sidebarBoot, navCounts).data
  const indexProjectId = registry !== undefined ? sidebarProjectId : (projectId !== 'default' ? projectId : null)
  const selectProjectIndexCounts = useMemo(() => indexCountsSelector(indexProjectId), [indexProjectId])
  const selectWorkspaceCounts = useMemo(() => indexCountsSelector(), [])
  const projectIndexCounts = useRunsIndex(true, undefined, selectProjectIndexCounts).data
  const workspaceCounts = useRunsIndex(true, undefined, selectWorkspaceCounts).data
  return { projectCounts: projectCounts ?? projectIndexCounts, workspaceCounts }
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
  // The registry and every project's counts, read once: the rail (md+) and the phone's menu button
  // and drawer paint from this one result.
  const workspace = useWorkspaceSignals()
  const hostConnection = useHostConnection()
  const activeHostStatus = useActiveHostStatus()
  // Shared cache observer with `useWorkspaceSignals` so an offline/unloaded remote host still
  // renders live counts for "This server" and other connected servers in the rail.
  const prefixedHostSignals = useMainHostsSignals({ enabled: hostPrefixed })
  const railHostSignals = workspace?.hostSignals ?? (hostPrefixed ? (prefixedHostSignals.data ?? null) : undefined)
  // One main-server read for the rail's saved remote hosts (zero extra UI when `hosts` is empty).
  // Align the open remote host's rail/drawer state with `useActiveHostStatus()` so the rail pill
  // and the offline banner never disagree (one fact, one treatment).
  const hostsData = toRailHostsData(
    useMainHostsProjects().data,
    activeHostStatus,
    hostConnection.reportedState === 'connected',
    railHostSignals,
  )
  const mobileProjects = shellMobileProjects(workspace, hostsData)
  const projectSwitch = useProjectSwitch()
  const titleContext = pageTitleContext(pathname, navigation, cockpitScreens, shellHealth?.cockpitSettingsSections)
  const { bootProjectId, sidebarProjectId, sidebarBoot, isBootProject, activeProject, projectQueriesEnabled } =
    shellProjectScope(projectId, registry, health.data)
  const projectSlots = shellProjectSlots(sidebarProjectId, sidebarBoot, projectQueriesEnabled)
  const { projectCounts, workspaceCounts } = useNavCounts(
    sidebarProjectId,
    projectId,
    registry,
    projectQueriesEnabled,
    sidebarBoot,
  )
  const selectTitle = useCallback((runs: RunSummary[]): ShellTitleRun | undefined => {
    const run = runs.find((row) => row.id === titleContext.taskId)
    return run ? { title: run.title, titleSummary: run.titleSummary, titleOrigin: run.titleOrigin, worktreePath: run.worktreePath } : undefined
  }, [titleContext.taskId])
  const selectedTitle = useProjectRuns(
    projectId ?? '',
    // Wait for the registry to identify the project before choosing the boot/non-boot cache
    // key. Health can arrive first; fetching then would briefly populate a project-scoped key
    // for the boot project before switching to the authoritative `default` key.
    activeProject !== undefined && titleContext.taskId !== null,
    isBootProject,
    selectTitle,
  ).data

  // The shell sits above ProjectScopeProvider. Explicitly address scoped tasks so a
  // direct link cannot fetch a different project's task from the boot project.
  const fallbackId = selectedTitle ? undefined : titleContext.taskId ?? undefined
  const fallbackRun = useProjectRun(projectId ?? undefined, fallbackId).data

  const { globalSettings, projectName, titleRun, pageLabel } = shellTitleParts(
    pathname,
    activeProject,
    isBootProject,
    health.data,
    titleContext,
    selectedTitle ?? fallbackRun,
  )

  useDocumentTitle({ projectName, pageLabel: shellDocumentPageLabel(projectSlots.hasProjects, pathname, pageLabel) })

  const forgeAvailable = shellForgeAvailable(sidebarProjectId, registry, bootProjectId, health.data)
  const flatPathname = PROJECT_ONLY.test(pathname) ? '' : stripProjectPrefix(pathname)
  const viewSidebar = shellViewSidebar(
    flatPathname,
    forgeAvailable,
    sidebarProjectId,
    sidebarBoot,
    registry,
    shellHealth,
  )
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
          breadcrumb={shellBreadcrumb(pathname, projectName, titleRun, titleContext, pageLabel, projectSlots.hasProjects, !shellHealth && unanswered(health))}
          version={version}
          latestVersion={latestVersion}
          // Hidden until health confirms the forge driver (R6 Step 1.1) — same honesty rule as
          // the chips: the nav must not claim a GitHub tab it cannot back. The Tools menu's
          // forge note says why it is absent.
          forgeAvailable={forgeAvailable}
          navigation={navigation}
          navPending={navPending}
          hostLive={hostOffline ? 'false' : undefined}
          {...projectSlots}
          banner={<><HostOfflineBanner /><VersionReloadNotice /><HomeRecoveryBanner /><ProviderBannerContainer /></>}
          sidebarList={viewSidebar}
          mobileProjects={mobileProjects}
          projectCounts={projectCounts}
          workspaceCounts={workspaceCounts}
          toolsMenu={<ToolsMenu health={health.data} runners={runners.data} active={isToolsPathname(pathname)} />}
          toolsStatus={health.data ? { blocked: toolsBlocker(health.data, runners.data) !== null, note: forgeNote(health.data) } : null}
          projectRail={shellProjectRail(workspace, projectSwitch, projectsQuery.isPending, version, hostsData, navigation, workspaceCounts)}
        >
          {children}
        </AppShell>
        {/* Global chrome, not a route: ⌘K must work on every URL. Mounted here (not in AppShell)
            because it needs the query client and router this container already assumes. */}
        <CommandPalette canCreateTask={projectSlots.hasProjects} />
      </SidebarOriginProvider>
    </WorkspaceProjectContext.Provider>
  )
}
