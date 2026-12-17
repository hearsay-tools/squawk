import * as React from 'react'
import { useRef, type ReactNode } from 'react'
import { useQueryClient, type InfiniteData } from '@tanstack/react-query'
import { CheckCheckIcon, ListChecksIcon, MoreHorizontalIcon, SearchXIcon, XIcon } from 'lucide-react'

import type { ArchivedRunsResponse, CockpitTaskFilterItem, RunSummary } from '@open-mercato/cezar-api-client'

import { queryKeys, useArchivedRuns } from '@/api/queries'
import { runnerDisplayName, useRunners } from '@/api/runners'
import { useRunCacheWriter } from '@/api/use-run-cache-writer'
import { CenteredState } from '@/components/centered-state'
import { Count, Path, formatFullTime } from '@/components/data-primitives'
import { ArchiveIcon, PlusIcon, SearchIcon, SlidersHorizontalIcon } from '@/components/design-icons'
import { PageShellActionButton, PageShellSparseFooter, pageShellDensity } from '@/components/page-shell'
import { GroupFoldControls, OriginFilter } from '@/components/task-status-groups'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { Link } from '@/lib/project-router'
import {
  isColumnExpanded,
  type NormalizedExpandedColumns,
  type TaskColumnDefinition,
  type TaskColumnId,
} from '@/lib/task-columns'
import { ARCHIVED_WINDOW, listCounts, type BucketLabel, type ListView } from '@/lib/task-groups'
import { availableOrigin, originEmptyText, type originCounts as originCountsFn, type TaskOrigin } from '@/lib/task-origin'
import { DESKTOP_MEDIA_QUERY } from '@/lib/use-desktop'
import type { SearchParamsUpdate } from '@/lib/use-search-params-writer'
import { cn } from '@/lib/utils'
import type { ArchivedPages } from './tasks-overview'

/** A timestamp's full local date and time, for the `title` of a relative age. */
export function fullTime(iso: string | undefined): string | undefined {
  return formatFullTime(iso)
}

/** A page-level view tab's classes: compact underline pill in Tier 1 on desktop, 44px touch target on mobile. */
const VIEW_TAB =
  'inline-flex min-h-tap max-md:min-w-tap max-md:-mb-px md:min-h-0 md:h-8 items-center justify-center gap-1.5 border-b-2 border-transparent px-1 text-[13px] text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring'
const VIEW_TAB_ACTIVE = 'border-accent-text font-medium text-foreground'

/** Active or Archived on a task list, with the number of tasks it holds. */
export function ViewTab({
  view,
  current,
  onSelect,
  count,
  children,
}: {
  view: ListView
  current: ListView
  onSelect: (view: ListView) => void
  /** A number, or `200+` while the list holds a full window and the total is unknown. */
  count: number | string
  children: ReactNode
}) {
  const isActive = view === current
  return (
    <button
      type="button"
      data-slot="overview-tab"
      data-view={view}
      // Same rationale as the sidebar's tabs: these filter one list in place, they do not switch
      // panels — `aria-pressed` is what that actually is.
      aria-pressed={isActive}
      onClick={() => onSelect(view)}
      className={cn(VIEW_TAB, isActive && VIEW_TAB_ACTIVE)}
    >
      {children}
      {count !== 0 ? <span className="tabular-nums">{' · '}<Count value={count} /></span> : null}
    </button>
  )
}

/** Shared Active / Archived tab strip mounted in Tier 1 of Project Tasks and Global Tasks. */
export function TaskViewTabs({
  view,
  onSelect,
  activeCount,
  archivedCount,
  activeLabel = 'Active',
  trailing,
}: {
  view: ListView
  onSelect: (view: ListView) => void
  activeCount: number | string
  archivedCount: number | string
  activeLabel?: string
  trailing?: ReactNode
}) {
  return (
    <div data-slot="tasks-view-tabs" className="flex flex-wrap items-center gap-x-4 gap-y-1">
      <ViewTab view="active" current={view} onSelect={onSelect} count={activeCount}>
        {activeLabel}
      </ViewTab>
      <ViewTab view="archived" current={view} onSelect={onSelect} count={archivedCount}>
        Archived
      </ViewTab>
      {trailing}
    </div>
  )
}

/** The honest absent value of a list cell. */
export function Dash() {
  return <span className="text-xs text-soft-foreground">—</span>
}

