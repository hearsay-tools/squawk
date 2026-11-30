import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useLocation } from 'react-router'
import { queryScope } from '@open-mercato/cezar-api-client/utils/project-scope'

import { useGithubSearch, useProjectRuns } from '@/api/queries'
import type { GithubData, GithubItem } from '@open-mercato/cezar-api-client'
import { useSearchParamsWriter, type SearchParamsUpdate } from '@/lib/use-search-params-writer'

import type { GithubView } from './github'
import {
  GITHUB_NARROW_KEYS, githubListNarrows, isSearchBackedFilter, issueNumbersWithTask, parseGithubFilter, rowsFromSearch, searchQueryFor, type GithubFilter,
} from './github-sidebar-model'

/**
 * The GitHub list's filter state, split out of `GithubRoute` (hearsay-tools/cezarion#1661): the
 * URL's `?filter=` (#622), the toolbar's own narrows (#gh-filter), and what the sidebar filters
 * read from the run list and the forge. The route calls these hooks in this order, above its
 * early returns, so every request and effect keeps its place.
 */

/** A filter that cannot be applied yet (loading) or at all (blocked), with its reason. */
export type GithubFilterGate = { kind: 'loading' | 'blocked'; message: string }

export type GithubFilterParam = ReturnType<typeof useGithubFilterParam>
export type GithubListFilters = ReturnType<typeof useGithubListFilters>
export type GithubSidebarFilter = ReturnType<typeof useGithubSidebarFilter>

/** The sidebar list's state (#622) lives in the URL: `?filter=` names one of the view's filters.
 *  Absent = the legacy unfiltered list; present (even `all`) also means "the list, not the phone's
 *  filter screen, and not the remembered-tab redirect". The list narrows (`q`, `label`, `assignee`,
 *  `board`, hearsay-tools/squawk#4390) live there too and mean the same. One writer serves every
 *  key, so writes made in one render compose. */
export function useGithubFilterParam(view: GithubView) {
  const [searchParams, writeSearchParams] = useSearchParamsWriter()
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
    return {
      query: params.get('q') ?? '',
      labels: params.getAll('label'),
      // Assignee and board narrow issues only; on pull requests the URL's values do nothing.
      assignees: view === 'issues' ? params.getAll('assignee') : [],
      board: view === 'issues' ? params.get('board') ?? '' : '',
    }
  }, [narrows, view])
  // A list the URL names stays named: removing its last narrow leaves `?filter=all`, never the
  // bare `/github`, which means the phone's filter screen or the remembered-tab redirect.
  const writeNarrows = useCallback((update: SearchParamsUpdate) => writeSearchParams((current) => {
    const next = update(current)
    const named = current.has('filter') || githubListNarrows(current) !== ''
    if (named && !next.has('filter') && githubListNarrows(next) === '') next.set('filter', 'all')
    return next
  }), [writeSearchParams])
  return { rawFilterParam, filter, activeFilter, setFilterParam, narrows, url, writeNarrows }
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

/** List filtering (#gh-filter): free-text search (by #id or any text), a label narrow and, on
 *  issues, the assignee and board narrows. Each one is read from the URL and written back to it. */
export function useGithubListFilters(
  view: GithubView,
  gh: GithubData | undefined,
  { rawFilterParam, filter, activeFilter, setFilterParam, narrows, url, writeNarrows }: GithubFilterParam,
) {
  // The bare entry (no list key) is another screen: the phone's filter screen or the redirect.
  const search = useGithubQueryParam(url.query, rawFilterParam !== null || narrows !== '', writeNarrows)
  const { query, setQuery } = search
  const labelFilter = url.labels
  const assigneeFilter = url.assignees
  const setLabelFilter = (next: readonly string[]) => writeNarrows(setAll('label', next))
  const { setProjectFilter, activeProject } = useGithubBoardFilter(gh, url.board, writeNarrows)
  // `?filter=assigned` is the sidebar's "Assigned to me": the viewer as the one selected assignee,
  // in the same predicate the Assignees control drives. Without a known login it cannot be applied
  // (the gate below says so) rather than silently showing everything.
  const isAssignedFilter = view === 'issues' && activeFilter === 'assigned'
  const effectiveAssignees = isAssignedFilter ? (gh?.viewerLogin ? [gh.viewerLogin] : []) : assigneeFilter
  const changeAssignees = (next: string[]) => {
    writeNarrows(setAll('assignee', next))
    // Editing the selection by hand leaves the preset: the URL stops claiming "assigned".
    if (isAssignedFilter) setFilterParam('all')
  }
  const clearFilters = () => {
    search.clear()
    writeNarrows((current) => {
      const next = new URLSearchParams(current)
      for (const key of GITHUB_NARROW_KEYS) next.delete(key)
      if (filter !== null && filter !== 'all') next.set('filter', 'all')
      return next
    })
  }
  // Any narrow at all, the sidebar's presets included: it enables Clear filters and picks the
  // empty list's wording.
  const filtering = query.trim() !== '' || labelFilter.length > 0 || (view === 'issues' && (effectiveAssignees.length > 0 || activeProject !== '')) || (filter !== null && filter !== 'all')
  // A text, label, assignee or board narrow, presets excluded: under one the next page waits for
  // the user's Load more (`useGithubListPaging`).
  const narrowing = query.trim() !== '' || labelFilter.length > 0
    || (view === 'issues' && ((!isAssignedFilter && assigneeFilter.length > 0) || activeProject !== ''))
  return {
    query, setQuery, labelFilter, setLabelFilter, setProjectFilter, activeProject,
    isAssignedFilter, effectiveAssignees, changeAssignees, clearFilters, filtering, narrowing,
  }
}

