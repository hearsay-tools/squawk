import { GithubSync } from '@/components/github-sync'
import { githubSync } from '@/api/github-sync'
import './github-layout.css'
import { useQueryClient } from '@tanstack/react-query'
import { LoaderCircleIcon } from 'lucide-react'
import { Virtualizer, type VirtualizerHandle } from 'virtua'
import { CheckIcon, ChevronDownIcon, SearchIcon, TriangleAlertIcon, XIcon } from '@/components/design-icons'
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { useLocation, useParams } from 'react-router'
import { queryScope } from '@open-mercato/cezar-api-client/utils/project-scope'
import { Navigate } from '@/lib/project-router'

import { putUiState } from '@/api/client'
import { queryKeys, useGithubPages, useReferenceProjectId, useUiState } from '@/api/queries'
import type {
  GithubData,
  GithubItem,
  GithubSearchData,
  UiState,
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
import { toast } from '@/components/ui/toaster'
import { cn } from '@/lib/utils'

import { IssueLinkedTasks } from './issue-linked-tasks'
import { allLabels, labelDotStyle } from './github-filter'
import { GithubFilterPills } from './github-filter-list'
import { GithubLoading } from './github-loading'
import { githubHeaderProps, GithubNothingSelected, GithubPageActions } from './github-masthead'
import { GithubRow, type GithubDetailLinkState } from './github-row'
import { referenceColumnWidth, rowReferenceStatus } from './github-row-model'
import { TablePage, pageShellDensity } from '@/components/page-shell'
import { useGithubListPaging, type GithubListPaging, type GithubPagesQuery } from './github-paging'
import {
  githubFilterPath, GITHUB_PAGE_SIZE, rowIdOf, type GithubFilter,
} from './github-sidebar-model'
import { useGithubFilterModel } from './use-github-filter-model'
import { useIsDesktop } from '@/lib/use-desktop'
import { GithubItemBar, useGithubItemBarSlot } from './github-item-bar'
import { HandToAgent } from './hand-to-agent'
import { focusHandToAgentPrompt, HandoffHeaderAction } from './handoff-header-action'
import { useHandToAgentState } from './use-hand-to-agent-state'
import { useGithubBadges, type GithubBadges } from './use-github-badges'
import { useGithubRowTasks, type GithubRowTask } from './use-github-row-tasks'
import {
  useGithubFilterParam, useGithubListFilters, useGithubSidebarFilter,
  type GithubFilterGate, type GithubListFilters, type GithubSidebarFilter,
} from './use-github-filters'
import { useGithubRefresh } from './use-github-refresh'
import { useGithubCrossStateSearch, type GithubCrossStateSearch } from './use-github-search'
import { useExactGithubItem, useGithubSelection, type ExactGithubItem } from './use-github-selection'

// Moved to the shared detail (#692); re-exported so existing imports keep resolving.
export { groupCommitRuns, type GroupedRow, type ThreadRow } from '@/components/github-item-detail'

/**
 * `/github` — the forge tab: issues/PRs lists, a detail page with markdown body + label chips +
 * checks badge, drag-to-composer, hand-to-agent — with searchable cmdk dropdowns (#385) and every
 * surface a URL: `/github` (issues), `/github/prs`, `/github/issues/:n`, `/github/prs/:n`.
 *
 * The list is one full-width column inside `TablePage`, like Skills
 * (hearsay-tools/squawk#4417): a row opens a compact summary in place, and the full detail and
 * the PR diff are pages of their own with a Back link to the same list. PR rows also carry a
 * compact checks glyph (#400) — the same tones as the detail's `ChecksBadge`, just the symbol.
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

/**
 * The GitHub tab itself, and — under `index` — the bare `/github` entry point.
 *
 * **`index` (#417)** restores the last-selected sub-tab instead of always defaulting to Issues.
 * Only the bare path redirects — `/github/prs` and the `:n` deep links always
 * render exactly what their URL says, memory or not, so a pasted link never surprises.
 *
 * A one-way check, not a live sync: it reads `ui-state.json` once per mount and either renders
 * Issues or hands off to `/github/prs`. It never redirects back to Issues from `/github/prs` —
 * that URL is authoritative on its own.
 *
 * It is an `index` FLAG on this component rather than a wrapper component of its own, and that
 * matters: React reconciles by element TYPE at a position, so a `/github` route rendering some
 * other component unmounts `GithubRoute` on the hop to `/github/issues/:n` and takes its state
 * with it — including the search text, which is the only thing that can resolve a cross-state
 * hit (#730). See the `index` early return below.
 */
export function GithubRoute({
  view,
  changes = false,
  index = false,
}: {
  view: GithubView
  changes?: boolean
  /** This is the bare `/github` index (#417): restore the remembered sub-tab before rendering. */
  index?: boolean
}) {
  const { n } = useParams()
  const filterParam = useGithubFilterParam(view)
  const { rawFilterParam, activeFilter, narrows } = filterParam
  const listInUrl = rawFilterParam !== null || narrows !== ''
  const isDesktop = useIsDesktop()
  // Paged (hearsay-tools/cezarion#1183): `list` is the infinite query, `gh` every loaded page.
  const { pages: list, data: gh } = useGithubPages(GITHUB_PAGE_SIZE)
  const saveGithubView = useSaveGithubView()
  const handToAgent = useHandToAgentState()
  const uiState = useUiState()
  const restorePrs = restoresPrs({ index, isDesktop, listInUrl, rememberedView: uiState.data?.githubView })
  // The one row whose summary is open, by URL; a list opens one row at a time, like Skills.
  const [expandedUrl, setExpandedUrl] = useState<string | null>(null)
  // The list state, each hook reading what the ones above it derived. Every one of them must sit
  // ABOVE the early returns, so the open set is derived from the payload rather than from the
  // post-filter rows, and each request and effect keeps its place.
  const filters = useGithubListFilters(filterParam)
  const sidebar = useGithubSidebarFilter(view, gh, filterParam)
  const search = useGithubCrossStateSearch(view, gh, filters, sidebar)
  const selection = useGithubSelection(view, n, search.forgeSearch, sidebar)
  const exact = useExactGithubItem(view, gh, selection.selectedNumber, sidebar, selection.remoteDetail)
  const badges = useGithubBadges(view, list, gh, selection.selectedNumber, search.searchHits, sidebar.openItems)
  const { refresh, openThreadRef } = useGithubRefresh(view, badges.checkPrNumbers, search.debouncedQuery)
  const paging = useGithubListPaging(view, list, gh, sidebar.backedQuery, filters.narrowing)
  const taskOf = useGithubRowTasks(gh?.available ? gh.repo : undefined)

  // The bare `/github` restores the remembered sub-tab (#417). It lives HERE rather than in a
  // wrapper component so `/github` and `/github/issues/:n` render the same element type: React
  // reconciles by type, so a wrapper made the hop between them a full remount, resetting `query`
  // to '' — and with the query gone, `searchHits` is empty and the cross-state item the user just
  // clicked resolves to "not among the open issues". `/github/prs` and `/github/prs/:n` never had
  // the bug precisely because they already shared one element type. Below the hooks, like every
  // other early return in this component.
  if (restorePrs) {
    return <Navigate to="/github/prs" replace />
  }

  if (!gh) {
    if (list.isError) {
      return (
        <TablePage route="github" density="empty">
          <CenteredState
            icon={<TriangleAlertIcon size={16} />}
            tone="danger"
            title="Could not load GitHub"
            subtitle={list.error.message}
          />
        </TablePage>
      )
    }
    return <GithubLoading />
  }

  // No thread is mounted on the unavailable path — keep the ref honest rather than stale.
  openThreadRef.current = null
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
  // Feed the refresh mutation the thread that is genuinely rendered: the detail page's item, or
  // the list row whose summary is open.
  const expanded = n === undefined
    ? [...search.items, ...search.searchHits].find((item) => item.url === expandedUrl) ?? null
    : null
  const openThread = selected ?? expanded
  openThreadRef.current = openThread ? { kind: openThread.kind, number: openThread.number } : null
  const { linkFilter, listPath } = githubListLinks(view, rawFilterParam, activeFilter, narrows)
  const rows: GithubRowContext = {
    view,
    filter: linkFilter,
    narrows,
    colors: labelColors,
    expandedUrl: expanded?.url ?? null,
    onToggle: (item) => setExpandedUrl((current) => (current === item.url ? null : item.url)),
    queued: handToAgent.queued,
    checksMap: badges.checksMap,
    commentsOf: badges.commentsOf,
    taskOf,
    referenceWidth: referenceColumnWidth([...search.items, ...search.searchHits]),
  }
  const verdict = githubListVerdict(view, filters, sidebar.filterGate, search)

  const sync = visibleGithubSync(list, search, sidebar, badges, exact)
  const header = githubHeaderProps({
    view,
    activeFilter,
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
        <GithubSync sync={sync} retry={onRefresh} pending={refresh.isPending} />
        <GithubDetailPane
          view={view}
          selected={selected}
          selectedNumber={selection.selectedNumber}
          exact={exact}
          repo={gh.repo}
          rows={rows}
          listPath={listPath}
          changes={changes}
          handToAgent={handToAgent}
          // The detail keeps only a quiet icon Refresh on its Back line at every width: list-level
          // actions stay on the list, so Hand to agent is the one strong action.
          pageActions={<GithubPageActions refreshing={refresh.isPending} onRefresh={onRefresh} compact />}
        />
      </TablePage>
    )
  }

  const density = pageShellDensity(search.items.length + search.searchHits.length)

  return (
    <TablePage
      route="github"
      density={density}
      headerSpacing="compact"
      className="pb-[calc(90px+env(safe-area-inset-bottom))] md:pb-4"
      bodyClassName="gap-2.5"
      header={header}
    >
      <header data-slot="gh-header" className="flex shrink-0 flex-col gap-3 bg-background md:gap-4">
        <GithubSync failuresOnly sync={sync} retry={onRefresh} pending={refresh.isPending} />
        <GithubTabs view={view} gh={gh} onSaveView={saveGithubView} />
        {isDesktop ? null : <GithubPhoneFilters view={view} activeFilter={activeFilter} narrows={narrows} />}
        <GithubFilterToolbar view={view} filters={filters} labelOptions={labelOptions} labelColors={labelColors} />
      </header>
      <GithubListPane
        view={view}
        rows={rows}
        verdict={verdict}
        search={search}
        sidebar={sidebar}
        list={list}
        paging={paging}
      />
    </TablePage>
  )
}

/** Whether the bare `/github` hands off to the remembered Pull requests tab: desktop only (#417).
 *  A phone opens it on the All open issues, with the filters as pills above them
 *  (hearsay-tools/squawk#5169). A `?filter=` (even `all`) or a list narrow
 *  (hearsay-tools/squawk#4390) renders exactly what the URL says instead. */
function restoresPrs({ index, isDesktop, listInUrl, rememberedView }: {
  index: boolean
  isDesktop: boolean
  listInUrl: boolean
  rememberedView: UiState['githubView']
}): boolean {
  return index && isDesktop && !listInUrl && rememberedView === 'prs'
}

/** Persist the tab choice (#417), mirroring the appearance provider's read-then-write
 *  pattern. The cache is patched BEFORE the PUT resolves — not just for optimism, but so
 *  `GithubIndexRoute`'s check (which reads the same cache) sees the new choice immediately
 *  if the click just navigated `/github/prs` → `/github`: without the eager patch it would
 *  still read the stale "prs" and bounce the Issues tab straight back. */
function useSaveGithubView() {
  const queryClient = useQueryClient()
  const saveGithubView = (next: GithubView) => {
    queryClient.setQueryData<UiState>(queryKeys.uiState, (prev) => ({ ...prev, githubView: next }))
    putUiState({ githubView: next })
      .then((merged) => queryClient.setQueryData(queryKeys.uiState, merged))
      .catch((error: unknown) => {
        toast(error instanceof Error ? error.message : String(error), { tone: 'danger' })
        // The write failed — fall back to the server's truth rather than keep the tab
        // claiming a persistence it never got.
        void queryClient.invalidateQueries({ queryKey: queryKeys.uiState })
      })
  }
  return saveGithubView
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
    <TablePage route="github" density="empty">
      <CenteredState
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
      </CenteredState>
    </TablePage>
  )
}

