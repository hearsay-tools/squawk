import { RUN_SEARCH_FIELDS, type RunSearchField } from '@open-mercato/cezar-api-client/contract/run-search'
import { SquawkCode } from '@/components/squawk-code'
import type { RunnerSkill } from '@open-mercato/cezar-api-client/contract/runner-skills'
import type { Runner } from '@open-mercato/cezar-api-client'
import { newTaskPrefillHref } from '@/routes/new-task-params'
import { defined } from '@open-mercato/cezar-api-client/contract/defined'
import { CheckIcon, FolderOpenIcon, PlusIcon, SunMoonIcon } from '@/components/design-icons'
import * as React from 'react'
import { useNavigate as useRouterNavigate } from 'react-router'
import { MIN_RUNS_SEARCH_LENGTH, useHealth, useProjects, useRuns, useRunsIndex, useRunsSearch, useRunnerSkills, useUiState } from '@/api/queries'
import { usePaletteRemoteSearch, type PaletteRemoteTask } from '@/components/command-palette-hosts'
import { HostSearchUnansweredNotice } from '@/components/host-search-unanswered'
import { HostBadge, HostStalePill } from '@/components/host-state-pill'
import { useProjectSwitch } from '@/components/use-project-switch'
import { hostTaskHref } from '@/lib/host-context'
import { useNewTaskPanelNavigation } from '@/lib/new-task-panel'
import { scopeTo, useActiveProjectId, useIsOpen, useNavigate, useProjectPath } from '@/lib/project-router'
import type { ProjectListEntry, ProjectsResponse, RunIndexEntry, RunSummary } from '@open-mercato/cezar-api-client'
import { visibleNavItems, workspaceNavItems, type NavItem } from '@/components/nav-items'
import { cockpitRouteHref } from '@/lib/cockpit-route'
import { useHostHealth } from '@/lib/capabilities'
import { projectForgeInfo } from '@/lib/git-actions'
import { RelativeTime } from '@/components/data-primitives'
import { StatusDot } from '@/components/status-dot'
import { NEXT_THEME } from '@/components/theme-toggle'
import { useTheme } from '@/components/theme-provider'
import {
  CommandDialog,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
  CommandShortcut,
} from '@/components/ui/command'
import { deriveAttention } from '@/lib/attention'
import { runStatusPresentation } from '@/lib/status-semantics'
import { OPEN_COMMAND_PALETTE_EVENT } from '@/lib/command-palette-events'
import { orderProjects as orderRegistry } from '@/lib/project-order'
import { isUnread } from '@/lib/read-state'
import { isStation, STATION_NAMES } from '@/lib/station-model'
import { orderSkillsByUsage } from '@/lib/skills'
import { isOwnedWorker, runTitle } from '@/lib/task-groups'
import { isOverlayOpen, useBareKeys } from '@/lib/bare-keys'
import { unsavedInputBlocksKey } from '@/lib/unsaved-input'
import { useCommandShortcut } from '@/lib/use-command-shortcut'
import { useProjectOrder } from '@/lib/use-project-order'

/**
 * The ⌘K command palette (spec, "Cross-cutting"): projects, tasks, views, actions, skills —
 * everything, one keystroke from anywhere.
 *
 * Opened by ⌘K *and* Ctrl+K (the shared `useCommandShortcut` registers both together), by the
 * sidebar footer's hint, or programmatically via `openCommandPalette()`. Escape and selecting
 * anything close it.
 */

// The programmatic-open seam lives in `lib/command-palette-events`; kept importable from here.
export { OPEN_COMMAND_PALETTE_EVENT, openCommandPalette } from '@/lib/command-palette-events'

/** Newest first — the palette's unfiltered Tasks group should lead with what you touched last,
 *  exactly like the sidebar. Stable for equal timestamps (variant groups started together). */
export function orderRuns(runs: readonly RunSummary[]): RunSummary[] {
  return [...runs].sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))
}

/**
 * How the palette ranks a row against the query. Replaces cmdk's default scorer.
 *
 * The default is `command-score`, which matches a SUBSEQUENCE — the query's characters in order,
 * anywhere, with gaps. That is wrong here for a specific and very visible reason: every task's
 * value carries its run id so a pasted id finds its thread, and a run id is a uuid. Typing a task
 * number like `767` then subsequence-matches the stray `7`, `6`, `7` scattered through dozens of
 * unrelated uuids, and those accidents outrank the task actually called "767: …".
 *
 * So: SUBSTRING matching, every whitespace-separated token required (`shop auth` finds the auth
 * task in shop, and nothing else). Ranking, best first:
 *
 *  - a token starting at a word boundary beats one buried mid-word — `767` in `767: fix the thing`
 *    beats `767` inside `…a767b…`, which is exactly the uuid case;
 *  - an earlier match beats a later one, gently, so a title hit outranks an id hit;
 *  - the score is the mean across tokens, so every token has to be good, not just one.
 *
 * Returns 0 to hide the row — cmdk drops anything scoring 0 and sorts the rest descending within
 * each group. Between groups, `rankGroups` orders them by the same score. Together they put the
 * best match at the top of the list rather than wherever its section happens to sit.
 */
export function paletteScore(value: string, search: string, keywords?: string[]): number {
  const query = search.trim().toLowerCase()
  if (query === '') return 1
  const haystack = (keywords?.length ? `${value} ${keywords.join(' ')}` : value).toLowerCase()
  const tokens = query.split(/\s+/)
  let total = 0
  for (const token of tokens) {
    const at = haystack.indexOf(token)
    if (at === -1) return 0
    const boundary = at === 0 || !/[a-z0-9]/.test(haystack[at - 1] ?? '')
    // Decays with distance but never to zero: a late hit still beats no hit.
    total += (boundary ? 1 : 0.5) / (1 + at / 48)
  }
  return total / tokens.length
}

