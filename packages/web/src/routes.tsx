import { matchScreen } from './lib/plugin-screens'
import { PluginScreenHost } from './routes/plugin-screens/plugin-screen-host'
import { type ProjectRouteMatch } from './lib/project-route-matcher'
import { CircleAlertIcon } from 'lucide-react'
import { CenteredState } from './components/centered-state'
import { Button } from './components/ui/button'
import { Suspense, lazy } from 'react'
import {
  createRoutesFromElements,
  matchRoutes,
  Outlet,
  Route,
  Routes,
  useLocation,
  useParams,
} from 'react-router'


import { useHealth, useProjects } from './api/queries'
import { ProjectScopeProvider } from './api/project-scope-context'
import { rememberedPageAvailability, useCockpitScreens, useSettingsSections, useNavigationItems } from './lib/capabilities'
import { isHostPrefixed } from './lib/host-context'
import { locationToRestore, readStoredLastLocation } from './lib/last-location'
import { Navigate as ScopedNavigate, Redirect, pathnameProjectId, stripProjectPrefix } from './lib/project-router'
import { ActivityLoading } from './routes/activity/activity-loading'
import { GithubLoading } from './routes/github/github-loading'
import { GithubLayout } from './routes/github/github-sidebar'
import { NewTaskRoute } from './routes/new-task'
import { migrateLegacyBootDraft } from './routes/new-task-draft'
import { NoProjectsRoute } from './routes/no-projects'
import { NotFoundRoute } from './routes/not-found'
import { GitLayout } from './routes/repo-git/git-sidebar'
import { RepoGitLoading } from './routes/repo-git/repo-git-loading'
import { SkillsLoading } from './routes/skills-loading'
import { UnknownProjectRoute } from './routes/unknown-project'
import { WorkflowsLoading } from './routes/workflows/workflows-loading'
import { GitTabLoading } from './routes/task-git/git-tab-loading'
import { TaskGithubItemLoading } from './routes/task-github/task-github-loading'
// Static on purpose: the tabs' own Suspense fallbacks must render at once. The layout is thin; the
// run header, Session and every pane are lazy chunks (task-preview-layout.tsx).
import { TaskPreviewLayout } from './routes/task-thread/preview/task-preview-layout'
// Static, like the loading surfaces: a section list shows while its page's chunk loads.
import { SettingsLayout } from './routes/settings/settings-sidebar'
import { GLOBAL_SETTINGS_HOME, settingsSectionPath, settingsEntries, visibleSettingsSections, type SettingsSectionId } from './routes/settings/registry'

// Keep section metadata eager for navigation; load secondary route bodies on entry.
const ProjectNeedsYouRoute = lazy(() => import('./routes/needs-you/page').then((m) => ({ default: m.ProjectNeedsYouRoute })))
const WorkspaceNeedsYouRoute = lazy(() => import('./routes/needs-you/page').then((m) => ({ default: m.WorkspaceNeedsYouRoute })))
const ProjectWorkingRoute = lazy(() => import('./routes/working/project-working-route').then((m) => ({ default: m.ProjectWorkingRoute })))
const WorkspaceWorkingRoute = lazy(() => import('./routes/working/workspace-working-route').then((m) => ({ default: m.WorkspaceWorkingRoute })))
const ProjectFinishedRoute = lazy(() => import('./routes/tasks-overview').then((m) => ({ default: m.ProjectFinishedRoute })))
const WorkspaceFinishedRoute = lazy(() => import('./routes/global-tasks').then((m) => ({ default: m.WorkspaceFinishedRoute })))
const WorkspaceToolsRoute = lazy(() => import('./routes/workspace-tools').then((m) => ({ default: m.WorkspaceToolsRoute })))
const SettingsIndexRoute = lazy(() => import('./routes/settings/settings-shell').then((m) => ({ default: m.SettingsIndexRoute })))
const SettingsSectionRoute = lazy(() => import('./routes/settings/settings-shell').then((m) => ({ default: m.SettingsSectionRoute })))

