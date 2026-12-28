import type { GithubFilter } from './github-filter-names'
import { GithubSync } from '@/components/github-sync'
import { githubSync } from '@/api/github-sync'
import './github-layout.css'
import { LoaderCircleIcon } from 'lucide-react'
import { Virtualizer } from 'virtua'
import { CheckIcon, ChevronDownIcon, SearchIcon, TriangleAlertIcon, XIcon } from '@/components/design-icons'
import { useContext, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { pageEntryKey, useNewTaskPanelItem } from '@/lib/new-task-panel'
import { useLocation, useParams } from 'react-router'
import { queryScope } from '@open-mercato/cezar-api-client/utils/project-scope'

import { useGithubPages, useProjectRepoBase, useReferenceProjectId } from '@/api/queries'
import type {
  GithubData,
  GithubItem,
  GithubSearchData,
} from '@open-mercato/cezar-api-client'
import { CenteredState } from '@/components/centered-state'
import { GithubIcon } from '@/components/icons'
import { GithubItemBackLink } from '@/components/github-item-back-link'
import { GithubItemDetail } from '@/components/github-item-detail'
import { ReferenceStatusProvider } from '@/components/reference-status'
import { TabLink } from '@/components/tab-link'
import { Button } from '@/components/ui/button'
import { Command, CommandEmpty, CommandInput, CommandItem, CommandList } from '@/components/ui/command'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { cn } from '@/lib/utils'

import { IssueLinkedTasks } from './issue-linked-tasks'
import { allLabels, labelDotStyle } from './github-filter'
import { GithubFilterPills } from './github-filter-list'
import { GithubLoading, GithubPageState } from './github-loading'
import { githubHeaderProps, GithubNothingSelected, GithubPageActions, GithubListLinks } from './github-masthead'
import { GithubRow } from './github-row'
import { referenceColumnWidth, rowReferenceStatus } from './github-row-model'
import { TablePage, pageShellDensity } from '@/components/page-shell'
import { StationPageContext } from '@/components/shell-contexts'
import { useGithubListPaging, type GithubListPaging, type GithubPagesQuery } from './github-paging'
import {
  countTitle, formatCount, githubFilterPath, GITHUB_PAGE_SIZE, openCount, rowIdOf, type FilterCount,
} from './github-sidebar-model'
import { useGithubFilterModel } from './use-github-filter-model'
import { useIsDesktop } from '@/lib/use-desktop'
import { GithubItemBar, useGithubItemBarSlot } from './github-item-bar'
import { ItemStartAction, StartTaskButton, TaskReadNotice, useStartTask } from './item-start-action'
import { useGithubBadges, type GithubBadges } from './use-github-badges'
import { canStartTask, useGithubTasks, useItemTask, type GithubTasks } from './use-github-row-tasks'
import {
  useGithubFilterParam, useGithubListFilters, useGithubSidebarFilter,
  type GithubFilterGate, type GithubListFilters, type GithubSidebarFilter,
} from './use-github-filters'
import { useGithubRowKeys } from './use-github-row-keys'
import { useGithubRefresh } from './use-github-refresh'
import { useGithubCrossStateSearch, type GithubCrossStateSearch } from './use-github-search'
import { useExactGithubItem, useGithubSelection, type ExactGithubItem } from './use-github-selection'

// Moved to the shared detail (#692); re-exported so existing imports keep resolving.
export { groupCommitRuns, type GroupedRow, type ThreadRow } from '@/components/github-item-detail'

/**
 * `/github` — the forge tab: issues/PRs lists, a detail page with markdown body + label chips +
 * checks badge, drag-to-composer, Start task — with every surface a URL: `/github` (issues), `/github/prs`, `/github/issues/:n`, `/github/prs/:n`.
 *
 * The list and the preview use one paged read. The preview has no search or paging of its own.
 * It shows the first ten rows of All open in server order and hydrates checks for just those rows.
 *
 * Data loads a page at a time (hearsay-tools/cezarion#1183): `GITHUB_PAGE_SIZE` rows per side,
 * each side on its own cursor, with the server's exact open totals in the tab labels. The list
 * call fetches neither `statusCheckRollup` (#664) nor comment counts: each PR row's checks glyph
 * and every row's comment badge are hydrated after paint, for the loaded rows only, through
 * `useGithubChecks` and `useGithubCommentCounts`. A cheap React-Query prefetch on row hover/focus
 * warms the thread so an opened item is usually instant.
 *
 * Gating: the shell shows the nav item only when the project's forge is `github` — but the URL
 * stays reachable (pasted links), so an unavailable payload (no forge, or another forge without
 * the list method) renders the honest explainer with the server's own reason, never an error.
 */

export type GithubView = 'issues' | 'prs'

/** Lists and details share this route type so cross-state search survives the detail hop. */
export function GithubRoute({ view, changes = false }: { view: GithubView; changes?: boolean }) {
  const page = useRef<HTMLDivElement>(null)
  const [wide, setWide] = useState(false)
  // Match the CSS container, not the window. Only mount the controls and rows on screen.
  useLayoutEffect(() => {
    const host = page.current!
    setWide(host.getBoundingClientRect().width >= 1100)
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(([entry]) => {
      if (entry) setWide(entry.contentRect.width >= 1100)
    })
    observer.observe(host)
    return () => observer.disconnect()
  }, [])
  const { n } = useParams()
  const location = useLocation()
  const panel = useNewTaskPanelItem()
  const issuesPage = view === 'issues' && n === undefined
  // Only the entry that opened the panel follows its item. A subsequent tab click wins.
  const fromPreview = issuesPage && !wide && panel?.kind === 'pr' && pageEntryKey(location) !== location.key
  return (
    <div ref={page} data-slot="gh-page" className="min-h-full w-full min-w-0">
      <GithubPage view={fromPreview ? 'prs' : view} changes={changes} preview={issuesPage && wide} fromPreview={fromPreview} />
    </div>
  )
}

function previewPrs(preview: boolean, gh: GithubData | undefined) {
  return preview && gh?.available ? gh.prs.slice(0, 10) : []
}

// A Git remote can keep the old path after a rename. GitHub knows the current owner/name.
function githubTaskRepo(base: string | undefined, repo: string | undefined) {
  if (!base || !repo) return base
  try {
    return `${new URL(base).origin}/${repo}`
  } catch {
    return base
  }
}

function GithubPage({ view, changes, preview, fromPreview }: {
  view: GithubView
  changes: boolean
  preview: boolean
  fromPreview: boolean
}) {
  const { n } = useParams()
  const stationContext = useContext(StationPageContext)
  const filterParam = useGithubFilterParam(view, fromPreview)
  const { rawFilterParam, activeFilter, narrows } = filterParam
  const isDesktop = useIsDesktop()
  // Paged (hearsay-tools/cezarion#1183): `list` is the infinite query, `gh` every loaded page.
  const { pages: list, data: gh } = useGithubPages(GITHUB_PAGE_SIZE)
  // Remember the row across the detail hop, not a scroll offset that depends on the page width.
  const [origin, setOrigin] = useState<{ item: GithubItem; path: string } | null>(null)
  // The list state, each hook reading what the ones above it derived. Every one of them must sit
  // ABOVE the early returns, so the open set is derived from the payload rather than from the
  // post-filter rows, and each request and effect keeps its place.
  const filters = useGithubListFilters(filterParam)
  // The shell already reads the project host, even when both open lists are empty.
  const base = useProjectRepoBase(undefined, { enabled: false })
  const repo = githubTaskRepo(base, gh?.repo)
  const sidebar = useGithubSidebarFilter(view, gh, filterParam, repo)
  const search = useGithubCrossStateSearch(view, gh, filters, sidebar)
  const selection = useGithubSelection(view, n, search.forgeSearch, sidebar)
  const exact = useExactGithubItem(view, gh, selection.selectedNumber, sidebar, selection.remoteDetail)
  const recent = previewPrs(preview, gh)
  const extraPrs = view === 'prs' ? [...search.searchHits, ...sidebar.openItems] : recent
  const badges = useGithubBadges(view, list, gh, selection.selectedNumber, extraPrs)
  const refresh = useGithubRefresh()
  const paging = useGithubListPaging(view, list, gh, sidebar.backedQuery, filters.narrowing)
  const tasks = useGithubTasks(repo)

  if (!gh) {
    if (list.isError) {
      return (
        <GithubPageState
          icon={<TriangleAlertIcon size={16} />}
          tone="danger"
          title="Could not load GitHub"
          subtitle={list.error.message}
        />
      )
    }
    return <GithubLoading />
  }

  const onRefresh = () => refresh.mutate(exact.exactTargetRef.current)

  if (!gh.available) {
    return <GithubUnavailable reason={gh.reason} refreshing={refresh.isPending} onRetry={onRefresh} />
  }

  const { labelColors, labelOptions } = githubLabels(gh, search.searchPayload, sidebar.openItems, sidebar.fullList)
  const selected = selectGithubItem({
    number: selection.selectedNumber,
    fullList: sidebar.fullList,
    filterRows: sidebar.filterRows,
    remoteDetail: selection.remoteDetail,
    exactDetail: exact.exactDetail,
  })
  const { linkFilter, listPath } = githubListLinks(view, rawFilterParam, activeFilter, narrows)
  const rows: GithubRowContext = {
    view,
    filter: linkFilter,
    narrows,
    colors: labelColors,
    returnUrl: origin?.path === listPath ? origin.item.url : null,
    onOpen: (item) => setOrigin({ item, path: listPath }),
    checksMap: badges.checksMap,
    commentsOf: badges.commentsOf,
    tasks,
    referenceWidth: referenceColumnWidth([...search.items, ...search.searchHits]),
  }
  const verdict = githubListVerdict(view, filters, sidebar.filterGate, search)

  const sync = visibleGithubSync(list, search, sidebar, badges, exact)
  const header = githubHeaderProps(stationContext, {
    isDesktop,
    gh: { ...gh, sync },
    actions: { refreshing: refresh.isPending, onRefresh },
  })

  // A detail URL is a page of its own: the item at full width, with Back to the same list. The
  // route stays mounted across the hop, so the search text and its cross-state hits survive.
  if (n !== undefined) {
    return (
      <TablePage
        route="github"
        density="full"
        headerSpacing="compact"
        className="pb-4"
      >
        {/* List, search and badge reads answer after the detail paints: only a failure may
            mount above Back (hearsay-tools/squawk#5607). The list masthead shows freshness. */}
        <GithubSync failuresOnly sync={sync} retry={onRefresh} pending={refresh.isPending} />
        <TaskReadNotice tasks={tasks} />
        <GithubDetailPane
          view={view}
          selected={selected}
          selectedNumber={selection.selectedNumber}
          exact={exact}
          repo={repo}
          rows={rows}
          listPath={origin && origin.item.url === selected?.url ? origin.path : listPath}
          changes={changes}
          // The detail keeps only a quiet icon Refresh on its Back line at every width: list-level
          // actions stay on the list, so Start task is the one strong action.
          pageActions={<GithubPageActions refreshing={refresh.isPending} onRefresh={onRefresh} compact />}
        />
      </TablePage>
    )
  }

  const density = pageShellDensity(search.items.length + search.searchHits.length + recent.length)
  return (
    <TablePage
      route="github"
      density={density}
      headerSpacing="compact"
      className="pb-[calc(90px+env(safe-area-inset-bottom))] md:pb-4"
      header={header}
    >
      <GithubColumns returnUrl={rows.returnUrl} search={search} recent={recent} paging={paging} preview={preview}>
        <div className="flex min-w-0 flex-col gap-2.5">
          <header data-slot="gh-header" className="flex shrink-0 flex-col gap-3 bg-background">
            <GithubSync failuresOnly sync={sync} retry={onRefresh} pending={refresh.isPending} />
            <TaskReadNotice tasks={tasks} />
            {preview ? null : <GithubTabs view={view} gh={gh} />}
            <GithubFilterPicker repo={repo} view={view} activeFilter={activeFilter} narrows={narrows} />
            <GithubFilterToolbar view={view} filters={filters} labelOptions={labelOptions} labelColors={labelColors} />
          </header>
          <GithubListPane view={view} rows={rows} verdict={verdict} search={search} sidebar={sidebar} list={list} paging={paging} />
          {view === 'prs' ? <GithubListLinks /> : null}
          {search.items.length || search.searchHits.length || recent.length ? (
            <p className="hidden text-xs text-muted-foreground md:block">J / K next or previous row · Enter open</p>
          ) : null}
        </div>
        {preview ? <GithubPreview rows={rows} items={recent} total={openCount(gh, 'prs')} /> : null}
      </GithubColumns>
    </TablePage>
  )
}

function GithubPreview({ rows, items, total }: { rows: GithubRowContext; items: GithubItem[]; total: FilterCount }) {
  const context: GithubRowContext = {
    ...rows, view: 'prs', preview: true, filter: null, narrows: '', referenceWidth: referenceColumnWidth(items),
    commentsOf: () => undefined,
  }
  return (
    <section data-slot="gh-preview" aria-label="Pull requests" className="min-w-0">
      <h2 className="text-base font-semibold">Pull requests <span title={countTitle('all-prs', total)} className="font-normal text-muted-foreground">· {formatCount(total)}</span></h2>
      <p className="mb-3 text-[13px] text-muted-foreground">The newest open ones.</p>
      {items.length ? <GithubStaticRows items={items} rows={context} /> : <p className="text-sm text-muted-foreground">No open pull requests.</p>}
      <GithubListLinks preview />
    </section>
  )
}

/** The label chips' colors and the label narrow's options. A closed item often wears labels no
 *  open one does; its own colors win nothing over the repo map, they only fill the gaps. */
function githubLabels(
  gh: GithubData,
  searchPayload: GithubSearchData | null,
  openItems: readonly GithubItem[],
  fullList: readonly GithubItem[],
) {
  const labelColors = { ...searchPayload?.labelColors, ...gh.labelColors }
  const labelOptions = allLabels([...openItems, ...fullList, ...(searchPayload?.items ?? [])])
  return { labelColors, labelOptions }
}

/** The item the detail URL names; the list (no `:n`) selects nothing. The selection may point at
 *  an item outside the current filter — keep resolving it from the full list so a deep link to #N
 *  still opens even while a filter is active. A found-on-GitHub row resolves through the retained
 *  search item, and anything else through the exact fetch. */
function selectGithubItem({ number, fullList, filterRows, remoteDetail, exactDetail }: {
  number: number | null
  fullList: readonly GithubItem[]
  filterRows: readonly GithubItem[] | null
  remoteDetail: GithubItem | null
  exactDetail: GithubItem | null
}): GithubItem | null {
  if (number === null) return null
  return fullList.find((item) => item.number === number) ??
    filterRows?.find((item) => item.number === number) ??
    remoteDetail ??
    exactDetail ??
    null
}

/** Every link out of a list keeps its filter and narrows, so Back and the detail tabs return to
 *  the same list. */
function githubListLinks(view: GithubView, rawFilterParam: string | null, activeFilter: GithubFilter, narrows: string) {
  const linkFilter = rawFilterParam === null ? null : activeFilter
  const listPath = githubFilterPath(view, linkFilter, undefined, '', narrows)
  return { linkFilter, listPath }
}

/**
 * What the empty list has to say for itself, or `null` when the "Found on GitHub" section below
 * already says it. Resolved BEFORE the wrapper rather than inside it (#838): as the contents of
 * a padded `<div>`, a null verdict still rendered the padding, leaving an empty ~2rem gap above
 * that heading. The search-hits case stays below `searching` in the chain on purpose — while a
 * new query is in flight over stale hits, the spinner is the honest thing to show.
 */
function githubListVerdict(
  view: GithubView,
  { query, filtering }: GithubListFilters,
  filterGate: GithubFilterGate | null,
  { searching, searchFailed, searchFailureReason, metadataFailure, searchHits, searchPayload, items }: GithubCrossStateSearch,
): ReactNode {
  const noun = view === 'issues' ? 'issues' : 'pull requests'
  if (filterGate) {
    return (
      <p role="status" className="flex items-center gap-1.5" data-slot="gh-filter-gate" data-kind={filterGate.kind}>
        {filterGate.kind === 'loading' ? <LoaderCircleIcon aria-hidden="true" className="size-3.5 motion-safe:animate-spin" /> : null}
        {filterGate.message}
      </p>
    )
  }
  if (!filtering) return <p>No open {noun}.</p>
  if (searching) {
    return (
      <p className="flex items-center gap-1.5">
        <LoaderCircleIcon aria-hidden="true" className="size-3.5 motion-safe:animate-spin" />
        Searching GitHub for “{query.trim()}”…
      </p>
    )
  }
  if (searchFailed) {
    if (searchHits.length > 0) {
      return <p role="status">Showing previous results. GitHub could not be refreshed: {searchFailureReason}. Use Refresh to try again.</p>
    }
    if (items.length > 0) return <p>GitHub could not be searched: {searchFailureReason}.</p>
    return (
      <p>
        No open {noun} match your filter, and GitHub could
        not be searched: {searchFailureReason}.
      </p>
    )
  }
  if (metadataFailure) return <p role="status">Cannot apply the selected filters to GitHub results: {metadataFailure}</p>
  if (searchHits.length > 0) return null
  if (searchPayload?.truncated) {
    return <p>No matches within GitHub’s first matches. Narrow your search to check more specific results.</p>
  }
  if (searchPayload && items.length > 0) return <p>No additional {noun} match your filter on GitHub.</p>
  if (searchPayload) {
    // Earned, not assumed: only a search that actually answered for THIS narrow licenses the
    // cross-state verdict. A label-only filter never asks the forge at all (`shouldSearchForge`
    // requires a non-empty query), so claiming "closed or merged" there would be the same
    // unfounded certainty in a different costume.
    return (
      <p>
        No {noun} match your filter — open, closed or
        merged.
      </p>
    )
  }
  return <p>No open {noun} match your filter.</p>
}

/** The forge cannot be reached from here: the honest explainer with the server's own reason,
 *  never an error. */
function GithubUnavailable({ reason, refreshing, onRetry }: {
  reason: string | undefined
  refreshing: boolean
  onRetry: () => void
}) {
  return (
    <GithubPageState
      icon={<GithubIcon />}
      tone="neutral"
      title="GitHub is unavailable here"
      subtitle={reason ?? 'unknown reason'}
      actions={
        <Button
          variant="outline"
          data-action="gh-retry"
          disabled={refreshing}
          onClick={onRetry}
        >
          Try again
        </Button>
      }
    >
      <p className="text-xs leading-relaxed text-muted-foreground">
        The tab needs the <span className="font-mono">gh</span> CLI, logged in (
        <span className="font-mono">gh auth login</span>), and a repo with a GitHub remote.
        Everything else in Squawk works without it.
      </p>
    </GithubPageState>
  )
}

/** The one-column tabs with their open totals. On a phone each tab is
 *  a 44px tap target. */
function GithubTabs({ view, gh }: {
  view: GithubView
  gh: GithubData
}) {
  return (
    <div data-slot="gh-tabs" className="flex min-h-tap flex-wrap items-center gap-3">
      <TabLink to="/github" active={view === 'issues'} className="max-md:h-tap">
        Issues · {formatCount(openCount(gh, 'issues'))}
      </TabLink>
      <TabLink to="/github/prs" active={view === 'prs'} className="max-md:h-tap">
        Pull requests · {formatCount(openCount(gh, 'prs'))}
      </TabLink>
    </div>
  )
}

/** The active view’s chips at every width. */
function GithubFilterPicker({ view, activeFilter, narrows, repo }: { view: GithubView; activeFilter: GithubFilter; narrows: string; repo: string | undefined }) {
  const model = useGithubFilterModel(queryScope(), repo)
  return <GithubFilterPills model={model} view={view} activeId={rowIdOf(view, activeFilter)} narrows={narrows} />
}

/** The search box and the label narrow, on one line at every width: two controls cannot
 *  overflow a phone. Clear filters joins them only while a narrow is on, at every width. */
function GithubFilterToolbar({ view, filters, labelOptions, labelColors }: {
  view: GithubView
  filters: GithubListFilters
  labelOptions: readonly string[]
  labelColors: Record<string, string>
}) {
  return (
    <div data-slot="gh-filter-toolbar" className="flex items-center gap-2">
      <div className="relative min-w-0 flex-1">
        <SearchIcon size={16}
          aria-hidden="true"
          className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground"
        />
        <input
          type="search"
          data-slot="gh-search"
          aria-label={`Search ${view}`}
          placeholder={view === 'issues' ? 'Filter issues…' : 'Filter pull requests…'}
          value={filters.query}
          onChange={(event) => filters.setQuery(event.target.value)}
          className="min-h-tap w-full rounded-md border border-card-edge bg-card shadow-card py-1 pr-2.5 pl-8 text-[13px] text-foreground outline-none focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50"
        />
      </div>
      <LabelFilter
        options={labelOptions}
        colors={labelColors}
        selected={filters.labelFilter}
        onChange={filters.setLabelFilter}
      />
      {/* A phone has no room for the words beside the search box, so it draws the cross alone and
          only while there is a narrow to clear; a desktop keeps the disabled button in place. */}
      <button
        type="button"
        disabled={!filters.narrowing}
        data-slot="gh-clear-filters"
        className="inline-flex min-h-tap min-w-tap shrink-0 items-center justify-center rounded-md border border-input bg-card px-3 text-sm font-medium text-foreground transition-colors hover:bg-muted disabled:hidden max-md:px-0"
        onClick={filters.clearFilters}
      >
        <XIcon size={16} aria-hidden="true" className="size-4 md:hidden" />
        <span className="max-md:sr-only">Clear filters</span>
      </button>
    </div>
  )
}

/** What a list row reads besides its item, shared by the open rows, the search hits and the
 *  detail page. */
type GithubRowContext = {
  view: GithubView
  /** The list's `?filter=`, carried into every link out of the list. */
  filter: GithubFilter | null
  /** The list's narrows (`githubListNarrows`), carried with `filter`. */
  narrows: string
  colors: Record<string, string>
  preview?: boolean
  /** The row to bring into view on return. */
  returnUrl: string | null
  onOpen: (item: GithubItem) => void
  checksMap: GithubBadges['checksMap']
  commentsOf: GithubBadges['commentsOf']
  tasks: GithubTasks
  /** The number-chip column's width, one for the whole list (`referenceColumnWidth`). */
  referenceWidth: number
}

/** The checks glyph to show for an item: the lazily-hydrated value overrides the list's `null`
 *  (#664). Only PRs have checks. */
function resolvedChecks(item: GithubItem, checksMap: GithubBadges['checksMap']) {
  return item.kind === 'pr' ? checksMap?.[item.number] ?? item.checks : item.checks
}

/** `crossState`: the row is a search hit that may be closed or merged, so the list claims no
 *  state for it. */
function renderGithubRow(item: GithubItem, rows: GithubRowContext, crossState = false) {
  return (
    <GithubRow
      item={item}
      view={rows.view}
      filter={rows.filter}
      narrows={rows.narrows}
      colors={rows.colors}
      returning={rows.returnUrl === item.url}
      onOpen={() => rows.onOpen(item)}
      checks={resolvedChecks(item, rows.checksMap)}
      comments={rows.commentsOf(item)}
      status={rowReferenceStatus(item, crossState)}
      tasks={rows.tasks}
      referenceWidth={rows.referenceWidth}
      preview={rows.preview === true}
    />
  )
}

/** The open list knows its issues are open. Open PRs need review and conflict facts, and a
 *  search hit of either kind can be closed or merged. Share one subscription across the lists. */
function GithubColumns({ returnUrl, search, recent, paging, preview, children }: {
  returnUrl: string | null
  search: GithubCrossStateSearch; recent: GithubItem[]; paging: GithubListPaging; preview: boolean; children: ReactNode
}) {
  const keys = useGithubRowKeys(search, recent, paging, returnUrl)
  const projectId = useReferenceProjectId()
  const items = [...search.items.filter(item => item.kind === 'pr'), ...search.searchHits, ...recent]
  const requests = projectId
    ? items.map(item => ({ projectId, kind: item.kind === 'pr' ? 'PR' as const : 'Issue' as const, number: item.number }))
    : []
  return (
    <ReferenceStatusProvider projectId={projectId} requests={requests} allLoadedPages>
      <div {...keys} data-slot="gh-columns" data-split={preview || undefined}>{children}</div>
    </ReferenceStatusProvider>
  )
}

/** The full-width list: the open rows or the empty list's verdict, the paging footer, the list's
 *  notes and the cross-state hits. The page's `main` scrolls it. */
function GithubListPane({ view, rows, verdict, search, sidebar, list, paging }: {
  view: GithubView
  rows: GithubRowContext
  verdict: ReactNode
  search: GithubCrossStateSearch
  sidebar: GithubSidebarFilter
  list: GithubPagesQuery
  paging: GithubListPaging
}) {
  const { items, searchHits } = search
  return (
    <section
      ref={paging.setListEl}
      data-slot="gh-list"
      className="relative flex w-full min-w-0 flex-col border-t border-border"
    >
      {items.length === 0 ? (
        // Nothing in the OPEN list matched. Rather than the old flat "no match" — which was a
        // lie whenever the item existed but was closed or merged (#730) — report what the forge
        // search found, is finding, or could not do. No verdict to report (the hits below are
        // the answer) means no wrapper at all, so its padding cannot leave a gap.
        verdict && (
          <div data-slot="gh-empty" className="px-4 py-4 text-sm text-muted-foreground">
            {verdict}
          </div>
        )
      ) : (
        <GithubListRows items={items} rows={rows} paging={paging} />
      )}

      {paging.pagingAvailable ? <GithubLoadMore view={view} list={list} paging={paging} /> : null}

      <GithubFilterNote backedQuery={sidebar.backedQuery} filterSearch={sidebar.filterSearch} />

      {items.length > 0 && search.searchWanted && verdict ? (
        <div data-slot="gh-search-status" role="status" className="px-4 py-4 text-sm text-muted-foreground">
          {verdict}
        </div>
      ) : null}

      {/* Cross-state hits (#730) — rendered under their own heading so it is never ambiguous
          whether a row came from the open list or from a search that reached past it. */}
      {searchHits.length > 0 ? <GithubSearchHits hits={searchHits} searchPayload={search.searchPayload} rows={rows} /> : null}
    </section>
  )
}

/** The open rows, virtualized against the element that really scrolls them once it is known. */
function GithubListRows({ items, rows, paging }: {
  items: readonly GithubItem[]
  rows: GithubRowContext
  paging: GithubListPaging
}) {
  const { setRowsEl, scrollOwner, listEl, scrollOwnerRef, startMargin } = paging
  const { virtualizer } = paging
  // Back from a detail page lands on the row it was opened from,
  // not the top of the list. Once per mount, after the virtualizer exists: the shell's own reset
  // to the top runs in a layout effect, before this.
  const revealed = useRef(false)
  useEffect(() => {
    if (revealed.current || !scrollOwner) return
    revealed.current = true
    const index = items.findIndex((item) => item.url === rows.returnUrl)
    if (index >= 0) virtualizer.current?.scrollToIndex(index, { align: 'start' })
  }, [scrollOwner, items, rows.returnUrl, virtualizer])
  // The item wrapper carries what the old `ul > li` selectors did: a virtualizer puts
  // its own element around each child, so a sibling selector cannot reach the next row.
  const rendered = items.map((item, index) => (
    <div
      key={item.url}
      role="listitem"
      data-slot="gh-row-item"
      data-divided={index > 0 || undefined}
    >
      {renderGithubRow(item, rows)}
    </div>
  ))
  // Keyed by the owner, so a breakpoint that moves the scroll owner remounts the
  // virtualizer against the new one instead of keeping the stale scroll offset.
  return (
    <div ref={setRowsEl} data-slot="gh-rows" data-virtualized={scrollOwner ? 'true' : undefined} role="list">
      {scrollOwner ? (
        <Virtualizer ref={virtualizer} key={scrollOwner === listEl ? 'list' : 'main'} scrollRef={scrollOwnerRef} startMargin={startMargin}>
          {rendered}
        </Virtualizer>
      ) : rendered}
    </div>
  )
}

/** The paging footer: the sentinel the next page loads from, and what the paging is doing. */
function GithubLoadMore({ view, list, paging }: { view: GithubView; list: GithubPagesQuery; paging: GithubListPaging }) {
  return (
    <div
      ref={paging.loadMoreRef}
      data-slot="gh-load-more"
      tabIndex={-1}
      className="flex min-h-6 items-center justify-center gap-1.5 px-4 pb-3 text-xs text-muted-foreground"
    >
      {list.isFetchingNextPage ? (
        <>
          <LoaderCircleIcon aria-hidden="true" className="size-3.5 motion-safe:animate-spin" />
          Loading more…
        </>
      ) : list.isFetchNextPageError ? (
        <>
          Could not load more.
          <button
            type="button"
            data-slot="gh-load-more-retry"
            onClick={() => void list.fetchNextPage()}
            className="font-medium text-accent-text hover:underline"
          >
            Retry
          </button>
        </>
      ) : paging.manualPaging ? (
        <>
          Filters cover the loaded {view === 'issues' ? 'issues' : 'pull requests'}.
          <button
            type="button"
            data-slot="gh-load-more-manual"
            onClick={() => void list.fetchNextPage()}
            className="font-medium text-accent-text hover:underline"
          >
            Load more
          </button>
        </>
      ) : <span className="hidden in-focus:block">Load more</span>}
    </div>
  )
}

/** A qualifier search (Review requested / Checks failing) that filled the server's cap. */
function GithubFilterNote({ backedQuery, filterSearch }: Pick<GithubSidebarFilter, 'backedQuery' | 'filterSearch'>) {
  return backedQuery !== null && filterSearch.data?.available && filterSearch.data.truncated ? (
    <div data-slot="gh-filter-note" role="status" className="px-4 py-3 text-xs text-muted-foreground">
      Showing the first {filterSearch.data.items.length} matches from GitHub search; more may exist.
    </div>
  ) : null
}

/** The cross-state search's hits, past the open list (#730). */
function GithubSearchHits({ hits, searchPayload, rows }: {
  hits: readonly GithubItem[]
  searchPayload: GithubSearchData | null
  rows: GithubRowContext
}) {
  return (
    <div data-slot="gh-search-hits">
      <p className="px-4 pt-2 pb-1 text-xs font-medium tracking-wide text-muted-foreground uppercase">
        Found on GitHub{searchPayload?.truncated ? ' (first matches)' : ''}
      </p>
      <GithubStaticRows items={hits} rows={rows} crossState />
    </div>
  )
}

function GithubStaticRows({ items, rows, crossState = false }: {
  items: readonly GithubItem[]; rows: GithubRowContext; crossState?: boolean
}) {
  // A hit sits outside the virtualized rows, so Back reveals its row by element.
  const list = useRef<HTMLUListElement>(null)
  const revealed = useRef(false)
  useEffect(() => {
    if (revealed.current) return
    revealed.current = true
    const open = list.current?.querySelector('[data-slot="gh-row"][data-returning="true"]')
    open?.scrollIntoView({ block: 'start' })
  }, [])
  return (
    <ul ref={list} className="divide-y divide-border border-y border-border">
      {items.map((item) => <li key={item.url}>{renderGithubRow(item, rows, crossState)}</li>)}
    </ul>
  )
}

/** The detail page: the selected item, or what the tab knows about the item the URL names. */
function GithubDetailPane({ view, selected, selectedNumber, exact, repo, rows, listPath, changes, pageActions }: {
  view: GithubView
  selected: GithubItem | null
  selectedNumber: number | null
  exact: ExactGithubItem
  repo: string | undefined
  rows: GithubRowContext
  listPath: string
  changes: boolean
  /** The icon Refresh, drawn on the Back to the list line. */
  pageActions: ReactNode
}) {
  const { exactWanted, exactItem } = exact
  const barSlot = useGithubItemBarSlot()
  return (
    <section
      data-slot="gh-detail"
      // Below md the detail is the page itself, as every other phone page: no card frame, and the
      // page gutter is its only side inset.
      className="flex w-full min-w-0 flex-col md:rounded-lg md:border md:border-card-edge md:bg-card md:shadow-card"
    >
      {/* Every state of the page keeps its way back: the phone top bar's, or this line. The item's
          own detail renders it itself. */}
      {selected || barSlot ? null : (
        <div className="pt-4 md:px-7 md:pt-5">
          <GithubItemBackLink backLink={{ to: listPath }} actions={pageActions} />
        </div>
      )}
      {selected ? (
        <GithubSelectedDetail
          item={selected}
          repo={repo}
          rows={rows}
          listPath={listPath}
          changes={changes}
          pageActions={pageActions}
        />
      ) : exactWanted && exactItem.isPending ? (
        <div data-slot="gh-detail-loading" className="flex flex-1 flex-col">
          <CenteredState
            icon={<LoaderCircleIcon className="motion-safe:animate-spin" />}
            tone="neutral"
            heading="h2"
            title={`Loading #${selectedNumber}…`}
            subtitle="It is not among the open items, so the tab is asking GitHub for it."
          />
        </div>
      ) : exactWanted && (exactItem.isError || exactItem.data?.available === false) ? (
        <GithubExactItemError number={selectedNumber} exact={exact} />
      ) : (
        <GithubNothingSelected view={view} number={selectedNumber} />
      )}
    </section>
  )
}

/** The selected item's thread, with its linked tasks. */
function GithubSelectedDetail({ item, repo, rows, listPath, changes, pageActions }: {
  item: GithubItem
  repo: string | undefined
  rows: GithubRowContext
  listPath: string
  changes: boolean
  pageActions: ReactNode
}) {
  const task = useItemTask(item, rows.tasks)
  const startTask = useStartTask(item)
  // On a phone inside the shell the top bar carries Back, one action and Refresh, so the page
  // draws no Back line of its own, and its PR tabs replace one another in the history.
  const barSlot = useGithubItemBarSlot()
  // The bar has room for one button. Next to a finished task, the page has Start task.
  const again = task !== 'unknown' && task?.finished ? <StartTaskButton item={item} task={task} place="header" /> : undefined
  const headerAction = barSlot ? again : <ItemStartAction item={item} task={task} />
  return (
    <>
    {barSlot ? (
      <GithubItemBar
        slot={barSlot}
        item={item}
        action={<ItemStartAction item={item} task={task} compact />}
        pageActions={pageActions}
      />
    ) : null}
    <GithubItemDetail
      item={item}
      heading="h1"
      flushOnPhone
      comments={rows.commentsOf(item)}
      afterHeading={item.kind === 'issue' ? (
        <IssueLinkedTasks key={item.url} number={item.number} repo={repo} />
      ) : undefined}
      backLink={barSlot ? null : { to: listPath }}
      pageActions={barSlot ? undefined : pageActions}
      subNav={{ filter: rows.filter, narrows: rows.narrows, changes, replace: barSlot !== null }}
      onRunAgent={canStartTask(task) ? startTask : undefined}
      headerAction={headerAction}
      colors={rows.colors}
      checks={resolvedChecks(item, rows.checksMap)}
    />
    </>
  )
}

/** The exact fetch (#692) did not land: its reason, and a retry. */
function GithubExactItemError({ number, exact }: { number: number | null; exact: ExactGithubItem }) {
  const { exactItem, retryingExact, retryExact } = exact
  return (
    <CenteredState
      icon={<TriangleAlertIcon size={16} />}
      tone={exactItem.isError ? 'danger' : 'neutral'}
      heading="h2"
      title={`Could not load #${number}`}
      subtitle={
        exactItem.data?.available === false
          ? exactItem.data.reason
          : exactItem.error instanceof Error
            ? exactItem.error.message
            : 'The request failed.'
      }
      actions={
        <Button variant="outline" disabled={retryingExact} onClick={retryExact}>
          Retry
        </Button>
      }
    />
  )
}

/** The label narrow: a searchable multi-select of the labels present in the current list. Selected
 *  labels AND together (GitHub semantics), handled by `filterGithubItems`. */
function LabelFilter({
  options,
  colors,
  selected,
  onChange,
}: {
  options: readonly string[]
  colors: Record<string, string>
  selected: readonly string[]
  onChange: (labels: string[]) => void
}) {
  const [open, setOpen] = useState(false)
  const toggle = (label: string) =>
    onChange(selected.includes(label) ? selected.filter((l) => l !== label) : [...selected, label])
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          data-slot="gh-label-filter"
          disabled={options.length === 0}
          className={cn(
            'inline-flex min-h-tap min-w-tap shrink-0 items-center gap-1.5 rounded-md border border-input bg-card px-3 text-sm font-medium text-foreground transition-colors hover:bg-muted disabled:opacity-60',
            selected.length > 0 && 'border-accent-strong/60 text-foreground',
          )}
        >
          {selected.length > 0 ? `Labels · ${selected.length}` : 'Labels'}
          <ChevronDownIcon size={12} aria-hidden="true" className="size-3 shrink-0 text-muted-foreground" />
        </button>
      </PopoverTrigger>
      <PopoverContent align="end" sideOffset={6} className="w-60 p-0">
        <Command>
          <CommandInput placeholder="Filter labels…" />
          <CommandList className="max-h-[min(16rem,calc(var(--radix-popover-content-available-height)-3rem))]">
            <CommandEmpty>No labels.</CommandEmpty>
            {selected.length > 0 ? (
              <CommandItem value="__clear__" onSelect={() => onChange([])} className="min-h-tap text-soft-foreground">
                Clear {selected.length} filter{selected.length > 1 ? 's' : ''}
              </CommandItem>
            ) : null}
            {options.map((label) => {
              const on = selected.includes(label)
              return (
                <CommandItem key={label} value={label} onSelect={() => toggle(label)} className="min-h-tap">
                  <span
                    aria-hidden="true"
                    data-slot="gh-label-dot"
                    className="size-2.5 shrink-0 rounded-full ring-1 ring-foreground/30"
                    style={labelDotStyle(colors[label])}
                  />
                  <span className="min-w-0 flex-1 truncate">{label}</span>
                  {on ? <CheckIcon size={16} aria-hidden="true" className="size-3.5 shrink-0 text-link-foreground" /> : null}
                </CommandItem>
              )
            })}
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
  )
}

/** Only include queries whose rows or badges are visible. Disabled searches keep their previous data. */
function visibleGithubSync(list: GithubPagesQuery, search: GithubCrossStateSearch, sidebar: GithubSidebarFilter, badges: GithubBadges, exact: ExactGithubItem) {
  return githubSync(exact.exactWanted ? exact.exactItem.data : undefined, ...(list.data?.pages ?? []),
    search.searchPayload ?? undefined, sidebar.backedQuery ? sidebar.filterSearch.data : undefined,
    { sync: badges.checksSync }, { sync: badges.countSync })
}