/**
 * What cmdk filters a row on. A row's `CommandItem` spreads this object and `rankGroups` scores
 * it, so the group order always ranks exactly what cmdk filters.
 */
export type PaletteMatch = { value: string; keywords?: string[] }

/**
 * Orders the palette's ranked groups during a search: the group with the best-scoring row first.
 * Ties, and an empty query, keep the order the groups are given in (the sort is stable).
 *
 * cmdk is meant to do this itself and does not: cmdk 1.1.1 (and its `main` at the time of
 * hearsay-tools/cezarion#1476) looks each group up as `[cmdk-group][data-value="<its internal
 * id>"]`, while a group's `data-value` holds its heading. The lookup never matches, so cmdk never
 * moves a group, and the order React renders here is the order the user sees. If a cmdk upgrade
 * fixes that lookup, cmdk will also rank the pinned group (New task) by score, so
 * check this palette's order again then.
 */
export function rankGroups<Group extends { rows: readonly PaletteMatch[] }>(groups: Group[], search: string): Group[] {
  if (search.trim() === '') return groups
  const best = (group: Group) =>
    group.rows.reduce((max, row) => Math.max(max, paletteScore(row.value, search, row.keywords)), 0)
  return groups
    .map((group) => ({ group, score: best(group) }))
    .sort((a, b) => b.score - a.score)
    .map(({ group }) => group)
}

// Keep contract order: the position of a keyword affects its score. The value already
// carries the visible title and identifiers; reader extras and numbers come first below.
const searchFields: readonly RunSearchField[] = RUN_SEARCH_FIELDS
const keywordTexts = searchFields.flatMap((field) => field.kind === 'link'
  || (field.kind === 'text' && field.source === 'summary' && field.scopes.includes('shown')) ? [field.texts] : [])

function taskKeywords(task: PaletteTask): string[] {
  // The palette searches the direct links, not the full PR history in stored search.
  const run = task.pullRequests ? { ...task, pullRequests: [] } : task
  return keywordTexts.flatMap((texts) => texts(run, {})).filter((text): text is string => !!text)
}

/**
 * A task row's match. The id keeps duplicate titles apart; it also lets a pasted run id find its
 * task. `runTitle`, matching the rendered text — filtering on a raw title hidden behind an
 * auto-summary would surface rows for no visible reason.
 *
 * The project name is filter fodder for the same reason it is rendered: with every project's tasks
 * in one list, "shop" has to narrow to shop's tasks. The branch and workflow are the fields the
 * server's run search also matches (#864), so a hit it found there survives cmdk's own filter —
 * and the Tasks table's search reads them too.
 */
function taskMatch(task: PaletteTask, projectName: string | null): PaletteMatch {
  return {
    value: `task ${task.squawkCode ? `@${task.squawkCode} ` : ''}${runTitle(task)} ${task.hostId ? `${task.hostId} ` : ''}${task.projectId ? `${task.projectId} ` : ''}${task.id}`,
    keywords: [
      ...(task.hostLabel ? [task.hostLabel] : []),
      ...(projectName ? [projectName] : []),
      ...(task.projectId && task.projectId !== projectName ? [task.projectId] : []),
      ...referenceKeywords(task),
      ...taskKeywords(task),
    ],
  }
}

/** The `view` prefix keeps values unique across groups and gives "view git" a deterministic hit;
 *  destinations and scope distinguish global and project views that share a label. */
const viewMatch = ({ to, label, places, global }: PaletteView): PaletteMatch => ({
  value: `view ${global ? 'workspace ' : ''}${to}`,
  keywords: [label, ...places],
})

/** The `project` prefix keeps values unique across groups; the id is what makes two same-named
 *  registry entries separately reachable. The root is how you tell apart two checkouts of one
 *  repo — searchable, but not worth a line of its own in a row this dense. */
const projectMatch = (project: ProjectListEntry): PaletteMatch => ({
  value: `project ${project.name} ${project.id}`,
  keywords: [project.root],
})

/** The path suffix keeps values unique when a project skill shadows a global one of the same
 *  name — both stay selectable. */
const skillMatch = (skill: RunnerSkill): PaletteMatch => ({
  value: `skill ${skill.id} ${skill.name} ${skill.path ?? ''}`,
  ...defined({ keywords: skill.description ? [skill.description] : undefined }),
})

const THEME_ACTION_MATCH: PaletteMatch = { value: 'action toggle theme' }

/**
 * One palette task row, whichever project it came from.
 *
 * `RunIndexEntry` with a nullable project: the active project's rows come from `useRuns()`, which
 * knows nothing about ids — and in an unscoped cockpit (the boot project's legacy mount) there is
 * no id to know. `null` therefore means "wherever we already are", which is exactly how the
 * scope-wrapping navigate reads an unprefixed target.
 */
export type PaletteTask = PaletteRemoteTask

/**
 * The query whose results the palette lists in full, or `undefined` until they are: the debounce
 * has not fired, or the server's run search or the host search has not answered it with success
 * (a pending or failed search, or one whose fetch is paused offline even over cached results, is
 * not an answer). A short query that no server
 * searches is answered once the debounce fires. The list carries it as `data-answered-search`,
 * so a reader can tell "no match" from "not answered".
 */