export function resultCaption(count: number, incomplete: boolean, needle: string): string {
  return `${count} ${count === 1 ? 'task' : 'tasks'}${incomplete ? ' loaded' : ''}${needle ? ` matching “${needle}”` : ''}`
}

/** The list's count shown inline beside the tabs when informative. */
export function ResultCount({ count, incomplete, needle }: { count: number; incomplete: boolean; needle: string }) {
  return (
    <span
      data-slot="tasks-result-count"
      className={cn(
        'self-center truncate text-xs text-soft-foreground tabular-nums',
        needle === '' && !incomplete && 'sr-only',
      )}
    >
      {resultCaption(count, incomplete, needle)}
    </span>
  )
}

/** A task's branch name as a muted mono chip, cut with an ellipsis; the full name is its tooltip. */
export function BranchChip({ branch }: { branch: string }) {
  return <Path value={branch} variant="chip" />
}

/** A runner's name as its definition in `GET /api/v1/runners` gives it; the id until the list answers. */
export function RunnerName({ runner }: { runner: string }) {
  return runnerDisplayName(useRunners().data, runner)
}

/**
 * Shared bulk actions (`Mark all read` and `Archive finished`) for Tier 1 of both Project Tasks
 * and Global Tasks. On mobile, both sweeps collapse into one `Task actions` overflow menu so the
 * header stays compact above the first row.
 */
export function TaskBulkActions({
  view,
  unread,
  finished,
  archivePending,
  markReadPending = false,
  onMarkAllRead,
  onArchiveFinished,
  focusReturnRef,
  surface = 'both',
}: {
  view: ListView
  unread: number
  finished: number
  archivePending: boolean
  markReadPending?: boolean
  onMarkAllRead: () => void
  onArchiveFinished: () => void
  focusReturnRef?: React.RefObject<HTMLElement | null>
  /** Split desktop header buttons from the mobile toolbar overflow menu while sharing one component. */
  surface?: 'both' | 'desktop' | 'mobile'
}) {
  const archiveSelected = React.useRef(false)
  const [actionsOpen, setActionsOpen] = React.useState(false)
  const sweepable = finished > 0 || archivePending
  const showDesktop = surface !== 'mobile'
  const showMobile = surface !== 'desktop'

  // A CSS-hidden Radix menu would keep its modal focus trap after a desktop resize.
  React.useEffect(() => {
    const media = window.matchMedia?.(DESKTOP_MEDIA_QUERY)
    if (!media) return
    const closeOnDesktop = () => {
      if (media.matches) setActionsOpen(false)
    }
    closeOnDesktop()
    media.addEventListener('change', closeOnDesktop)
    return () => media.removeEventListener('change', closeOnDesktop)
  }, [])

  return (
    <>
      {showDesktop && unread > 0 ? (
        <Button
          type="button"
          variant="outline"
          data-slot="mark-all-read"
          disabled={markReadPending}
          aria-busy={markReadPending}
          className="hidden md:inline-flex"
          onClick={onMarkAllRead}
        >
          <CheckCheckIcon className="size-3.5" aria-hidden="true" />
          Mark all read <Count value={unread} className="text-muted-foreground" />
        </Button>
      ) : null}
      {showDesktop && view === 'active' && finished > 0 ? (
        <Button
          type="button"
          variant="outline"
          data-slot="archive-finished"
          className="hidden md:inline-flex"
          disabled={archivePending}
          aria-busy={archivePending}
          onClick={onArchiveFinished}
        >
          <ArchiveIcon className="size-3.5" aria-hidden="true" />
          Archive finished <Count value={finished} className="text-muted-foreground" />
        </Button>
      ) : null}
      {showMobile && view === 'active' && (sweepable || unread > 0) ? (
        <DropdownMenu open={actionsOpen} onOpenChange={setActionsOpen}>
          <DropdownMenuTrigger asChild>
            <Button
              type="button"
              variant="outline"
              size="icon"
              className="md:hidden"
              aria-label="Task actions"
              aria-busy={archivePending || markReadPending}
            >
              <MoreHorizontalIcon aria-hidden="true" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent
            align="end"
            className="md:hidden"
            onCloseAutoFocus={(event) => {
              if (archiveSelected.current || window.matchMedia?.(DESKTOP_MEDIA_QUERY).matches) {
                event.preventDefault()
                archiveSelected.current = false
                const root = focusReturnRef?.current ?? document
                root.querySelector<HTMLButtonElement>('[data-slot="overview-tab"][data-view="active"]')?.focus()
              }
            }}
          >
            {sweepable ? (
              <DropdownMenuItem
                disabled={archivePending || finished === 0}
                onSelect={() => {
                  archiveSelected.current = true
                  onArchiveFinished()
                }}
              >
                <ArchiveIcon aria-hidden="true" />
                {archivePending ? 'Archiving…' : `Archive finished (${finished})`}
              </DropdownMenuItem>
            ) : null}
            {unread > 0 ? (
              <DropdownMenuItem disabled={markReadPending} onSelect={onMarkAllRead}>
                <CheckCheckIcon aria-hidden="true" />
                {`Mark all read (${unread})`}
              </DropdownMenuItem>
            ) : null}
          </DropdownMenuContent>
        </DropdownMenu>
      ) : null}
    </>
  )
}

