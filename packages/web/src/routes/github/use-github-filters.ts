import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useLocation } from 'react-router'
import { queryScope } from '@open-mercato/cezar-api-client/utils/project-scope'

import { useGithubSearch, useProjectRuns } from '@/api/queries'
import type { GithubData, GithubItem } from '@open-mercato/cezar-api-client'
import { useNavigate } from '@/lib/project-router'
import { useSearchParamsWriter, type SearchParamsUpdate } from '@/lib/use-search-params-writer'

import { parseGithubFilter, type GithubFilter } from './github-filter-names'
import type { GithubView } from './github'
import {
  appLoginReason, GITHUB_NARROW_KEYS, githubListNarrows, isSearchBackedFilter, issueNumbersWithTask, rowsFromSearch, searchQueryFor,
  type GithubTaskRepo,
} from './github-sidebar-model'

/**
 * The GitHub list's filter state, split out of `GithubRoute` (hearsay-tools/cezarion#1661): the
 * URL's `?filter=` (hearsay-tools/squawk#622), the toolbar's own narrows (#gh-filter), and what the sidebar filters
 * read from the run list and the forge. The route calls these hooks in this order, above its
 * early returns, so every request and effect keeps its place.
 */

/** A filter that cannot be applied yet (loading) or at all (blocked), with its reason. */
export type GithubFilterGate = { kind: 'loading' | 'blocked'; message: string }

export type GithubFilterParam = ReturnType<typeof useGithubFilterParam>
export type GithubListFilters = ReturnType<typeof useGithubListFilters>
export type GithubSidebarFilter = ReturnType<typeof useGithubSidebarFilter>

/** The address names the view's filter, search text and labels. One writer serves every key,
 *  so writes made in one render compose. */
export function useGithubFilterParam(view: GithubView, fromPreview = false) {
  const [address, write] = useSearchParamsWriter()
  const navigate = useNavigate()
  // The PR tab shown beside its draft does not inherit the issue list's narrows. Editing a
  // filter here navigates to the full PR address, just like choosing a chip.
  const searchParams = fromPreview ? new URLSearchParams() : address
  const writeSearchParams = useCallback((update: SearchParamsUpdate) => {
    if (!fromPreview) return write(update)
    void navigate(`/github/prs?${update(new URLSearchParams())}`, { replace: true })
  }, [fromPreview, navigate, write])
  const rawFilterParam = searchParams.get('filter')
  const filter: GithubFilter | null = parseGithubFilter(view, rawFilterParam)
  const activeFilter: GithubFilter = filter ?? 'all'
  const setFilterParam = (value: GithubFilter | null) => writeSearchParams((prev) => {
    const next = new URLSearchParams(prev)
    if (value === null) next.delete('filter')
    else next.set('filter', value)
    return next
  })
  const narrows = githubListNarrows(searchParams)
  const url = useMemo(() => {
    const params = new URLSearchParams(narrows)
    return { query: params.get('q') ?? '', labels: params.getAll('label') }
  }, [narrows])
  // A list the URL names stays named: removing its last narrow leaves `?filter=all`.
  const writeNarrows = useCallback((update: SearchParamsUpdate) => writeSearchParams((current) => {
    const next = update(current)
    const named = current.has('filter') || githubListNarrows(current) !== ''
    if (named && !next.has('filter') && githubListNarrows(next) === '') next.set('filter', 'all')
    return next
  }), [writeSearchParams])
  return { fromPreview, rawFilterParam, filter, activeFilter, setFilterParam, narrows, url, writeNarrows }
}

/** Replace every value of `key` with `values` (none deletes it). */
function setAll(key: string, values: readonly string[]): SearchParamsUpdate {
  return (current) => {
    const next = new URLSearchParams(current)
    next.delete(key)
    for (const value of values) next.append(key, value)
    return next
  }
}

/** List filtering (#gh-filter): free-text search (by #id or any text) and a label narrow, the same
 *  two on issues and pull requests. Each is read from the URL and written back to it. Whose work
 *  a list shows is the sidebar filter's question (`useGithubSidebarFilter`), never a narrow's. */