/** How long the search box waits after the last keystroke before it writes `q`, as Tasks does. */
const QUERY_WRITE_DEBOUNCE_MS = 250

/** The search box: its own state, so typing never waits on a navigation, seeded from `q` and
 *  written back after a pause. A `q` the box did not write (Back, a link) replaces the text, and
 *  so does a move to another page (a tab, a detail, Back to filters): the paused write would land
 *  on the page the user left, so it is dropped with the text. */
function useGithubQueryParam(urlQuery: string, listInUrl: boolean, writeSearchParams: (update: SearchParamsUpdate) => void) {
  const pathname = `${useLocation().pathname}${listInUrl ? '' : '#entry'}`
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

/** The board narrow, which only names a board the payload still links. */
function useGithubBoardFilter(gh: GithubData | undefined, projectFilter: string, writeSearchParams: (update: SearchParamsUpdate) => void) {
  const setProjectFilter = (next: string) => writeSearchParams((current) => {
    const params = new URLSearchParams(current)
    if (next === '') params.delete('board')
    else params.set('board', next)
    return params
  })
  // A refresh can revoke metadata or unlink a board. Do not leave an invisible active filter.
  const projectsPending = gh?.projectsState === 'refreshing' || gh?.projectsState === 'unavailable'
  const known = projectsPending || gh?.projects?.some(p => p.id === projectFilter) === true
  // Only a payload that answered can say a board is gone; an unavailable one knows no boards.
  const stale = gh?.available === true && !projectsPending && projectFilter !== '' && !known
  // The URL drops a stale board in a router transition, so a later payload can link the board
  // again before the URL changes. The drop is decided here, in render, and holds until the URL
  // names another board: a board once dropped is never restored (hearsay-tools/squawk#4528).
  const [dropped, setDropped] = useState('')
  if (dropped !== '' && dropped !== projectFilter) setDropped('')
  if (stale && dropped !== projectFilter) setDropped(projectFilter)
  const dropping = stale || (dropped !== '' && dropped === projectFilter)
  const activeProject = known && !dropping ? projectFilter : ''
  useEffect(() => {
    if (dropping) writeSearchParams((current) => {
      const params = new URLSearchParams(current)
      params.delete('board')
      return params
    })
  }, [dropping, writeSearchParams])
  return { setProjectFilter, activeProject }
}

/** What the sidebar filters (#622) read beyond the open list, and the open rows they leave. */
export function useGithubSidebarFilter(
  view: GithubView,
  gh: GithubData | undefined,
  { filter, activeFilter }: GithubFilterParam,
  isAssignedFilter: boolean,
) {
  // Task join (Has a task / No task yet): this project's live runs, read through `taskReferences`.
  // Fetched only while such a filter is on; the sidebar asks for the same cache entry anyway.
  const projectScope = queryScope()
  const taskFilter = view === 'issues' && (activeFilter === 'no-task' || activeFilter === 'has-task')
  const runsQuery = useProjectRuns(projectScope, taskFilter, projectScope === 'default')
  const taskNumbers = useMemo(
    () => (runsQuery.data ? issueNumbersWithTask(runsQuery.data, gh?.repo, projectScope) : null),
    [runsQuery.data, gh?.repo, projectScope],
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
    view, gh, activeFilter, isAssignedFilter, taskFilter, taskNumbers, runsQuery, backedQuery, filterHits, filterSearch,
  })
  const openItems = useMemo(() => (filterGate ? [] : (filterRows ?? fullList)), [filterGate, filterRows, fullList])
  // Predicates the sidebar filters add on top of the text/label/assignee narrow, shared by the
  // open rows, the local-match probe and the cross-state search hits.
  const narrow = useMemo(() => {
    if (view === 'issues') {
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

/** A filter that cannot be applied yet (loading) or at all (blocked) must show NOTHING plus its
 *  reason, never the unfiltered list under a filter's name and never a fake "no matches". */
function githubFilterGate({
  view, gh, activeFilter, isAssignedFilter, taskFilter, taskNumbers, runsQuery, backedQuery, filterHits, filterSearch,
}: {
  view: GithubView
  gh: GithubData | undefined
  activeFilter: GithubFilter
  isAssignedFilter: boolean
  taskFilter: boolean
  taskNumbers: ReadonlySet<number> | null
  runsQuery: { isError: boolean }
  backedQuery: string | null
  filterHits: readonly GithubItem[] | null
  filterSearch: ReturnType<typeof useGithubSearch>
}): GithubFilterGate | null {
  if (!gh?.available) return null
  if ((isAssignedFilter || (view === 'prs' && activeFilter === 'mine')) && !gh.viewerLogin) {
    return { kind: 'blocked', message: 'GitHub login unavailable, so this filter cannot be applied.' }
  }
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