/** Lazy because the git tabs share the thread chunk's modules (markdown stack and all) — a static
 *  import here would pull that into the main bundle. */
const TaskChangesRoute = lazy(() =>
  import('./routes/task-git/task-changes').then((m) => ({ default: m.TaskChangesRoute })),
)
const TaskFilesRoute = lazy(() =>
  import('./routes/task-git/task-files').then((m) => ({ default: m.TaskFilesRoute })),
)
/** The Activity tab's whole-page view (hearsay-tools/squawk#4726), from the thread chunk. */
const TaskActivityRoute = lazy(() =>
  import('./routes/task-thread/activity-tab').then((m) => ({ default: () => <m.TaskActivityView placement="page" /> })),
)
/** The Needs you tab's whole-page view (hearsay-tools/squawk#4711), from the thread chunk. */
const TaskNeedsYouRoute = lazy(() =>
  import('./routes/task-thread/needs-you-tab').then((m) => ({ default: m.TaskNeedsYouRoute })),
)
const TaskReportRoute = lazy(async () => {
  const { TaskReportRoute: route } = await import('./routes/task-git/report-reader')
  return { default: route }
})
/** A report's tab (hearsay-tools/squawk#4744): the reader's chunk, on the whole page or beside Session. */
const TaskReportTabRoute = lazy(() =>
  import('./routes/task-git/report-reader').then((m) => ({ default: m.TaskReportTabRoute })),
)
const TaskCommitsRoute = lazy(() =>
  import('./routes/task-git/task-commits').then((m) => ({ default: m.TaskCommitsRoute })),
)
/** A task's linked issue/PR tab (#692) — lazy for the same reason: the run header and the GitHub
 *  item detail (markdown, diff) are thread-chunk weight. */
const TaskGithubItemRoute = lazy(() =>
  import('./routes/task-github/task-github-item').then((m) => ({ default: m.TaskGithubItemRoute })),
)

/** Lazy because the repo view renders through the `<Diff>` facade and the Shiki singleton —
 *  the same heavy chunk the task git tabs ride; the home screen must not pay for it. */
const RepoGitRoute = lazy(() =>
  import('./routes/repo-git/repo-git').then((m) => ({ default: m.RepoGitRoute })),
)

/** Lazy because the GitHub detail pane renders issue/PR bodies through the same markdown
 *  stack the thread carries — thread-chunk weight the home screen must not pay. */
const GithubRoute = lazy(() =>
  import('./routes/github/github').then((m) => ({ default: m.GithubRoute })),
)

/** Lazy because the builder carries dnd-kit (R6 Step 1.6) — drag machinery only this surface
 *  uses, so only this surface pays for it. */
const WorkflowsRoute = lazy(() =>
  import('./routes/workflows/workflows').then((m) => ({ default: m.WorkflowsRoute })),
)

/** Lazy because the skill detail renders the skill body through the same markdown stack the
 *  thread carries — thread-chunk weight the home screen must not pay (it used to ride the main
 *  bundle as a static Settings section). */
const SkillsRoute = lazy(() => import('./routes/skills').then((m) => ({ default: m.SkillsRoute })))

/** `/settings/skills` moved to the top-level `/skills` (out of the Settings shell). Redirect —
 *  preserving the `?skill=` selection and any hash — so pasted links still land. The scoped Navigate keeps the redirect inside the active project. */
function SettingsSkillsRedirect() {
  const location = useLocation()
  return (
    <ScopedNavigate
      to={{ pathname: '/skills', search: location.search, hash: location.hash }}
      replace
    />
  )
}

/** A settings section that MOVED from the project area to the global one. Its own hop, not an
 *  inline `<Redirect>`, because `settingsSectionPath` returns a bare pathname: only a component
 *  can read `useLocation` and carry the query and hash across. */