export function answeredPaletteSearch({ search, searched, serverAnswered, remoteAnswered }: {
  search: string
  searched: string
  /** The server's run search succeeded for `searched`, and no fetch of it is running or paused. */
  serverAnswered: boolean
  /** No host search is due, or it succeeded for this query. */
  remoteAnswered: boolean
}): string | undefined {
  const query = search.trim()
  if (query === '' || searched !== search || !remoteAnswered) return undefined
  if (query.length >= MIN_RUNS_SEARCH_LENGTH && !serverAnswered) return undefined
  return query
}

/** How long the palette waits after a keystroke before it asks the server to search runs. */
const PALETTE_SEARCH_DEBOUNCE_MS = 150

/**
 * The runs `useRuns()` answered for, plus every other project's from the cross-project index.
 *
 * `runsProjectId` is WHICH PROJECT `activeRuns` belongs to, and it is not always the active one.
 * `useRuns()` follows the API scope, which is null both for the boot project (`routes.tsx` mounts
 * it unscoped) and on global settings (no scope route at all) — in either case it answers for the
 * BOOT project. Passing the URL's active id here instead would, on global settings, fail to match
 * the index's boot rows and list every boot task twice. The caller resolves it: active id, else
 * the registry's boot slug.
 *
 * Dedup is per RUN, not per project: an index row is dropped only when the live list already has
 * that exact task. The live row wins — it is the one the SSE stream patches, and preferring a
 * snapshot for the project you are looking at would make the palette lag the sidebar beside it.
 * Dropping the whole project instead would be smaller code and a worse failure mode: the moment
 * `runsProjectId` disagreed with what `useRuns()` actually returned, every task in that project
 * would vanish from the palette rather than merely arrive a few seconds stale.
 *
 * Ordering is locality-first, like `orderProjects`: the active project's tasks (newest first),
 * then everyone else's (newest first). An unfiltered palette therefore looks exactly as it did
 * before this became cross-project — typing is what reaches into the other projects, and cmdk
 * scores those hits on merit once you do.
 */
export function mergeTasks(
  activeRuns: readonly RunSummary[],
  runsProjectId: string | null,
  indexed: readonly RunIndexEntry[] | undefined,
  searched: readonly RunIndexEntry[] = [],
): PaletteTask[] {
  const mine: PaletteTask[] = orderRuns(
    activeRuns.filter((run) => !isOwnedWorker(run)),
  ).map((run) => ({ ...run, projectId: runsProjectId }))
  const seen = new Set(mine.map(taskKey))
  // The index first, then the server's search hits (#864): the runs older than a project's
  // window that only a search reaches. Each task once, the fresher source winning.
  const theirs = [...(indexed ?? []), ...searched].filter((entry) => {
    if (isOwnedWorker(entry) || seen.has(taskKey(entry))) return false
    seen.add(taskKey(entry))
    return true
  }).sort((a, b) => b.createdAt.localeCompare(a.createdAt))
  return [...mine, ...theirs]
}

/**
 * A task's PR and issue numbers as palette keywords, bare and with `#` (#864): the server's search
 * matches `864` and `#864` against them, and cmdk's own filter must not then drop the hit because
 * the number is not in the title.
 */
export function referenceKeywords(task: RunSummary): string[] {
  const numbers = new Set<number>()
  for (const url of [task.pullRequestUrl, task.referencedPullRequestUrl, task.referencedIssueUrl]) {
    const match = url ? /\/(\d+)\/?$/.exec(url) : null
    if (match) numbers.add(Number(match[1]))
  }
  for (const number of [task.prNumber, task.issueNumber, task.markerRefs?.pr, task.markerRefs?.issue]) {
    if (typeof number === 'number' && Number.isInteger(number) && number > 0) numbers.add(number)
  }
  return [...numbers].flatMap((number) => [String(number), `#${number}`])
}

/** Stable identity for a row that may come from any local or remote source. */
const taskKey = (task: Pick<PaletteTask, 'hostId' | 'projectId' | 'id'>): string =>
  task.hostId !== undefined
    ? `${task.hostId}/${task.projectId ?? ''}/${task.id}`
    : `${task.projectId ?? ''}/${task.id}`

/**
 * Split the merged list into the default view's lead section and everything else.
 *
 * The section holds finished tasks you have not opened since they finished — `isUnread` from
 * `lib/read-state`, the SAME decider behind the Tasks nav badge and the sidebar rows, not a
 * re-derivation. It is headed "Recently finished" rather than "Unread" because that is what it
 * reads as: Squawk only stamps a read receipt when you open a thread in the cockpit, so a task you
 * followed in the terminal, or simply never clicked, stays technically unread for as long as it
 * exists. Sorted by when they FINISHED (not created) — the question is "what landed while I was
 * away", and that is the order to work through them in.
 *
 * The split is exclusive: a task in this section does NOT appear again under Tasks. One row per
 * task, or the palette teaches you to distrust its own counts.
 */
export function partitionTasks(tasks: readonly PaletteTask[]): {
  recentlyFinished: PaletteTask[]
  otherTasks: PaletteTask[]
} {
  const recentlyFinished = tasks
    .filter((task) => isUnread(task))
    .sort((a, b) => (b.finishedAt ?? '').localeCompare(a.finishedAt ?? ''))
  const led = new Set(recentlyFinished.map(taskKey))
  return { recentlyFinished, otherTasks: tasks.filter((task) => !led.has(taskKey(task))) }
}

/**
 * The rail's order, then the ACTIVE project dropped to the end.
 *
 * The order itself is not computed here: it is `lib/project-order.ts`, the same module the
 * project rail and the project switch use, so the user's hand-picked order
 * (hearsay-tools/cezarion#438, port of open-mercato/cezar#952) reaches the palette and the
 * palette cannot invent a second order for the same registry. Only the active-project rule is the
 * palette's own — this group exists to LEAVE the current project, so selecting the one you are
 * already in is the single row that can do nothing and must never be what an empty query
 * pre-selects. It stays listed rather than filtered out, so typing your own project's name is not
 * a dead end.
 */