function columnCheckboxLabel(column: TaskColumnDefinition): string {
  if (column.id === 'reference') return 'Reference'
  if (column.id === 'memory') return 'Memory'
  return column.summaryLabel ?? column.label
}

/** Shared column selector popover for Project Tasks and Global Tasks. */
export function TaskColumnsPopover({
  columns,
  expandedColumns,
  columnsPending,
  onToggleColumn,
  detailedTable,
  onToggleDetailed,
  showReferences = true,
}: {
  columns: readonly TaskColumnDefinition[]
  expandedColumns: NormalizedExpandedColumns
  columnsPending: boolean
  onToggleColumn: (id: TaskColumnId) => void
  detailedTable?: boolean | undefined
  onToggleDetailed?: (() => void) | undefined
  showReferences?: boolean | undefined
}) {
  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button data-slot="task-columns-trigger" variant="outline" className="hidden md:inline-flex">
          Columns
        </Button>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-72">
        <h2 className="mb-2 text-base font-medium">Visible columns</h2>
        <p className="mb-4 text-xs text-muted-foreground">Task · Always visible</p>
        <div className="grid grid-cols-2 gap-3">
          {columns
            .filter((column) => column.canFold)
            .map((column) => (
              <label key={column.id} className="flex items-center gap-2 text-xs">
                <input
                  data-column-toggle={column.id}
                  type="checkbox"
                  checked={isColumnExpanded(column.id, expandedColumns) && (column.id !== 'reference' || showReferences)}
                  disabled={columnsPending || (column.id === 'reference' && !showReferences)}
                  onChange={() => onToggleColumn(column.id)}
                />
                {columnCheckboxLabel(column)}
                {column.id === 'reference' && !showReferences ? <span className="text-muted-foreground">(no references)</span> : null}
              </label>
            ))}
        </div>
        <p className="mt-4 text-xs text-muted-foreground">
          Saved automatically across task lists.
        </p>
        {onToggleDetailed ? (
          <Button variant="outline" className="mt-4" onClick={onToggleDetailed}>
            {detailedTable ? 'Summary view' : 'Resource columns'}
          </Button>
        ) : null}
      </PopoverContent>
    </Popover>
  )
}

export function useOriginOrOwn(
  origin: TaskOrigin | undefined,
  onChange: ((origin: TaskOrigin) => void) | undefined,
  taskFilters: readonly CockpitTaskFilterItem[] | undefined,
  originsKnown?: boolean | undefined,
) {
  const [own, setOwn] = React.useState<TaskOrigin>('all')
  const knownFilters = originsKnown === false ? undefined : taskFilters
  return [availableOrigin(origin ?? own, knownFilters), onChange ?? setOwn] as const
}

/** A phone's search box holds about 20 characters at the 16px no-zoom floor
 *  (hearsay-tools/squawk#4839). */
export function tasksSearchPlaceholder(desktop: boolean): string {
  return desktop ? 'Search tasks, branches, workflows…' : 'Search tasks…'
}

/**
 * Shared Tier 2 control strip for Project Tasks and Global Tasks: search input, compact origin
 * filter, optional route-specific controls (e.g. Global Tasks Filters button), Columns popover, and
 * compact group fold controls in one horizontal bar.
 */