function MovedSettingsSectionRedirect({ sectionId }: { sectionId: SettingsSectionId }) {
  const location = useLocation()
  return (
    <Redirect
      to={{
        pathname: settingsSectionPath('global', sectionId),
        search: location.search,
        hash: location.hash,
      }}
      replace
    />
  )
}

/** What renders while a redirect target is still being resolved (the boot id from `/api/health`,
 *  the registry from `/api/projects`). Deliberately quiet: the answer arrives in one local round
 *  trip, and any real screen here would flash the WRONG screen (spec, "URL scheme"). */
function ScopeResolving() {
  return (
    <div data-route="scope-resolving" className="flex min-h-full flex-col">
      <p className="px-4 py-6 text-center text-xs text-soft-foreground">Loading…</p>
    </div>
  )
}

/**
 * The `/p/:projectId` layout gate (multi-project spec, step 3.2) — the ONE place the URL's
 * project id becomes the app's project scope:
 *
 *  - `/p/default/…` is the reserved alias for the boot project (never an allocated slug):
 *    normalized to the real slug with a `replace` navigation, so the address bar always names
 *    the project. Params, query and hash survive byte-for-byte.
 *  - an id the registry doesn't know renders the "not registered here" screen — the cockpit
 *    twin of the API's 404;
 *  - a known id mounts `ProjectScopeProvider`, which scopes the API client and the query
 *    cache for the whole routed subtree (`<Outlet />`).
 *
 * When `/api/projects` itself errors (server unreachable), the gate mounts the scope anyway:
 * known-ness cannot be verified, and the routed views' own error states are the honest surface
 * for an unreachable server — a permanent "Loading…" here would not be.
 */
function defaultProjectAliasElement(
  projects: ReturnType<typeof useProjects>,
  health: ReturnType<typeof useHealth>,
  location: { pathname: string; search: string; hash: string },
) {
  const boot =
    projects.data !== undefined
      ? projects.data.bootProject
      : (projects.isError ? health.data?.bootProject : undefined)
  if (typeof boot === 'string') {
    const rest = location.pathname.replace(/^\/p\/default(?=\/|$)/, '')
    return (
      <Redirect
        to={`/p/${encodeURIComponent(boot)}${rest || '/'}${location.search}${location.hash}`}
        replace
      />
    )
  }
  if (boot === null) {
    if (projects.data && projects.data.projects.length > 0) {
      return <UnknownProjectRoute projectId="default" registry={projects.data} />
    }
    return <NoProjectsRoute />
  }
  return projects.isError ? undefined : <ScopeResolving />
}

function ProjectScopeRoute() {
  const { projectId = '' } = useParams()
  const location = useLocation()
  const projects = useProjects()
  const health = useHealth()

  if (projectId === 'default') {
    const alias = defaultProjectAliasElement(projects, health, location)
    if (alias !== undefined) return alias
  }

  if (projects.data) {
    const known =
      (projects.data.bootProject !== null && projects.data.bootProject === projectId) ||
      projects.data.projects.some((project) => project.id === projectId)
    if (!known) return <UnknownProjectRoute projectId={projectId} registry={projects.data} />
  } else if (!projects.isError) {
    return <ScopeResolving />
  }

  const bootProject = projects.data !== undefined ? projects.data.bootProject : health.data?.bootProject
  if (bootProject !== undefined) migrateLegacyBootDraft(bootProject)

  return (
    <ProjectScopeProvider projectId={projectId}>
      {/* React Router keeps the matched child mounted when only this parent param changes.
          Project-local queries and mount-time state must instead start from the project the URL
          now names. Key the child boundary (not the provider, whose unmount resets API scope). */}
      <Outlet key={projectId} />
    </ProjectScopeProvider>
  )
}