export function orderProjects(
  projects: readonly ProjectListEntry[],
  activeProjectId: string | null,
  storedOrder: readonly string[] = [],
): ProjectListEntry[] {
  const ordered = orderRegistry(projects, storedOrder)
  // A stable partition rather than a sort: the picked order must survive being split.
  return [
    ...ordered.filter((project) => project.id !== activeProjectId),
    ...ordered.filter((project) => project.id === activeProjectId),
  ]
}

/** Would the New task panel open behind a dialog or a menu? Not counted: the panel itself, which takes
 *  the focus, and the palette, which closes first. */
const newTaskIsCovered = () => isOverlayOpen(
  document,
  document.querySelector('[data-slot="new-task-panel"]'),
  document.querySelector('[data-slot="dialog-content"]:has([cmdk-root])'),
)

export function CommandPalette({
  canCreateTask = true,
  onNavigateHostHref = (href: string) => window.location.assign(href),
}: {
  canCreateTask?: boolean
  onNavigateHostHref?: (href: string) => void
} = {}) {
  const [open, setOpen] = React.useState(false)
  const navigate = useNavigate()
  const toScoped = useProjectPath()
  const atNewTask = useIsOpen()('/new')
  const panel = useNewTaskPanelNavigation()

  useCommandShortcut('k', () => setOpen((current) => !current))
  const newTask = React.useCallback(() => {
    if (!canCreateTask) return
    setOpen(false)
    if (newTaskIsCovered()) return
    const leaves = !atNewTask && (panel?.leavesPage(toScoped('/new')) ?? true)
    if (!leaves || !unsavedInputBlocksKey()) navigate('/new')
  }, [canCreateTask, navigate, atNewTask, panel, toScoped])
  // Most browsers reserve ⌘N (new window), so the page rarely sees it. `c`-to-create
  // (GitHub/Linear) is the browser-usable accelerator and the one the hint chips advertise;
  // ⌘N stays registered for a window that lets it through.
  useCommandShortcut('n', newTask)
  useBareKeys({ 'new-task': canCreateTask ? newTask : undefined })

  React.useEffect(() => {
    const onOpen = () => setOpen(true)
    window.addEventListener(OPEN_COMMAND_PALETTE_EVENT, onOpen)
    return () => window.removeEventListener(OPEN_COMMAND_PALETTE_EVENT, onOpen)
  }, [])

  return (
    <CommandDialog
      open={open}
      onOpenChange={setOpen}
      title="Command palette"
      description="Search projects, tasks, views, actions, and skills"
      showCloseButton={false}
      filter={paletteScore}
      // Two overrides of the shared dialog, both for this surface only — every other dialog in
      // the cockpit is a form, which wants to stay narrow and centred.
      //
      // WIDTH: wider than the `sm:max-w-lg` default and growing with the viewport. This dialog
      // lists task titles from every project, and at 32rem the useful half of a title truncates.
      //
      // TOP: pinned, replacing `top-1/2 -translate-y-1/2`. A centred dialog re-centres every time
      // the result count changes, so the whole modal — search box included — jumps under the
      // cursor as you type. Anchored near the top it only ever grows downward, and the input you
      // are typing into never moves.
      className={`top-[10vh] translate-y-0 sm:max-w-2xl lg:max-w-3xl xl:max-w-4xl`}
    >
      {/* The body mounts only while the dialog is open (Radix portals nothing when closed), so
          its queries — notably the skills fetch — run on first open, never on app boot. */}
      <PaletteContent close={() => setOpen(false)} canCreateTask={canCreateTask} onNavigateHostHref={onNavigateHostHref} />
    </CommandDialog>
  )
}

/** A headed group of task rows. Recently finished and Tasks share it. */
function TaskGroup({ heading, tasks, projectName, showProject, now, onSelect, onLinkClick }: {
  heading: string
  tasks: PaletteTask[]
  projectName: (task: PaletteTask) => string | null
  showProject: boolean
  now: number
  onSelect: (task: PaletteTask) => void
  onLinkClick: () => void
}) {
  return (
    <CommandGroup heading={heading}>
      {tasks.map((task) => (
        <TaskItem
          key={taskKey(task)}
          task={task}
          projectName={projectName(task)}
          showProject={showProject}
          now={now}
          onSelect={onSelect}
          onLinkClick={onLinkClick}
        />
      ))}
    </CommandGroup>
  )
}

/** One task row. Shared by Unread and Tasks so the two groups can never drift into rendering
 *  or filtering the same task differently — only which group holds it changes. */