/** The Issues / Pull requests tabs with their open totals, at every width. On a phone each tab is
 *  a 44px tap target. */
function GithubTabs({ view, gh, onSaveView }: {
  view: GithubView
  gh: GithubData
  onSaveView: (next: GithubView) => void
}) {
  return (
    <div data-slot="gh-tabs" className="flex min-h-tap flex-wrap items-center gap-3">
      <TabLink to="/github" active={view === 'issues'} onClick={() => onSaveView('issues')} className="max-md:h-tap">
        Issues · {gh.issuesTotal ?? gh.issues.length}
      </TabLink>
      <TabLink to="/github/prs" active={view === 'prs'} onClick={() => onSaveView('prs')} className="max-md:h-tap">
        Pull requests · {gh.prsTotal ?? gh.prs.length}
      </TabLink>
    </div>
  )
}

/** The phone's filter pills for the open view (hearsay-tools/squawk#5169); the desktop sidebar
 *  holds the same filters. */
function GithubPhoneFilters({ view, activeFilter, narrows }: { view: GithubView; activeFilter: GithubFilter; narrows: string }) {
  const model = useGithubFilterModel(queryScope())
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
  /** The row whose summary is open. */
  expandedUrl: string | null
  onToggle: (item: GithubItem) => void
  queued: ReadonlyMap<string, string>
  checksMap: GithubBadges['checksMap']
  commentsOf: GithubBadges['commentsOf']
  /** The newest live task that names an issue (`useGithubRowTasks`). */
  taskOf: (item: GithubItem) => GithubRowTask | null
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
      expanded={rows.expandedUrl === item.url}
      onToggle={() => rows.onToggle(item)}
      queuedRunId={rows.queued.get(item.url) ?? null}
      checks={resolvedChecks(item, rows.checksMap)}
      comments={rows.commentsOf(item)}
      status={rowReferenceStatus(item, crossState)}
      task={rows.taskOf(item)}
      referenceWidth={rows.referenceWidth}
    />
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
      className="relative flex w-full min-w-0 flex-col rounded-lg border border-card-edge bg-card shadow-card p-3"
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
  const virtualizer = useRef<VirtualizerHandle>(null)
  // Back from a detail page lands on the row it was opened from (the route kept that row open),
  // not the top of the list. Once per mount, after the virtualizer exists: the shell's own reset
  // to the top runs in a layout effect, before this.
  const revealed = useRef(false)
  useEffect(() => {
    if (revealed.current || !scrollOwner) return
    revealed.current = true
    const index = items.findIndex((item) => item.url === rows.expandedUrl)
    // Start, not center: an open summary taller than the view would push its row above it.
    if (index >= 0) virtualizer.current?.scrollToIndex(index, { align: 'start' })
  }, [scrollOwner, items, rows.expandedUrl])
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
      ) : null}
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
  // A hit sits outside the virtualized rows, so Back reveals its open row by element.
  const list = useRef<HTMLUListElement>(null)
  const revealed = useRef(false)
  useEffect(() => {
    if (revealed.current) return
    revealed.current = true
    const open = list.current?.querySelector('[data-slot="gh-row"][aria-expanded="true"]')
    open?.scrollIntoView({ block: 'start' })
  }, [])
  // A hit can be closed or merged and the search payload does not say which, so the hits' number
  // chips read the status batch the task lists' chips use.
  const projectId = useReferenceProjectId()
  const requests = projectId
    ? hits.map((item) => ({ projectId, kind: item.kind === 'pr' ? 'PR' as const : 'Issue' as const, number: item.number }))
    : []
  return (
    <ReferenceStatusProvider projectId={projectId} requests={requests}>
    <div data-slot="gh-search-hits">
      <p className="px-4 pt-2 pb-1 text-xs font-medium tracking-wide text-muted-foreground uppercase">
        Found on GitHub{searchPayload?.truncated ? ' (first matches)' : ''}
      </p>
      <ul ref={list} className="flex flex-col gap-0.5 px-2 pb-2">
        {hits.map((item) => (
          <li key={item.url}>
            {renderGithubRow(item, rows, true)}
          </li>
        ))}
      </ul>
    </div>
    </ReferenceStatusProvider>
  )
}