export function useGithubListFilters({ fromPreview, rawFilterParam, filter, narrows, url, writeNarrows }: GithubFilterParam) {
  // The PR panel can change the visible tab without changing the address.
  const page = fromPreview ? 'preview' : rawFilterParam !== null || narrows !== '' ? 'list' : 'entry'
  const search = useGithubQueryParam(url.query, page, writeNarrows)
  const { query, setQuery } = search
  const labelFilter = url.labels
  const setLabelFilter = (next: readonly string[]) => writeNarrows(setAll('label', next))
  // A text or label narrow: it enables Clear filters, and under one the next page waits for the
  // user's Load more (`useGithubListPaging`).
  const narrowing = query.trim() !== '' || labelFilter.length > 0
  // The narrows go; the sidebar filter stays, because the list on screen is not a narrow.
  const clearFilters = () => {
    search.clear()
    writeNarrows((current) => {
      const next = new URLSearchParams(current)
      for (const key of GITHUB_NARROW_KEYS) next.delete(key)
      return next
    })
  }
  // Any narrow at all, the sidebar's filters included: it picks the empty list's wording.
  const filtering = narrowing || (filter !== null && filter !== 'all')
  return { query, setQuery, labelFilter, setLabelFilter, clearFilters, filtering, narrowing }
}

/** How long the search box waits after the last keystroke before it writes `q`, as Tasks does. */
const QUERY_WRITE_DEBOUNCE_MS = 250

/** The search box: its own state, so typing never waits on a navigation, seeded from `q` and
 *  written back after a pause. A `q` the box did not write (Back, a link) replaces the text, and
 *  so does a move to another page (a tab, a detail, Back to filters): the paused write would land
 *  on the page the user left, so it is dropped with the text. */
function useGithubQueryParam(urlQuery: string, view: string, writeSearchParams: (update: SearchParamsUpdate) => void) {
  const pathname = `${useLocation().pathname}#${view}`
  const [query, setQueryState] = useState(urlQuery)
  const written = useRef(urlQuery)
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const page = useRef(pathname)
  useEffect(() => {
    if (urlQuery === written.current && pathname === page.current) return
    clearTimeout(timer.current)
    page.current = pathname
    written.current = urlQuery
    setQueryState(urlQuery)
  }, [urlQuery, pathname])
  useEffect(() => () => clearTimeout(timer.current), [])
  const setQuery = (next: string) => {
    setQueryState(next)
    clearTimeout(timer.current)
    timer.current = setTimeout(() => {
      const trimmed = next.trim()
      written.current = trimmed
      writeSearchParams((current) => {
        const params = new URLSearchParams(current)
        if (trimmed === '') params.delete('q')
        else params.set('q', trimmed)
        return params
      })
    }, QUERY_WRITE_DEBOUNCE_MS)
  }
  const clear = () => {
    clearTimeout(timer.current)
    written.current = ''
    setQueryState('')
  }
  return { query, setQuery, clear }
}