function TaskItem({
  task,
  projectName,
  showProject,
  now,
  onSelect,
  onLinkClick,
}: {
  task: PaletteTask
  projectName: string | null
  showProject: boolean
  now: number
  onSelect: (task: PaletteTask) => void
  onLinkClick: () => void
}) {
  const attention = runStatusPresentation(task, deriveAttention(task))
  const label = runTitle(task)
  const remoteHref = task.hostId !== undefined && task.projectId !== null
    ? hostTaskHref(task.hostId, task.projectId, task.id)
    : null
  const content = (
    <>
      <StatusDot tone={attention.tone} shape={attention.shape} pulse={attention.pulse} aria-label={attention.label} role="img" />
      {task.delegation?.role === 'worker' ? <span className="shrink-0 text-xs text-muted-foreground">Worker</span> : null}
      <SquawkCode code={task.squawkCode} tone={attention.tone} />
      <span className="min-w-0 flex-1 truncate">{label}</span>
      {task.hostId !== undefined ? (
        <HostBadge label={task.hostLabel ?? task.hostId} hostId={task.hostId} className="[&_svg]:size-3!" />
      ) : null}
      {task.hostStale ? <HostStalePill /> : null}
      {/* Only in a multi-project workspace, or on remote host hits (desktop) so the remote project is named. */}
      {(showProject || task.hostId !== undefined) && projectName ? (
        <span
          data-slot="palette-task-project"
          className={
            task.hostId !== undefined
              ? 'shrink-0 truncate text-xs text-soft-foreground max-sm:hidden'
              : 'shrink-0 truncate text-xs text-soft-foreground'
          }
        >
          {projectName}
        </span>
      ) : null}
      <RelativeTime iso={task.finishedAt ?? task.createdAt} now={now} className="shrink-0 text-xs text-soft-foreground" />
    </>
  )
  return (
    <CommandItem
      {...taskMatch(task, projectName)}
      data-slot="palette-task"
      data-run-id={task.id}
      data-host-id={task.hostId}
      data-project-id={task.projectId ?? undefined}
      onSelect={() => onSelect(task)}
    >
      {remoteHref ? (
        <a
          href={remoteHref}
          tabIndex={-1}
          data-slot="palette-host-task-link"
          className="-mx-2 -my-3 flex min-w-0 flex-1 items-center gap-2 px-2 py-3 text-inherit no-underline"
          onClick={(event) => {
            event.stopPropagation()
            if (!event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey && event.button === 0) {
              onLinkClick()
            }
          }}
        >
          {content}
        </a>
      ) : content}
    </CommandItem>
  )
}

/** One ranked palette section: the rows a search scores (`rankGroups`) and the group node that
 *  renders them. */
type PaletteGroup = { rows: PaletteMatch[]; node: React.ReactNode }

/** A Views row: a page of the workspace, or of the project the palette acts in. */
type PaletteView = {
  label: string
  /** Both names of a station, so a search finds it by either. */
  places: readonly string[]
  to: string
  icon: React.ComponentType<React.SVGProps<SVGSVGElement>>
  global: boolean
  external?: boolean
}

/** The Views rows: the task pages of the workspace first (multi-project only: with one project they
 *  would repeat that project's own), then the project nav items gated by the active project's forge
 *  and the host's navigation, then every other workspace page. */
function paletteViews({ multiProject, hasProjectScope, projectId, registry, health }: {
  multiProject: boolean
  hasProjectScope: boolean
  projectId: string | null
  registry: ProjectsResponse | undefined
  health: ReturnType<typeof useHostHealth>
}): PaletteView[] {
  const bootProjectId = registry !== undefined ? registry.bootProject : (health?.bootProject ?? null)
  const forge = projectForgeInfo(projectId, registry?.projects, bootProjectId, health?.forge)?.kind === 'github'
  const items = visibleNavItems({ forge, navigation: health?.navigation })
  const workspace = workspaceNavItems(health?.navigation)
  return [
    ...(multiProject ? workspace.filter(isStation).map((item) => paletteView(item, true, `All projects · ${item.label}`)) : []),
    ...(hasProjectScope ? items.map((item) => paletteView(item, false)) : []),
    ...workspace.filter((item) => !isStation(item)).map((item) => paletteView(item, true)),
  ]
}

function paletteView(item: NavItem, global: boolean, label = item.label): PaletteView {
  const { to, icon, external = false } = item
  return { to, icon, external, label, global, places: isStation(item) ? Object.values(STATION_NAMES[item.id]) : [] }
}

/** The ranked groups, in their default order. Each carries the matches of its rows, so a search
 *  can order the groups by their best row (`rankGroups`). New task renders above them and is
 *  never ranked: it is the palette's default action, headless, so ranked below a heading it would read as that
 *  group's row. */