/**
 * The composer, remounted per project (multi-project spec, step 3.4).
 *
 * A `/p/:projectId` param change alone re-renders the SAME `NewTaskRoute` instance — React
 * Router matches the same route element either way. That is fine for the queries (their keys
 * carry the scope) but wrong for the composer's mount-time state: the draft is read once from
 * the departing project's storage key, and the write-back effect would then persist it under
 * the arriving project's key — exactly the draft leak the per-project keys exist to prevent.
 * Keying on the project makes the swap a real unmount/mount, so the draft, the pickers and the
 * deep-link capture all start from the project the URL now names.
 */
function NewTaskProjectRoute() {
  const { projectId = '' } = useParams()
  return <NewTaskRoute key={projectId} />
}

function resolveBootProject(
  health: ReturnType<typeof useHealth>,
  projects: ReturnType<typeof useProjects>,
): { resolved: string | null | undefined; settled: boolean; boot: string | null } {
  const resolved =
    health.data !== undefined
      ? health.data.bootProject
      : projects.data !== undefined
        ? projects.data.bootProject
        : undefined
  const settled =
    (health.data !== undefined || health.isError) &&
    (projects.data !== undefined || projects.isError)
  // Health and the registry normally name the same boot project (or both answer `null` when
  // started with `--no-project`). Only if neither answered after both settle does `'default'`
  // stay as the no-config fallback.
  return { resolved, settled, boot: resolved !== undefined ? resolved : 'default' }
}

function firstUsableRegisteredProject(projects: ReturnType<typeof useProjects>): string | null {
  const list = projects.data?.projects ?? []
  return list.find((project) => project.status !== 'missing')?.id ?? list[0]?.id ?? null
}

/**
 * Whether the restored page can render, by the bundled feature that serves it: `wait` while health
 * has not answered for a page that needs it. A project this host no longer registers keeps its
 * path: the gate renders the "not registered here" notice, never the page.
 */
