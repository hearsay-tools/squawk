import { useEffect, useMemo, useState } from 'react'

import { useQueries, useQueryClient, type QueryClient } from '@tanstack/react-query'
import { queryScope } from '@open-mercato/cezar-api-client/utils/project-scope'
import { CHECKS_MAX } from '@open-mercato/cezar-api-client/contract/github'
import { githubSync } from '@/api/github-sync'
import { githubChecksOptions, useGithubCountBatches } from '@/api/queries'
import type { GithubData, GithubItem } from '@open-mercato/cezar-api-client'

import type { GithubView } from './github'
import type { GithubPagesQuery } from './github-paging'

export type GithubBadges = ReturnType<typeof useGithubBadges>

type ChecksGroup = {
  numbers: number[]
  options: ReturnType<typeof githubChecksOptions>
  inheritedRefresh?: boolean
}

/** A page can replace just one hit from a search batch. Keep the answer for the
 *  surviving numbers, but never poll or refresh the numbers that left the view. */
function retainChecks(client: QueryClient, group: ChecksGroup, wanted: Set<number>): ChecksGroup[] {
  const numbers = group.numbers.filter(n => wanted.delete(n))
  if (!numbers.length) return []
  if (numbers.length === group.numbers.length) return [group]
  const state = client.getQueryState(group.options.queryKey)
  const data = state?.data
  if (!state || !data?.available) return [{ numbers, options: githubChecksOptions(numbers) }]
  const checks = Object.fromEntries(numbers.filter(n => n in data.checks).map(n => [n, data.checks[n] ?? null]))
  // A seeded query is not itself invalidated. Carry an explicit refresh through
  // further splits until the first response replaces the seed.
  const refresh = state.isInvalidated || (group.inheritedRefresh === true && state.dataUpdateCount === 0)
  const options = githubChecksOptions(numbers, true, {
    data: { ...data, checks }, updatedAt: state.dataUpdatedAt, refresh, revalidate: state.fetchStatus !== 'idle',
  })
  return [{ numbers, options, inheritedRefresh: refresh }]
}

function useChecksGroups(pages: number[][], extras: number[]) {
  const client = useQueryClient()
  const scope = queryScope()
  const [previous, setPrevious] = useState<ChecksGroup[]>([])
  const wanted = new Set([...pages.flat(), ...extras])
  const groups = previous.flatMap(group => group.options.queryKey[0] === scope ? retainChecks(client, group, wanted) : [])
  if (!wanted.size && groups.length === previous.length && groups.every((group, i) => group === previous[i])) return previous

  for (const page of [...pages, extras]) {
    // The first occurrence claims a number shared by two pages or a search hit.
    const fresh = page.filter(n => wanted.delete(n))
    for (let i = 0; i < fresh.length; i += CHECKS_MAX) {
      const numbers = fresh.slice(i, i + CHECKS_MAX)
      groups.push({ numbers, options: githubChecksOptions(numbers) })
    }
  }
  setPrevious(groups)
  return groups
}

/** The badges each row and the detail hydrate after paint: the PR checks glyph (open-mercato/cezar#664) and the
 *  comment count (hearsay-tools/squawk#1183), for the loaded rows only. */
export function useGithubBadges(
  view: GithubView,
  list: GithubPagesQuery,
  gh: GithubData | undefined,
  selectedNumber: number | null,
  extraPrs: readonly GithubItem[],
) {
  // Deferred comment counts (hearsay-tools/squawk#1183): one request per loaded page of the active kind. A row the
  // list deferred shows no badge until its count lands; a search hit carries its own.
  const countsKind = view === 'issues' ? 'issue' : 'pr'
  const countGroups = useMemo(() => {
    return (list.data?.pages ?? []).map((page) => {
      return (view === 'issues' ? page.issues : page.prs).map((item) => item.number)
    })
  }, [list.data, view])
  // On Issues, only the preview contributes PRs. Never use the issue pages or hits for checks.
  const prPages = gh?.available && view === 'prs'
  const extras = gh?.available ? extraPrs.map(item => item.number) : []
  if (prPages && selectedNumber !== null && Number.isInteger(selectedNumber)) extras.unshift(selectedNumber)
  const groups = useChecksGroups(prPages ? countGroups : [], extras)
  const checks = useQueries({ queries: groups.map(group => group.options) })
  useCancelPausedChecks(groups)
  const checksMap: Record<number, GithubItem['checks']> = {}
  for (const { data } of checks) if (data?.available) Object.assign(checksMap, data.checks)
  const checksSync = githubSync(...checks.map(result => result.data))
  const { counts: commentCounts, sync: countSync } = useGithubCountBatches(countsKind, countGroups, gh?.available === true && gh.commentsDeferred === true)
  const deferredNumbers = useMemo(() => new Set(gh?.commentsDeferred
    ? (view === 'issues' ? gh.issues : gh.prs).map((item) => item.number) : []), [gh, view])
  const commentsOf = (item: GithubItem): number | undefined =>
    commentCounts[item.number] ?? (deferredNumbers.has(item.number) ? undefined : item.comments)
  return { checkPrNumbers: groups.flatMap(group => group.numbers), checksMap, commentsOf, countSync, checksSync }
}

/** A paused refetch with cached data may not have consumed its abort signal yet.
 *  After useQueries replaces its observers, cancel only abandoned paused reads. */
function useCancelPausedChecks(groups: ChecksGroup[]) {
  const client = useQueryClient()
  useEffect(() => () => {
    queueMicrotask(() => {
      for (const { options } of groups) {
        const query = client.getQueryCache().find({ queryKey: options.queryKey })
        if (query?.state.fetchStatus === 'paused' && !query.getObserversCount()) void query.cancel({ revert: true })
      }
    })
  }, [client, groups])
}