function paletteGroups({
  views, go, goGlobal, orderedProjects, activeProjectId, goProject, otherTasks, searching,
  taskProjectName, showProjectOnTasks, now, selectTask, orderedSkills, skillRunner, theme, nextTheme, setTheme, close,
}: {
  views: PaletteView[]
  go: (to: string, external?: boolean) => void
  goGlobal: (to: string) => void
  orderedProjects: ProjectListEntry[]
  activeProjectId: string | null
  goProject: (projectId: string) => void
  otherTasks: PaletteTask[]
  searching: boolean
  taskProjectName: (task: PaletteTask) => string | null
  showProjectOnTasks: boolean
  now: number
  selectTask: (task: PaletteTask) => void
  orderedSkills: RunnerSkill[]
  skillRunner: Runner
  theme: ReturnType<typeof useTheme>['theme']
  nextTheme: ReturnType<typeof useTheme>['theme']
  setTheme: ReturnType<typeof useTheme>['setTheme']
  close: () => void
}): PaletteGroup[] {
  const groups: PaletteGroup[] = [
    {
      rows: views.map(viewMatch),
      node: (
        <CommandGroup key="views" heading="Views">
          {views.map((view) => {
            const Icon = view.icon
            return (
              <CommandItem
                key={`${view.global ? 'global:' : ''}${view.to}`}
                {...viewMatch(view)}
                data-slot="palette-view"
                data-nav-to={view.to}
                onSelect={() => (view.global && !view.external ? goGlobal(view.to) : go(view.to, view.external))}
              >
                <Icon aria-hidden="true" />
                {view.label}
              </CommandItem>
            )
          })}
        </CommandGroup>
      ),
    },
  ]
  if (orderedProjects.length > 0) {
    groups.push({
      rows: orderedProjects.map(projectMatch),
      node: (
        <CommandGroup key="projects" heading="Projects">
          {orderedProjects.map((project) => {
            const active = project.id === activeProjectId
            // Nothing to open: the folder is gone. The row stays listed (Settings → Projects owns
            // removing it) but cannot be picked, rather than navigating into a project whose
            // every request 4xxs — the same rule the composer's project pill applies.
            const missing = project.status === 'missing'
            return (
              <CommandItem
                key={project.id}
                {...projectMatch(project)}
                data-slot="palette-project"
                data-project-id={project.id}
                disabled={missing}
                onSelect={() => goProject(project.id)}
              >
                <FolderOpenIcon aria-hidden="true" />
                <span className="min-w-0 flex-1 truncate">{project.name}</span>
                {missing ? (
                  <span className="shrink-0 text-xs text-soft-foreground">folder not found</span>
                ) : project.branch !== undefined ? (
                  <span className="shrink-0 font-mono text-xs text-soft-foreground">
                    {project.branch}
                  </span>
                ) : null}
                {active ? (
                  <CheckIcon aria-hidden="true" className="size-3.5 shrink-0 text-link-foreground" />
                ) : null}
              </CommandItem>
            )
          })}
        </CommandGroup>
      ),
    })
  }
  if (otherTasks.length > 0) {
    groups.push({
      // Scored only during a search, so the default view never pays for a pass over every task.
      rows: searching ? otherTasks.map((task) => taskMatch(task, taskProjectName(task))) : [],
      node: (
        <TaskGroup
          key="tasks"
          heading="Tasks"
          tasks={otherTasks}
          projectName={taskProjectName}
          showProject={showProjectOnTasks}
          now={now}
          onSelect={selectTask}
          onLinkClick={close}
        />
      ),
    })
  }
  groups.push({
    rows: [THEME_ACTION_MATCH],
    node: (
      <CommandGroup key="actions" heading="Actions">
        <CommandItem
          {...THEME_ACTION_MATCH}
          data-slot="palette-action"
          data-action="toggle-theme"
          onSelect={() => {
            setTheme(nextTheme)
            close()
          }}
        >
          <SunMoonIcon aria-hidden="true" />
          Toggle theme
          <CommandShortcut className="tracking-normal">
            {theme} → {nextTheme}
          </CommandShortcut>
        </CommandItem>
      </CommandGroup>
    ),
  })
  if (orderedSkills.length > 0) {
    groups.push({
      rows: orderedSkills.map(skillMatch),
      node: (
        <CommandGroup key="skills" heading="Skills">
          {orderedSkills.map((skill) => (
            <CommandItem
              key={JSON.stringify([skill.id, skill.path])}
              {...skillMatch(skill)}
              data-slot="palette-skill"
              data-skill={skill.id}
              onSelect={() => go(newTaskPrefillHref({ skill: skill.id, skillPath: skill.path, runner: skillRunner }))}
            >
              <span className="shrink-0 font-medium">{skill.name}</span>
              {skill.path ? <span className="min-w-0 truncate text-xs">{skill.path}</span> : null}
              {skill.description ? (
                <span className="min-w-0 flex-1 truncate text-xs text-soft-foreground">{skill.description}</span>
              ) : null}
            </CommandItem>
          ))}
        </CommandGroup>
      ),
    })
  }
  return groups
}

/** The query input. */
function paletteInput({ search, setSearch }: {
  search: string
  setSearch: (value: string) => void
}) {
  return (
    <CommandInput
      placeholder="Search projects, tasks, views, actions, skills…"
      value={search}
      onValueChange={setSearch}
    />
  )
}

/** The results list: the ranked groups, with New task pinned first and the recently-finished
 *  section only in the default view. */
function paletteResults({ search, answeredSearch, searching, recentlyFinished, groups, taskProjectName, showProjectOnTasks, now, selectTask, go, showNewTask, close }: {
  search: string
  answeredSearch: string | undefined
  searching: boolean
  recentlyFinished: PaletteTask[]
  groups: PaletteGroup[]
  taskProjectName: (task: PaletteTask) => string | null
  showProjectOnTasks: boolean
  now: number
  selectTask: (task: PaletteTask) => void
  go: (to: string) => void
  showNewTask: boolean
  close: () => void
}) {
  return (
    // The shadcn default is a flat `max-h-[300px]` — about seven rows, on any monitor. Scaled
    // to the viewport instead, so a large screen actually shows the list it has room for.
    // `min-h` keeps a short result set from collapsing the box to nothing, which would move
    // the bottom edge as violently as the old centring moved the top.
    <CommandList data-answered-search={answeredSearch} className="max-h-[55vh] min-h-[14rem] sm:max-h-[60vh] lg:max-h-[68vh]">
      <CommandEmpty>Nothing matches.</CommandEmpty>

      {/* First, headless, and the row an empty query pre-selects: opening ⌘K and pressing
          Enter starts a task. It used to sit ninth in Views with a duplicate down in Actions;
          one authoritative row at the top is what "New task" being the default means. */}
      {showNewTask ? (
        <CommandGroup>
          <CommandItem
            value="new task"
            data-slot="palette-view"
            data-nav-to="/new"
            onSelect={() => { if (newTaskIsCovered()) close(); else go('/new') }}
          >
            <PlusIcon aria-hidden="true" />
            New task
            <CommandShortcut>C</CommandShortcut>
          </CommandItem>
        </CommandGroup>
      ) : null}

      {/* Only in the DEFAULT view. Once you type, splitting tasks by read-state is noise: it
          floats a section of near-misses above the exact match you are looking for, purely
          because that section renders first. Searching gets one ranked Tasks list. */}
      {!searching && recentlyFinished.length > 0 ? (
        <TaskGroup
          heading="Recently finished"
          tasks={recentlyFinished}
          projectName={taskProjectName}
          showProject={showProjectOnTasks}
          now={now}
          onSelect={selectTask}
          onLinkClick={close}
        />
      ) : null}

      {rankGroups(groups, search).map((group) => group.node)}
    </CommandList>
  )
}

