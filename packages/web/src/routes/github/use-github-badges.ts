import { useMemo } from 'react'

import { useQueries } from '@tanstack/react-query'
import { CHECKS_MAX } from '@open-mercato/cezar-api-client/contract/github'
import { githubSync } from '@/api/github-sync'
import { githubChecksOptions, useGithubCountBatches } from '@/api/queries'
import type { GithubData, GithubItem } from '@open-mercato/cezar-api-client'

import type { GithubView } from './github'
import type { GithubPagesQuery } from './github-paging'

export type GithubBadges = ReturnType<typeof useGithubBadges>

/** Keep each page's cache key stable as later pages, filters and search results arrive.
 *  A number that occurs on two pages belongs to the first, just as in flattenGithubPages. */
function checksGroups(
  pages: readonly number[][],
  selectedNumber: number | null,
  searchHits: readonly GithubItem[],
  openItems: readonly GithubItem[],
) {
  const groups: number[][] = []
  const seen = new Set<number>()
  function addGroup(numbers: number[]) {
    const fresh = numbers.filter(n => {
      if (seen.has(n)) return false
      seen.add(n)
      return true
    })
    for (let i = 0; i < fresh.length; i += CHECKS_MAX) groups.push(fresh.slice(i, i + CHECKS_MAX))
  }
  for (const page of pages) addGroup(page)
  const extras = [...searchHits, ...openItems].map(item => item.number)
  if (selectedNumber !== null && Number.isInteger(selectedNumber)) extras.unshift(selectedNumber)
  addGroup(extras)
  return groups
}

/** The badges each row and the detail hydrate after paint: the PR checks glyph (#664) and the
 *  comment count (#1183), for the loaded rows only. */
export function useGithubBadges(
  view: GithubView,
  list: GithubPagesQuery,
  gh: GithubData | undefined,
  selectedNumber: number | null,
  searchHits: readonly GithubItem[],
  openItems: readonly GithubItem[],
) {
  // Deferred comment counts (#1183): one request per loaded page of the active kind. A row the
  // list deferred shows no badge until its count lands; a search hit carries its own.
  const countsKind = view === 'issues' ? 'issue' : 'pr'
  const countGroups = useMemo(() => {
    return (list.data?.pages ?? []).map((page) => {
      return (view === 'issues' ? page.issues : page.prs).map((item) => item.number)
    })
  }, [list.data, view])
  const groups = gh?.available && view === 'prs' ? checksGroups(countGroups, selectedNumber, searchHits, openItems) : []
  const checks = useQueries({ queries: groups.map(group => githubChecksOptions(group)) })
  const checksMap: Record<number, GithubItem['checks']> = {}
  for (const { data } of checks) if (data?.available) Object.assign(checksMap, data.checks)
  const checksSync = githubSync(...checks.map(result => result.data))
  const { counts: commentCounts, sync: countSync } = useGithubCountBatches(countsKind, countGroups, gh?.available === true && gh.commentsDeferred === true)
  const deferredNumbers = useMemo(() => new Set(gh?.commentsDeferred
    ? (view === 'issues' ? gh.issues : gh.prs).map((item) => item.number) : []), [gh, view])
  const commentsOf = (item: GithubItem): number | undefined =>
    commentCounts[item.number] ?? (deferredNumbers.has(item.number) ? undefined : item.comments)
  return { checkPrNumbers: groups.flat(), checksMap, commentsOf, countSync, checksSync }
}