function TaskSearchInput({
  query,
  onQueryChange,
  placeholder,
  label,
}: {
  query: string
  onQueryChange: (value: string) => void
  placeholder: string
  label: string
}) {
  const searchRef = useRef<HTMLInputElement>(null)
  return (
    <div className="relative min-w-0 flex-1 md:order-1 md:min-w-48">
      <SearchIcon
        className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-soft-foreground"
        aria-hidden="true"
      />
      <input
        type="text"
        value={query}
        onChange={(event) => onQueryChange(event.target.value)}
        placeholder={placeholder}
        aria-label={label}
        ref={searchRef}
        className={cn(
          'h-tap w-full rounded-md border border-input bg-card pl-8 text-base text-foreground outline-none placeholder:text-soft-foreground focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50 md:h-9 md:text-[13px]',
          query ? 'pr-11 md:pr-9' : 'pr-3',
        )}
      />
      {query ? (
        <button
          type="button"
          data-slot="task-search-clear"
          aria-label="Clear search"
          onClick={() => {
            onQueryChange('')
            searchRef.current?.focus()
          }}
          className="absolute top-1/2 right-0 flex size-tap -translate-y-1/2 items-center justify-center rounded-md text-soft-foreground hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring/50 focus-visible:outline-none md:size-9"
        >
          <XIcon className="size-3.5" aria-hidden="true" />
        </button>
      ) : null}
    </div>
  )
}

function MobileOriginToggle({
  active,
  open,
  onToggle,
}: {
  active: boolean
  open: boolean
  onToggle: () => void
}) {
  return (
    <Button
      type="button"
      variant="outline"
      size="icon"
      data-slot="origin-filter-toggle"
      data-active={active}
      aria-label="Filter by origin"
      aria-expanded={open}
      onClick={onToggle}
      className={cn(
        'shrink-0 md:hidden',
        active &&
          'border-accent-strong bg-accent-strong/10 text-accent-text hover:bg-accent-strong/15 hover:text-accent-text',
      )}
    >
      <SlidersHorizontalIcon aria-hidden="true" />
    </Button>
  )
}

export function TaskControlStrip({
  query,
  onQueryChange,
  searchPlaceholder,
  searchLabel,
  origin,
  originCounts,
  taskFilters,
  originsKnown,
  onOriginChange,
  columns,
  expandedColumns,
  columnsPending = false,
  onToggleColumn,
  detailedTable,
  onToggleDetailed,
  showReferences = true,
  groupLabels = [],
  allGroupsCollapsed = false,
  onSetAllFolds,
  extraControls,
  mobileOriginOpen,
  mobileActions,
}: {
  query: string
  onQueryChange: (value: string) => void
  searchPlaceholder: string
  searchLabel: string
  origin: TaskOrigin
  originCounts: ReturnType<typeof originCountsFn>
  taskFilters: readonly CockpitTaskFilterItem[]
  /** False until health has answered: the chips wait so plugin chips never appear later and shift
   *  the layout (hearsay-tools/squawk#5177). Absent reads as known. */
  originsKnown?: boolean | undefined
  onOriginChange: (origin: TaskOrigin) => void
  columns?: readonly TaskColumnDefinition[] | undefined
  expandedColumns?: NormalizedExpandedColumns | undefined
  columnsPending?: boolean | undefined
  onToggleColumn?: ((id: TaskColumnId) => void) | undefined
  detailedTable?: boolean | undefined
  onToggleDetailed?: (() => void) | undefined
  showReferences?: boolean | undefined
  groupLabels?: readonly BucketLabel[] | undefined
  allGroupsCollapsed?: boolean | undefined
  onSetAllFolds?: ((labels: readonly BucketLabel[], folded: boolean) => void) | undefined
  extraControls?: ReactNode
  /** When controlled by a parent filter toggle (Global Tasks), gates mobile OriginFilter visibility. */
  mobileOriginOpen?: boolean | undefined
  /** Mobile-only overflow trigger placed beside Search and Filters on Tier 2. */
  mobileActions?: ReactNode
}) {
  const [ownOriginOpen, setOwnOriginOpen] = React.useState(origin !== 'all')
  const showOriginFilter = originsKnown !== false && taskFilters.length > 0
  const showOwnOriginToggle = mobileOriginOpen === undefined && showOriginFilter
  const originVisibleOnMobile = mobileOriginOpen ?? ownOriginOpen
  const showColumns = Boolean(columns?.length && expandedColumns && onToggleColumn)
  const showFolds = groupLabels.length > 0 && onSetAllFolds !== undefined
  return (
    <div data-slot="tasks-toolbar" className="flex flex-wrap items-center gap-2">
      <div className="flex min-w-0 basis-full items-center gap-2 md:contents">
        <TaskSearchInput
          query={query}
          onQueryChange={onQueryChange}
          placeholder={searchPlaceholder}
          label={searchLabel}
        />
        {extraControls ? <div className="shrink-0 md:order-3">{extraControls}</div> : null}
        {showOwnOriginToggle ? (
          <MobileOriginToggle
            active={ownOriginOpen || origin !== 'all'}
            open={ownOriginOpen}
            onToggle={() => setOwnOriginOpen((open) => !open)}
          />
        ) : null}
        {mobileActions ? <div className="shrink-0 md:hidden">{mobileActions}</div> : null}
      </div>
      {showOriginFilter ? (
        <div className={cn('md:order-2', !originVisibleOnMobile && 'max-md:hidden')}>
          <OriginFilter
            origin={origin}
            counts={originCounts}
            taskFilters={taskFilters}
            onChange={onOriginChange}
            compact
          />
        </div>
      ) : null}
      {showColumns ? (
        <div className="hidden md:order-4 md:block">
          <TaskColumnsPopover
            columns={columns!}
            showReferences={showReferences}
            expandedColumns={expandedColumns!}
            columnsPending={columnsPending}
            onToggleColumn={onToggleColumn!}
            detailedTable={detailedTable}
            onToggleDetailed={onToggleDetailed}
          />
        </div>
      ) : null}
      {showFolds ? (
        <div className="hidden md:order-5 md:block">
          <GroupFoldControls
            onExpand={() => onSetAllFolds(groupLabels, false)}
            onCollapse={() => onSetAllFolds(groupLabels, true)}
            compact
            allCollapsed={allGroupsCollapsed}
          />
        </div>
      ) : null}
    </div>
  )
}