/** Said, not silently cut: which projects' matches the server capped (hearsay-tools/cezarion#864). */
function paletteCappedNote({ cappedProjects }: { cappedProjects: string[] }) {
  if (cappedProjects.length === 0) return null
  return (
    <p data-slot="palette-search-truncated" role="status" className="border-t border-border px-3 py-2 text-xs text-soft-foreground">
      More matches in {cappedProjects.join(', ')}. Type more to narrow them.
    </p>
  )
}

function resolvePaletteScope(
  activeProjectId: string | null,
  registry: ReturnType<typeof useProjects>['data'],
  health: ReturnType<typeof useHealth>['data'],
  projectOrder: readonly string[],
  canCreateTask: boolean,
): {
  fallbackProjectId: string | null
  queryProjectId: string | undefined
  fetchProjectQueries: boolean
  hasProjectScope: boolean
  runsProjectId: string | null
} {
  if (activeProjectId !== null) {
    return { fallbackProjectId: null, queryProjectId: undefined, fetchProjectQueries: true, hasProjectScope: true, runsProjectId: activeProjectId }
  }
  if (registry !== undefined) {
    if (registry.bootProject !== null) {
      return {
        fallbackProjectId: registry.bootProject,
        queryProjectId: registry.bootProject,
        fetchProjectQueries: true,
        hasProjectScope: true,
        runsProjectId: registry.bootProject,
      }
    }
    const fallbackProjectId =
      orderProjects(registry.projects, null, projectOrder).find((project) => project.status !== 'missing')?.id ?? null
    const hasProject = fallbackProjectId !== null
    return {
      fallbackProjectId,
      queryProjectId: fallbackProjectId ?? undefined,
      fetchProjectQueries: hasProject,
      hasProjectScope: hasProject,
      runsProjectId: fallbackProjectId,
    }
  }
  const hasBootProject = health !== undefined && health.bootProject !== null
  return {
    fallbackProjectId: health?.bootProject ?? 'default',
    queryProjectId: health?.bootProject ?? undefined,
    fetchProjectQueries: hasBootProject,
    hasProjectScope: health === undefined ? canCreateTask : hasBootProject,
    runsProjectId: null,
  }
}