/** The detail page: the selected item, or what the tab knows about the item the URL names. */
function GithubDetailPane({ view, selected, selectedNumber, exact, repo, rows, listPath, changes, handToAgent, pageActions }: {
  view: GithubView
  selected: GithubItem | null
  selectedNumber: number | null
  exact: ExactGithubItem
  repo: string | undefined
  rows: GithubRowContext
  listPath: string
  changes: boolean
  handToAgent: ReturnType<typeof useHandToAgentState>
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
          handToAgent={handToAgent}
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

/** The selected item's thread, with its linked tasks and the hand-to-agent box. A row's
 *  "Hand to agent" arrives with router state asking for the prompt, which takes focus once. */
function GithubSelectedDetail({ item, repo, rows, listPath, changes, handToAgent, pageActions }: {
  item: GithubItem
  repo: string | undefined
  rows: GithubRowContext
  listPath: string
  changes: boolean
  handToAgent: ReturnType<typeof useHandToAgentState>
  pageActions: ReactNode
}) {
  const { workflows, skillList, workflow, setWorkflow, selectedSkills, setSelectedSkills,
    engine, setEngine, queued, onQueued } = handToAgent
  const focusHandoff = (useLocation().state as GithubDetailLinkState | null)?.focusHandoff === true
  useEffect(() => {
    if (focusHandoff) focusHandToAgentPrompt()
  }, [focusHandoff, item.url])
  // On a phone inside the shell the top bar carries Back, the hand-off and Refresh, so the page
  // draws no Back line of its own, and its PR tabs replace one another in the history.
  const barSlot = useGithubItemBarSlot()
  const queuedRunId = queued.get(item.url) ?? null
  const task = rows.taskOf(item)
  return (
    <>
    {barSlot ? (
      <GithubItemBar
        slot={barSlot}
        item={item}
        action={<HandoffHeaderAction item={item} task={task} queuedRunId={queuedRunId} compact />}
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
      onRunAgent={focusHandToAgentPrompt}
      headerAction={barSlot ? undefined : <HandoffHeaderAction item={item} task={task} queuedRunId={queuedRunId} />}
      colors={rows.colors}
      checks={resolvedChecks(item, rows.checksMap)}
    >
      <HandToAgent
        key={item.url}
        item={item}
        workflows={workflows.data?.workflows ?? []}
        skills={skillList}
        workflow={workflow}
        onWorkflowChange={setWorkflow}
        selectedSkills={selectedSkills}
        onSkillsChange={setSelectedSkills}
        engine={engine}
        onEngineChange={setEngine}
        queuedRunId={queuedRunId}
        onQueued={onQueued}
        listPath={listPath}
        task={task}
      />
    </GithubItemDetail>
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