function restoredPageState(
  restored: string,
  projects: ReturnType<typeof useProjects>,
  health: { settings: ReturnType<typeof useSettingsSections>; screens: ReturnType<typeof useCockpitScreens>; navigation: ReturnType<typeof useNavigationItems>; failed: boolean },
): 'restore' | 'wait' | 'skip' {
  const pathname = restored.replace(/[?#].*$/, '')
  const projectId = pathnameProjectId(pathname)
  const registry = projects.data
  const removed =
    registry !== undefined &&
    registry.bootProject !== projectId &&
    !registry.projects.some((project) => project.id === projectId)
  if (removed) return 'restore'
  const availability = rememberedPageAvailability(matchProjectRoute(pathname, health.screens, health.settings), health.navigation)
  if (availability === 'available') return 'restore'
  // A failed health request never answers; the page is not known to render, so boot wins.
  return availability === 'unknown' && !health.failed ? 'wait' : 'skip'
}

function restoreBareRoot(
  location: { pathname: string; search: string; hash: string },
  projects: ReturnType<typeof useProjects>,
  resolvedBoot: string | null | undefined,
  health: { settings: ReturnType<typeof useSettingsSections>; screens: ReturnType<typeof useCockpitScreens>; navigation: ReturnType<typeof useNavigationItems>; failed: boolean },
) {
  const isBareRoot =
    location.pathname === '/' && location.search === '' && location.hash === ''
  if (!isBareRoot) return undefined
  // The remembered location itself is local and synchronous; only the registry that validates
  // its project is still worth waiting for.
  if (projects.data === undefined && !projects.isError) return <ScopeResolving />

  const restored = locationToRestore(
    readStoredLastLocation(),
    projects.data,
    resolvedBoot ?? undefined,
    { preserveRemovedProject: isHostPrefixed() },
  )
  if (restored === null) return undefined
  const state = restoredPageState(restored, projects, health)
  if (state === 'wait') return <ScopeResolving />
  return state === 'restore' ? <Redirect to={restored} replace /> : undefined
}

/** Restore this browser's saved page only on the exact bare root. */
function RootLanding() {
  const location = useLocation()
  const health = useHealth()
  const navigation = useNavigationItems()
  const screens = useCockpitScreens()
  const settings = useSettingsSections()
  const projects = useProjects()
  const { resolved: resolvedBoot, settled: bootSourcesSettled, boot } = resolveBootProject(health, projects)
  if (resolvedBoot === undefined && !bootSourcesSettled) return <ScopeResolving />

  const restored = restoreBareRoot(location, projects, resolvedBoot, {
    navigation, screens, settings,
    failed: health.isError && !health.isFetching,
  })
  if (restored !== undefined) return restored

  if (boot === null && projects.data === undefined && !projects.isError) return <ScopeResolving />
  const target = boot ?? firstUsableRegisteredProject(projects)
  if (target === null) return <NoProjectsRoute />
  return <Redirect to={`/p/${encodeURIComponent(target)}/${location.search}${location.hash}`} replace />
}

// Moved to `lib/page-title` so the shell container needs no route tree; kept importable from here.
export { pageTitleContext, type PageTitleContext } from './lib/page-title'

function ScreenFallback({ scope }: { scope: 'workspace' | 'project' }) {
  const { pathname } = useLocation()
  const screens = useCockpitScreens()
  const health = useHealth()
  const path = scope === 'project' ? stripProjectPrefix(pathname) : pathname
  const screen = matchScreen(path, scope, screens)
  // Match a second time inside the splat so nested plugin routes start at the screen root.
  if (screen) return <Routes><Route caseSensitive path={`${screen.route.slice(1)}/*`} element={<PluginScreenHost screen={screen} />} /></Routes>
  if (scope === 'project' && !screens && health.isError) {
    return (
      <div role="alert">
        <CenteredState
          title="Could not load page"
          subtitle={health.error.message}
          icon={<CircleAlertIcon />}
          tone="danger"
          actions={<Button onClick={() => void health.refetch()}>Retry</Button>}
        />
      </div>
    )
  }
  if (!screens && !health.isError) return <p role="status">Loading…</p>
  return <NotFoundRoute />
}

function ProjectIndexRedirect() {
  const { search, hash } = useLocation()
  return <ScopedNavigate to={`/needs-you${search}${hash}`} replace />
}

/** The project-scoped route subtree, one definition for the router AND for `matchProjectRoute`,
 *  so the last-page restore agrees with what is actually routed. Only element TREES are built
 *  here; nothing renders. */
function projectScopeRoute(settings: ReturnType<typeof useSettingsSections>) {
  return (
    <Route path="/p/:projectId" element={<ProjectScopeRoute />}>
      <Route index element={<ProjectIndexRedirect />} />
      <Route path="new" element={<NewTaskProjectRoute />} />
      <Route path="needs-you" element={<Suspense fallback={<p role="status">Loading decisions…</p>}><ProjectNeedsYouRoute /></Suspense>} />
      <Route path="working" element={<Suspense fallback={<ActivityLoading />}><ProjectWorkingRoute /></Suspense>} />
      <Route path="finished" element={<Suspense fallback={<p role="status" className="p-6 text-sm text-muted-foreground">Loading tasks…</p>}><ProjectFinishedRoute /></Suspense>} />
      {/* Every task tab shares one layout (hearsay-tools/squawk#4695): it renders the run header,
          Session and Preview itself, so Session stays mounted beside the side tab. The other
          tabs render through its outlet. */}
      <Route path="tasks/:id" element={<TaskPreviewLayout />}>
        <Route index />
        <Route path="preview" />
        {/* Every sub-path is the Overview tab: slices 8 and 9 read their agent views from it. */}
        <Route
          path="overview/*"
          element={
            <Suspense fallback={<p role="status" className="p-6 text-sm text-muted-foreground">Loading overview…</p>}>
              <TaskActivityRoute />
            </Suspense>
          }
        />
        {/* The open tab: shows while a card or standalone ask is open; the layout sends it to Session otherwise. */}
        <Route
          path="needs-you"
          element={
            <Suspense fallback={<p role="status" className="p-6 text-sm text-muted-foreground">Loading items…</p>}>
              <TaskNeedsYouRoute />
            </Suspense>
          }
        />
        <Route
          path="changes"
          element={
            <Suspense fallback={<GitTabLoading tab="changes" />}>
              <TaskChangesRoute />
            </Suspense>
          }
        />
        <Route
          path="files"
          element={
            <Suspense fallback={<GitTabLoading tab="files" />}>
              <TaskFilesRoute />
            </Suspense>
          }
        />
        {/* The reader of a worktree HTML file, opened from Files (hearsay-tools/cezarion#2400): one
            full-screen surface, not a tab. An old `?artifact=` link goes on to the report's tab. */}
        <Route
          path="report"
          element={
            <Suspense fallback={<div data-route="task-report"><h1 className="p-4 text-sm text-soft-foreground">Loading report…</h1></div>}>
              <TaskReportRoute />
            </Suspense>
          }
        />
        {/* A report the task published is a tab (hearsay-tools/squawk#4744); the layout sends a
            report the task does not have to Session once the list has loaded. */}
        <Route
          path="report/:reportId"
          element={
            <Suspense fallback={<p role="status" className="p-6 text-sm text-muted-foreground">Loading report…</p>}>
              <TaskReportTabRoute />
            </Suspense>
          }
        />
        <Route
          path="commits"
          element={
            <Suspense fallback={<GitTabLoading tab="changes" />}>
              <TaskCommitsRoute />
            </Suspense>
          }
        />
        <Route
          path="commits/:sha"
          element={
            <Suspense fallback={<GitTabLoading tab="changes" />}>
              <TaskCommitsRoute />
            </Suspense>
          }
        />
        <Route
          path="issue/:n"
          element={
            <Suspense fallback={<TaskGithubItemLoading kind="issue" />}>
              <TaskGithubItemRoute kind="issue" />
            </Suspense>
          }
        />
        <Route
          path="pr/:n"
          element={
            <Suspense fallback={<TaskGithubItemLoading kind="pr" />}>
              <TaskGithubItemRoute kind="pr" />
            </Suspense>
          }
        />
      </Route>
      {/* The Git view (issue 06 §3): each section is a URL — /git (Recently on main),
          /git/commits (+ /:sha, one commit inside Recently on
          main), /git/not-landed (issue 08), /git/cleanup, /git/branches, and /git/changes (the main tree's uncommitted
          files, from the checkout block). */}
      <Route element={<GitLayout />}>
        <Route
          path="git"
          element={
            <Suspense fallback={<RepoGitLoading />}>
              <RepoGitRoute section="main" />
            </Suspense>
          }
        />
        <Route
          path="git/commits"
          element={
            <Suspense fallback={<RepoGitLoading />}>
              <RepoGitRoute section="main" />
            </Suspense>
          }
        />
        <Route
          path="git/commits/:sha"
          element={
            <Suspense fallback={<RepoGitLoading />}>
              <RepoGitRoute section="main" />
            </Suspense>
          }
        />
        <Route
          path="git/not-landed"
          element={
            <Suspense fallback={<RepoGitLoading />}>
              <RepoGitRoute section="not-landed" />
            </Suspense>
          }
        />
        <Route
          path="git/cleanup"
          element={
            <Suspense fallback={<RepoGitLoading />}>
              <RepoGitRoute section="cleanup" />
            </Suspense>
          }
        />
        <Route
          path="git/branches"
          element={
            <Suspense fallback={<RepoGitLoading />}>
              <RepoGitRoute section="branches" />
            </Suspense>
          }
        />
        <Route
          path="git/changes"
          element={
            <Suspense fallback={<RepoGitLoading />}>
              <RepoGitRoute section="changes" />
            </Suspense>
          }
        />
      </Route>
      {/* The GitHub tab (R6 Step 1.1): issues and PRs are separate list URLs, each item a
          deep link. The nav item is forge-gated in the shell; the routes stay reachable so a
          pasted link renders the honest unavailable explainer instead of a 404. The bare
          `/github` is the one URL that restores the last-selected tab (#417) — `/github/prs`
          and the `:n` deep links are always exactly what they say. */}
      <Route element={<GithubLayout />}>
        <Route
          path="github"
          element={
            <Suspense fallback={<GithubLoading />}>
              {/* `GithubRoute` itself, with `index`, rather than a wrapper component: React
                  reconciles by element type, so any other type here would unmount the route on
                  the hop to `github/issues/:n` and reset its search text — losing the very
                  cross-state hit the user clicked (#730). The `prs` pair below already renders
                  one type across its two paths, which is why it never had that bug. */}
              <GithubRoute view="issues" index />
            </Suspense>
          }
        />
        <Route
          path="github/prs"
          element={
            <Suspense fallback={<GithubLoading />}>
              <GithubRoute view="prs" />
            </Suspense>
          }
        />
        <Route
          path="github/issues/:n"
          element={
            <Suspense fallback={<GithubLoading />}>
              <GithubRoute view="issues" />
            </Suspense>
          }
        />
        <Route
          path="github/prs/:n"
          element={
            <Suspense fallback={<GithubLoading />}>
              <GithubRoute view="prs" />
            </Suspense>
          }
        />
        <Route
          path="github/prs/:n/changes"
          element={
            <Suspense fallback={<GithubLoading />}>
              <GithubRoute view="prs" changes />
            </Suspense>
          }
        />
      </Route>
      {/* The skills catalog (R6 Step 1.4) — its own top-level surface, no settings sub-nav.
          `/settings/skills` redirects here (below) so pasted links keep working. */}
      <Route
        path="skills"
        element={
          <Suspense fallback={<SkillsLoading />}>
            <SkillsRoute />
          </Suspense>
        }
      />
      {/* The workflow builder (R6 Step 1.6): /workflows opens the canvas on the repo's first
          saved chain, /workflows/:name deep-links a specific one. */}
      <Route
        path="workflows"
        element={
          <Suspense fallback={<WorkflowsLoading />}>
            <WorkflowsRoute />
          </Suspense>
        }
      />
      <Route
        path="workflows/:name"
        element={
          <Suspense fallback={<WorkflowsLoading />}>
            <WorkflowsRoute />
          </Suspense>
        }
      />
      {/* Settings (R6 Step 1.3): registry-driven — the section list, nav and routes all come
          from routes/settings/registry.tsx. Hidden sections are NOT routed, so their URLs are
          honest 404s until the section ships (notifications unhides in Step 1.7).
          Only the PROJECT-scoped sections live here (multi-project spec, step 3.5); the
          global ones are the top-level `/settings/global/*` block below. */}
      <Route element={<SettingsLayout scope="project" />}>
        <Route path="settings" element={<Suspense fallback={<p role="status">Loading settings…</p>}><SettingsIndexRoute /></Suspense>} />
        {settingsEntries('project', settings).map((section) => (
          <Route
            key={section.id}
            path={`settings/${section.id}`}
            element={<Suspense fallback={<p role="status">Loading settings…</p>}><SettingsSectionRoute section={section} scope="project" /></Suspense>}
          />
        ))}
      </Route>
      <Route path="settings/skills" element={<SettingsSkillsRedirect />} />
      {/* Preserve scoped bookmarks to sections now owned by the workspace. */}
      {visibleSettingsSections('global').map((section) => (
        <Route
          key={section.id}
          path={`settings/${section.id}`}
          element={<MovedSettingsSectionRedirect sectionId={section.id} />}
        />
      ))}
      <Route path="*" element={<ScreenFallback scope="project" />} />
    </Route>
  )
}

/** A project page the router really serves: its project-relative pattern (`/tasks/:id/changes`)
 *  and the decoded params. Null for the catch-all (not found) and for anything unrouted. */
export function matchProjectRoute(
  pathname: string,
  screens?: ReturnType<typeof useCockpitScreens>,
  settings?: ReturnType<typeof useSettingsSections>,
): ProjectRouteMatch | null {
  const matches = matchRoutes(createRoutesFromElements(projectScopeRoute(settings)), pathname)
  const leaf = matches?.at(-1)
  if (!matches || !leaf) return null
  if (leaf.route.path === '*') {
    const path = stripProjectPrefix(pathname)
    const screen = matchScreen(path, 'project', screens)
    if (!screen) return null
    if (screen.subRoutes?.length) {
      const subMatch = matchRoutes(
        screen.subRoutes.map((subRoute) => ({ path: `${screen.route}/${subRoute.path}`, subRoute })),
        path,
      )?.[0]
      if (subMatch) {
        const subRoute = subMatch.route.subRoute
        const entityParams: Record<string, string> = {}
        for (const [key, value] of Object.entries(subMatch.params)) {
          if (typeof value === 'string' && value.length > 0) entityParams[key] = value
        }
        return {
          pattern: `${screen.route}/${subRoute.path}`,
          params: { projectId: leaf.params.projectId, ...subMatch.params },
          pluginScreen: true,
          ...(subRoute.checkEntity ? {
            screenEntity: { screenId: screen.id, path: subRoute.path, params: entityParams },
          } : {}),
        }
      }
    }
    return { pattern: screen.route, params: { projectId: leaf.params.projectId }, pluginScreen: true }
  }
  const pattern = matches
    .slice(1)
    .map((match) => match.route.path)
    .filter((path): path is string => path !== undefined)
    .join('/')
  return { pattern: `/${pattern}`.replace(/\/$/, '') || '/', params: leaf.params }
}

/** The route map from the spec's "Routing — every surface is a URL" section.
 *
 *  Real URLs, not hash routes: the Hono server serves the built index.html for
 *  every non-/api GET (src/server/static-ui.ts `resolveGetRequest`), so each of
 *  these cold-loads and survives a refresh — `/p/…` paths included.
 *
 *  Project pages live under `/p/:projectId/`. Only the root chooses a project for the visitor.
 */
export function AppRoutes() {
  return appRouteTree(useSettingsSections())
}

export function appRouteTree(settings?: ReturnType<typeof useSettingsSections>) {
  return (
    <Routes>
      <Route path="/" element={<RootLanding />} />
      {projectScopeRoute(settings)}

      <Route path="/needs-you" element={<Suspense fallback={<p role="status">Loading decisions…</p>}><WorkspaceNeedsYouRoute /></Suspense>} />
      <Route path="/working" element={<Suspense fallback={<ActivityLoading route="global-working" />}><WorkspaceWorkingRoute /></Suspense>} />
      <Route path="/finished" element={<Suspense fallback={<p role="status" className="p-6 text-sm text-muted-foreground">Loading tasks…</p>}><WorkspaceFinishedRoute /></Suspense>} />
      <Route path="/tools" element={<Suspense fallback={<p role="status">Loading workspace tools…</p>}><WorkspaceToolsRoute /></Suspense>} />

      {/* No index page: the area lands on its first section (`GLOBAL_SETTINGS_HOME`). */}
      <Route path="/settings/global" element={<Redirect to={GLOBAL_SETTINGS_HOME} replace />} />
      <Route element={<SettingsLayout scope="global" />}>
        {settingsEntries('global', settings).map((section) => (
          <Route
            key={section.id}
            path={settingsSectionPath('global', section.id)}
            element={<Suspense fallback={<p role="status">Loading settings…</p>}><SettingsSectionRoute section={section} scope="global" /></Suspense>}
          />
        ))}
      </Route>

      <Route path="*" element={<ScreenFallback scope="workspace" />} />
    </Routes>
  )
}