function PaletteContent({
  close,
  canCreateTask,
  onNavigateHostHref,
}: {
  close: () => void
  canCreateTask: boolean
  onNavigateHostHref: (href: string) => void
}) {
  const navigate = useNavigate()
  // The UNSCOPED twin, for the handful of targets that live outside every project (`/tasks`).
  const routerNavigate = useRouterNavigate()
  // Controlled so the body can tell the default view from a search. cmdk still owns filtering and
  // the order within a group (`paletteScore`); this decides which SECTIONS exist and, through
  // `rankGroups`, their order.
  const [search, setSearch] = React.useState('')
  const searching = search.trim() !== ''
  const activeProjectId = useActiveProjectId()
  const { theme, setTheme } = useTheme()
  // The registry is workspace-scoped (not project-scoped), so this is the ONE list the palette
  // can offer everywhere — including global settings, which has no active project at all. The
  // shell already holds this cache entry; opening the palette costs no extra request.
  const projects = useProjects()
  // Health is cached by the shell's chips; together with the project registry it gates the
  // Views rows so the palette matches the sidebar's active-project forge and navigation items.
  const health = useHealth()
  const registry = projects.data
  // The hand-picked project order (hearsay-tools/cezarion#438), read from the same cached
  // workspace ui-state the rail writes — so a project dragged to the top of the rail is also the
  // top of this list and the fallback target on workspace pages when there is no boot project.
  const { order: projectOrder } = useProjectOrder()
  const { fallbackProjectId, queryProjectId, fetchProjectQueries, hasProjectScope, runsProjectId } = resolvePaletteScope(
    activeProjectId,
    registry,
    health.data,
    projectOrder,
    canCreateTask,
  )
  // Runs are already cached by the sidebar's quick-list; skills fetch here, on first open.
  const runs = useRuns(fetchProjectQueries, queryProjectId)
  const skills = useRunnerSkills(undefined, undefined, fetchProjectQueries, queryProjectId)
  // Skills list most-used → project → global (#519) — the same order every picker renders.
  const uiState = useUiState(fetchProjectQueries, queryProjectId)
  const now = Date.now()

  // Same threshold as the sidebar's grouped nav (`app-shell-container.tsx`): with one registered
  // project there is nowhere to switch TO, and a one-row group would be pure noise.
  const multiProject = registry !== undefined && registry.projects.length > 1
  // The cross-project index answers "which project is this task in", so it is only worth asking
  // when that question has more than one answer. A one-project cockpit issues no request.
  const runsIndex = useRunsIndex(multiProject)

  const orderedProjects = React.useMemo(
    () => (multiProject ? orderProjects(registry.projects, activeProjectId, projectOrder) : []),
    [multiProject, registry, activeProjectId, projectOrder],
  )
  const projectNames = React.useMemo(
    () => new Map((registry?.projects ?? []).map((project) => [project.id, project.name])),
    [registry],
  )
  // What the server finds for the query (hearsay-tools/cezarion#864), a beat after typing stops: every project's runs,
  // at any age, including the ones past each run list's window. In a one-project cockpit too,
  // since its own run list is windowed as well.
  const [searched, setSearched] = React.useState('')
  React.useEffect(() => {
    const timer = setTimeout(() => setSearched(search), PALETTE_SEARCH_DEBOUNCE_MS)
    return () => clearTimeout(timer)
  }, [search])
  const serverSearch = useRunsSearch(searched)
  const remoteSearch = usePaletteRemoteSearch(search)
  const answeredSearch = answeredPaletteSearch({
    search,
    searched,
    serverAnswered: serverSearch.isSuccess && !serverSearch.isPlaceholderData && serverSearch.fetchStatus === 'idle',
    remoteAnswered: remoteSearch.answered,
  })
  const serverHits = searching ? serverSearch.data?.runs : undefined
  // Projects whose matches the server capped (hearsay-tools/cezarion#864): said, not silently cut.
  const localCapped = searching && !serverSearch.isPlaceholderData
    ? (serverSearch.data?.truncated ?? []).map((id) => projectNames.get(id) ?? id)
    : []
  const cappedProjects = [...localCapped, ...remoteSearch.remoteTruncated]
  const localTasks = React.useMemo(
    () => mergeTasks(runs.data ?? [], runsProjectId, runsIndex.data?.runs, serverHits),
    [runs.data, runsProjectId, runsIndex.data, serverHits],
  )
  const tasks = React.useMemo(
    () => (searching && remoteSearch.remoteTasks.length > 0 ? [...localTasks, ...remoteSearch.remoteTasks] : localTasks),
    [localTasks, searching, remoteSearch.remoteTasks],
  )
  const partitioned = React.useMemo(() => partitionTasks(localTasks), [localTasks])
  // Searching flattens the two task sections into one ranked list — see the Tasks group in
  // `paletteGroups` above.
  const recentlyFinished = searching ? [] : partitioned.recentlyFinished
  const otherTasks = searching ? tasks : partitioned.otherTasks
  const showProjectOnTasks = multiProject
  const taskProjectName = (task: PaletteTask): string | null => {
    if (task.projectId === null) return null
    if (task.hostId !== undefined) return remoteSearch.remoteProjectName(task.hostId, task.projectId)
    return projectNames.get(task.projectId) ?? null
  }
  const skillUsage = uiState.data?.skillUsage
  const orderedSkills = React.useMemo(
    () => orderSkillsByUsage(skills.data ?? [], skillUsage),
    [skills.data, skillUsage],
  )

  const go = (to: string, external = false) => {
    close()
    if (external) {
      window.open(cockpitRouteHref(to), '_blank', 'noopener,noreferrer')
      return
    }
    navigate(fallbackProjectId !== null ? scopeTo(fallbackProjectId, to) : to)
  }
  /** A target OUTSIDE every project (`/tasks`, and anything else global that lands later). The
   *  scope-wrapping navigate would prefix it with the active `/p/<id>`, which is not a route. */
  const goGlobal = (to: string) => {
    close()
    routerNavigate(to)
  }
  // An explicit `/p/<id>/…` target, which the scoping wrapper passes through untouched — the
  // whole point of this group is landing in a project that is NOT the active one. `/` is that
  // project's tasks pane, the same door the sidebar group's "More…" opens.
  const projectSwitch = useProjectSwitch()
  const goProject = (projectId: string) => {
    close()
    void projectSwitch.go(projectId)
  }
  /** A task thread in its OWN project — or a full-page link when it lives on a remote host. */
  const selectTask = (task: PaletteTask) => {
    close()
    if (task.hostId !== undefined && task.projectId !== null) {
      onNavigateHostHref(hostTaskHref(task.hostId, task.projectId, task.id))
      return
    }
    navigate(task.projectId === null ? `/tasks/${task.id}` : scopeTo(task.projectId, `/tasks/${task.id}`))
  }
  const nextTheme = NEXT_THEME[theme]
  const shellHealth = useHostHealth(health.data)
  const views = paletteViews({
    multiProject: multiProject || remoteSearch.hasHosts,
    hasProjectScope,
    projectId: activeProjectId ?? fallbackProjectId,
    registry,
    health: shellHealth,
  })
  const groups = paletteGroups({
    views,
    go,
    goGlobal,
    orderedProjects,
    activeProjectId,
    goProject,
    otherTasks,
    searching,
    taskProjectName,
    showProjectOnTasks,
    now,
    selectTask,
    orderedSkills,
    skillRunner: skills.runner,
    theme,
    nextTheme,
    setTheme,
    close,
  })

  if (hasProjectScope && (skills.isError || skills.list?.source === 'unavailable') && searching) {
    groups.push({
      rows: [{ value: search.trim() }],
      node: <CommandGroup key="unchecked-skill" heading="Skills"><CommandItem value={search.trim()} onSelect={() => go(newTaskPrefillHref({ skill: search.trim(), runner: skills.runner }))}>Use skill id “{search.trim()}” (unchecked)</CommandItem></CommandGroup>,
    })
  }

  return (
    <>
      {paletteInput({ search, setSearch })}
      {paletteResults({
        search,
        answeredSearch,
        searching,
        recentlyFinished,
        groups,
        taskProjectName,
        showProjectOnTasks,
        now,
        selectTask,
        go,
        showNewTask: hasProjectScope,
        close,
      })}
      {paletteCappedNote({ cappedProjects })}
      <HostSearchUnansweredNotice
        unanswered={remoteSearch.unanswered}
        error={remoteSearch.searchError}
        warning={remoteSearch.searchWarning}
        className="border-t border-border px-3 py-2"
      />
    </>
  )
}