/** How long the task-list header holds its tabs for the scope label before it shows them without one. */
const SCOPE_WAIT_MS = 1_000

/**
 * True only until a query's first answer. A failed first attempt ends the wait, so a registry
 * that errors or retries shows the tabs without a label instead of hiding them.
 */
export function awaitingFirstAnswer(query: { isPending: boolean; failureCount: number }): boolean {
  return query.isPending && query.failureCount === 0
}

/** True once a query has answered, or its first attempt failed: an erroring server still shows
 *  what waits for it, and a later refetch does not hide it again. */
export function answeredOnce(query: { isPending: boolean; failureCount: number; isFetched: boolean }): boolean {
  return !awaitingFirstAnswer(query) || query.isFetched
}

/**
 * The scope label of a task list header, which PageShell renders as the title's `· scope`
 * suffix, and whether the Tier 1 tabs may mount. The label sits before the tabs, so the tabs
 * mount only once the label is known: a label that landed later would move mounted tabs under a
 * tap (hearsay-tools/squawk#4433). Until then `ready` is false and the header holds a placeholder
 * of the row's height, for at most `SCOPE_WAIT_MS`: a registry that never answers must not hide
 * the tabs. Tabs that mounted without a label keep none until the header mounts again, for the
 * same reason.
 */
export function useTaskHeaderScope(
  scope: ReactNode,
  scopePending: boolean | undefined,
  /** False while the route shows no header (an error view): the wait starts over, as a header
   *  that mounts again would. */
  shown = true,
): { scope: ReactNode; ready: boolean } {
  const [mountedWithoutScope, setMountedWithoutScope] = React.useState(false)
  if (!shown && mountedWithoutScope) setMountedWithoutScope(false)
  React.useEffect(() => {
    if (!shown || !scopePending || mountedWithoutScope) return undefined
    const timer = setTimeout(() => setMountedWithoutScope(true), SCOPE_WAIT_MS)
    return () => clearTimeout(timer)
  }, [shown, scopePending, mountedWithoutScope])
  if (!shown || (scopePending && !mountedWithoutScope)) return { scope: undefined, ready: false }
  if (!scope && !mountedWithoutScope) setMountedWithoutScope(true)
  return { scope: mountedWithoutScope ? undefined : scope, ready: true }
}

/**
 * The header fields every task list shares: the title with its `· scope` suffix (desktop only;
 * the mobile top bar already names the scope), and Tier 1, the Active/Archived tabs, behind the
 * scope wait of `useTaskHeaderScope`.
 */