/** What the sidebar filters (hearsay-tools/squawk#622) read beyond the open list, and the open rows they leave. */
export function useGithubSidebarFilter(
  view: GithubView,
  gh: GithubData | undefined,
  { filter, activeFilter }: GithubFilterParam,
  repo: GithubTaskRepo,
) {
  // Task join (Has a task / No task yet): this project's live runs, read through `taskReferences`.
  // Fetched only while such a filter is on; the sidebar asks for the same cache entry anyway.
  const projectScope = queryScope()
  const taskFilter = view === 'issues' && (activeFilter === 'no-task' || activeFilter === 'has-task')
  const runsQuery = useProjectRuns(projectScope, taskFilter)
  const taskNumbers = useMemo(
    () => (runsQuery.data ? issueNumbersWithTask(runsQuery.data, repo, projectScope) : null),
    [runsQuery.data, repo, projectScope],
  )
  // Review requested / Checks failing: the existing `gh search prs` route with a qualifier. The
  // main rows are the HITS (capped at 50 by the server), never an intersection with the open list.
  const backedQuery = isSearchBackedFilter(view, filter) ? searchQueryFor(filter) : null
  const filterSearch = useGithubSearch('pr', backedQuery ?? '', backedQuery !== null && gh?.available === true)
  const filterHits = backedQuery !== null && filterSearch.data?.available ? filterSearch.data.items : null

  // The open set comes from the payload, not from the post-filter rows: the cross-state search and
  // the checks window read it above the route's early returns.
  const fullList = useMemo(
    () => (gh?.available ? (view === 'issues' ? gh.issues : gh.prs) : []),
    [gh, view],
  )
  const filterRows = useMemo(() => (filterHits ? rowsFromSearch(filterHits, fullList) : null), [filterHits, fullList])
  const filterGate = githubFilterGate({
    view, gh, activeFilter, taskFilter, taskNumbers, runsQuery, backedQuery, filterHits, filterSearch,
  })
  const openItems = useMemo(() => (filterGate ? [] : (filterRows ?? fullList)), [filterGate, filterRows, fullList])
  // Predicates the sidebar filters add on top of the text and label narrows, shared by the
  // open rows, the local-match probe and the cross-state search hits.
  const narrow = useMemo(() => {
    if (view === 'issues') {
      // "Assigned to me" is the viewer as the one assignee. Without a known login it cannot be
      // applied (the gate above says so) rather than silently showing everything.
      if (activeFilter === 'assigned' && gh?.viewerLogin) return { assignees: [gh.viewerLogin] }
      if (activeFilter === 'no-task' && taskNumbers) return { excludeNumbers: taskNumbers }
      if (activeFilter === 'has-task' && taskNumbers) return { includeNumbers: taskNumbers }
      return {}
    }
    if (activeFilter === 'mine' && gh?.viewerLogin) return { author: gh.viewerLogin }
    if (filterHits) return { includeNumbers: new Set(filterHits.map((hit) => hit.number)) }
    return {}
  }, [view, activeFilter, taskNumbers, gh?.viewerLogin, filterHits])
  return { backedQuery, filterSearch, fullList, filterRows, filterGate, openItems, narrow }
}

/** Why a filter about the viewer cannot be applied to this login, or null. */
function identityGateReason(view: GithubView, activeFilter: GithubFilter, viewerLogin: string | undefined): string | null {
  const assigned = view === 'issues' && activeFilter === 'assigned'
  if (!assigned && !(view === 'prs' && activeFilter === 'mine')) return null
  if (!viewerLogin) return 'GitHub login unavailable, so this filter cannot be applied.'
  return assigned ? appLoginReason(viewerLogin) : null
}

/** A filter that cannot be applied yet (loading) or at all (blocked) must show NOTHING plus its
 *  reason, never the unfiltered list under a filter's name and never a fake "no matches". */
function githubFilterGate({
  view, gh, activeFilter, taskFilter, taskNumbers, runsQuery, backedQuery, filterHits, filterSearch,
}: {
  view: GithubView
  gh: GithubData | undefined
  activeFilter: GithubFilter
  taskFilter: boolean
  taskNumbers: ReadonlySet<number> | null
  runsQuery: { isError: boolean }
  backedQuery: string | null
  filterHits: readonly GithubItem[] | null
  filterSearch: ReturnType<typeof useGithubSearch>
}): GithubFilterGate | null {
  if (!gh?.available) return null
  const identityReason = identityGateReason(view, activeFilter, gh.viewerLogin)
  if (identityReason) return { kind: 'blocked', message: identityReason }
  if (taskFilter && !taskNumbers) {
    return runsQuery.isError
      ? { kind: 'blocked', message: 'The task list is unavailable, so this filter cannot be applied.' }
      : { kind: 'loading', message: 'Loading tasks…' }
  }
  if (backedQuery !== null && !filterHits) {
    if (filterSearch.data?.available === false) return { kind: 'blocked', message: `GitHub could not be searched: ${filterSearch.data.reason ?? 'unknown reason'}.` }
    if (filterSearch.isError) return { kind: 'blocked', message: `GitHub could not be searched: ${filterSearch.error instanceof Error ? filterSearch.error.message : 'the search request failed'}.` }
    return { kind: 'loading', message: 'Searching GitHub…' }
  }
  return null
}
