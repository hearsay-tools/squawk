import { useMemo, useState } from 'react'

import { useQueries } from '@tanstack/react-query'
import { CHECKS_MAX } from '@open-mercato/cezar-api-client/contract/github'
import { githubSync } from '@/api/github-sync'
import { githubChecksOptions, useGithubCountBatches } from '@/api/queries'
import type { GithubData, GithubItem } from '@open-mercato/cezar-api-client'

import type { GithubView } from './github'
import type { GithubPagesQuery } from './github-paging'

export type GithubBadges = ReturnType<typeof useGithubBadges>

/** Keep a mounted checks query while all its numbers are still needed, even if a
 *  selected PR or search hit has moved onto a loaded page. Store only the batches:
 *  React Query still owns every answer, project scope, refresh and poll. */
function useChecksGroups(pages: number[][], extras: number[]) {
  const [previous, setPrevious] = useState<number[][]>([])
  const wanted = new Set([...pages.flat(), ...extras])
  const groups = previous.filter(group => group.every(n => wanted.has(n)))
  for (const group of groups) for (const n of group) wanted.delete(n)
  if (groups.length === previous.length && !wanted.size) return previous

  for (const page of [...pages, extras]) {
    // The first occurrence claims a number shared by two pages or a search hit.
    const fresh = page.filter(n => wanted.delete(n))
    for (let i = 0; i < fresh.length; i += CHECKS_MAX) groups.push(fresh.slice(i, i + CHECKS_MAX))
  }
  setPrevious(groups)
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
  const enabled = gh?.available && view === 'prs'
  const extras = enabled ? [...searchHits, ...openItems].map(item => item.number) : []
  if (enabled && selectedNumber !== null && Number.isInteger(selectedNumber)) extras.unshift(selectedNumber)
  const groups = useChecksGroups(enabled ? countGroups : [], extras)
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