export function taskListHeader({
  title,
  scope,
  status,
}: {
  title: string
  scope: { scope: ReactNode; ready: boolean }
  status: ReactNode
}) {
  return {
    title,
    scope: scope.scope,
    scopeSlot: 'tasks-project-scope',
    hideScopeOnMobile: true,
    status: scope.ready ? (
      <div data-slot="tasks-header-status" className="flex flex-wrap items-center gap-x-3 gap-y-1">
        {status}
      </div>
    ) : (
      <div data-slot="tasks-header-status" aria-busy="true" className="min-h-tap md:min-h-8" />
    ),
  }
}

export function tasksOverviewHeader({
  title = 'Project tasks',
  scope,
  status,
  secondaryActions,
}: {
  title?: string
  scope: { scope: ReactNode; ready: boolean }
  status: ReactNode
  secondaryActions: ReactNode
}) {
  return {
    ...taskListHeader({ title, scope, status }),
    secondaryActions,
    primaryAction: (
      <PageShellActionButton asChild variant="primary" data-slot="new-task-inline">
        <Link to="/new">
          <PlusIcon aria-hidden="true" />
          New task
        </Link>
      </PageShellActionButton>
    ),
  }
}

export function tasksOverviewSparseFooter(
  ready: boolean,
  visibleCount: number,
  view: ListView,
  needle: string,
  mode: 'tasks' | 'finished' = 'tasks',
) {
  if (!ready || visibleCount <= 0 || needle !== '') return undefined
  const label = view === 'archived' ? 'archived' : mode === 'finished' ? 'finished' : 'active'
  return (
    <PageShellSparseFooter
      summary={`${visibleCount} ${label} ${visibleCount === 1 ? 'task' : 'tasks'} in this project.`}
      actions={
        <Button variant="outline" size="sm" asChild>
          <Link to="/new">Start another task</Link>
        </Button>
      }
    />
  )
}

export function tasksOverviewDensity(runs: RunSummary[] | undefined, visibleCount: number) {
  return runs === undefined ? 'full' : pageShellDensity(visibleCount)
}

export function tasksOverviewRootProps(detailedTable: boolean) {
  return { 'data-presentation': detailedTable ? 'resources' : 'summary' }
}

/** How long the Archived tab waits after a keystroke before it asks the server to search. */
const ARCHIVED_SEARCH_DEBOUNCE_MS = 150

/**
 * The Archived tab's reach past the run list's window (#864). The list carries the newest
 * `ARCHIVED_WINDOW` archived tasks; when it holds that many there may be older ones, so the tab
 * reads the server's pages (the first one overlaps the window, which is what lets the next one
 * add rows rather than repeat them). A search on that tab asks the server too, debounced, since
 * the matches can be anywhere in the history.
 */
export function useArchivedPages(runs: readonly RunSummary[] | undefined, view: ListView): {
  pages: ArchivedPages | undefined
  total: number | undefined
  search: (needle: string) => void
} {
  useRunCacheWriter()
  const queryClient = useQueryClient()
  const [typed, setTyped] = React.useState('')
  const [needle, setNeedle] = React.useState('')
  React.useEffect(() => {
    const timer = setTimeout(() => setNeedle(typed), ARCHIVED_SEARCH_DEBOUNCE_MS)
    return () => clearTimeout(timer)
  }, [typed])
  const windowFull = runs !== undefined && listCounts(runs).archived >= ARCHIVED_WINDOW
  const { data, isError, isPlaceholderData, hasNextPage, isFetchingNextPage, fetchNextPage, refetch } =
    useArchivedRuns(needle, view === 'archived' && (needle !== '' || windowFull))
  const loaded = data?.pages
  const pages = React.useMemo<ArchivedPages | undefined>(
    () =>
      loaded || isError
        ? {
            runs: (loaded ?? []).flatMap((page) => page.runs),
            // `placeholderData` keeps the previous text's pages on screen while the next ones load.
            query: isPlaceholderData ? null : needle,
            hasMore: hasNextPage,
            loading: isFetchingNextPage,
            // A failed first page has nothing to continue from, so retrying it is a refetch.
            onLoadMore: () => void (loaded ? fetchNextPage() : refetch()),
            failed: isError,
          }
        : undefined,
    [loaded, isError, isPlaceholderData, needle, hasNextPage, isFetchingNextPage, fetchNextPage, refetch],
  )
  // Only the unfiltered total counts all archived tasks; a search total counts matches.
  const unfiltered =
    needle === ''
      ? loaded
      : queryClient.getQueryData<InfiniteData<ArchivedRunsResponse>>(queryKeys.runs.archived(''))?.pages
  const plainHasMore = unfiltered === undefined ? undefined : unfiltered.at(-1)?.nextCursor != null
  const enrichedPages = React.useMemo(() => pages && { ...pages, plainHasMore }, [pages, plainHasMore])
  return { pages: enrichedPages, total: unfiltered?.[0]?.total, search: setTyped }
}

export function ArchivedOlder({ pages }: { pages: ArchivedPages }) {
  if (pages.failed) {
    return (
      <p role="alert" data-slot="archived-older-error" className="mt-3.5 flex items-center justify-center gap-2.5 text-[13px] text-muted-foreground">
        Could not load older archived tasks.
        <Button variant="outline" onClick={pages.onLoadMore}>
          Retry
        </Button>
      </p>
    )
  }
  if (!pages.hasMore) return null
  return (
    <Button
      data-slot="archived-older"
      variant="outline"
      className="mt-3.5 self-center"
      disabled={pages.loading}
      onClick={pages.onLoadMore}
    >
      {pages.loading ? 'Loading older archived…' : 'Show older archived'}
    </Button>
  )
}

export function TasksLoading({ error, onRetry }: { error?: string | undefined; onRetry?: (() => void) | undefined }) {
  return error ? (
    <div role="alert" className="rounded-xl border border-border bg-card p-6">
      <h2 className="text-lg">Could not load tasks</h2>
      <p className="mt-2 text-sm text-muted-foreground">{error}</p>
      <Button variant="outline" className="mt-4" onClick={onRetry}>
        Retry
      </Button>
    </div>
  ) : (
    <div role="status" aria-label="Loading tasks" className="rounded-xl border border-border bg-card p-6 text-sm text-muted-foreground">
      Loading tasks…
    </div>
  )
}

export function areAllGroupsCollapsed(
  labels: readonly BucketLabel[],
  isCollapsed: (label: BucketLabel) => boolean,
): boolean {
  return labels.length > 0 && labels.every(isCollapsed)
}

/** Write or clear a single URL search parameter. */
export function setParam(key: string, value: string | null): SearchParamsUpdate {
  return (current) => {
    if (value === null) current.delete(key)
    else current.set(key, value)
    return current
  }
}

export function TasksEmptyState({
  view,
  query,
  origin = 'all',
  taskFilters,
  onShowAll,
  mode = 'tasks',
}: {
  view: ListView
  query: string
  origin?: TaskOrigin
  taskFilters?: readonly CockpitTaskFilterItem[] | undefined
  onShowAll?: () => void
  mode?: 'tasks' | 'finished'
}) {
  const needle = query.trim()
  const kind = needle || origin !== 'all' ? 'search-miss' : view === 'archived' ? 'archive' : 'no-tasks'
  return (
    <div data-slot="tasks-empty" data-empty-kind={kind} className="flex flex-1 flex-col">
      {kind === 'search-miss' ? (
        <CenteredState
          heading="h2"
          icon={<SearchXIcon />}
          tone="neutral"
          title="No matching tasks"
          subtitle={needle ? `No tasks match “${needle}”.` : originEmptyText(origin, taskFilters)}
          actions={
            onShowAll ? (
              <Button variant="outline" data-action="clear-task-filters" onClick={onShowAll}>
                Show all tasks
              </Button>
            ) : undefined
          }
        />
      ) : kind === 'archive' ? (
        <CenteredState
          heading="h2"
          icon={<ArchiveIcon />}
          tone="neutral"
          title="Nothing archived yet"
          subtitle="Finished tasks you archive land here."
        />
      ) : (
        <CenteredState
          heading="h2"
          icon={<ListChecksIcon />}
          tone="primary"
          backdrop
          title={mode === 'finished' ? 'No finished tasks yet' : 'No tasks yet'}
          subtitle={mode === 'finished' ? 'Completed tasks appear here.' : 'Describe a task to get started.'}
          actions={
            <Button asChild>
              <Link to="/new">
                <PlusIcon aria-hidden="true" />
                New task
              </Link>
            </Button>
          }
        />
      )}
    </div>
  )
}
