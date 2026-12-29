import * as React from 'react'
import type { ListView } from '@/lib/task-groups'
import { parseOrigin, type TaskOrigin } from '@/lib/task-origin'
import { useSearchParamsWriter } from '@/lib/use-search-params-writer'
import { setParam } from './task-list-parts'

export type TasksQueryWriter = (query: string, written: (query: string) => void) => void

export function useTasksUrlState() {
  return useTasksQuery(useSearchParamsWriter())
}

export function useTasksQuery([searchParams, write]: ReturnType<typeof useSearchParamsWriter>) {
  const urlView: ListView = searchParams.get('archived') === '1' ? 'archived' : 'active'
  const urlOrigin = parseOrigin(searchParams.get('origin'))
  const [view, setViewState] = React.useState(urlView)
  const [origin, setOriginState] = React.useState(urlOrigin)
  React.useEffect(() => setViewState(urlView), [urlView])
  React.useEffect(() => setOriginState(urlOrigin), [urlOrigin])
  const urlQuery = searchParams.get('q') ?? ''
  const timer = React.useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  React.useEffect(() => {
    const pending = timer
    return () => clearTimeout(pending.current)
  }, [])
  const writeQuery = React.useCallback<TasksQueryWriter>(
    (query, written) => {
      clearTimeout(timer.current)
      const trimmed = query.trim()
      timer.current = setTimeout(
        () =>
          write((current) => {
            const previousQuery = current.get('q')
            const next = setParam('q', trimmed === '' ? null : trimmed)(current)
            if (next.get('q') !== previousQuery) written(trimmed)
            return next
          }),
        QUERY_DEBOUNCE_MS,
      )
    },
    [write],
  )
  return {
    view,
    setView: (next: ListView) => {
      setViewState(next)
      write(setParam('archived', next === 'archived' ? '1' : null))
    },
    origin,
    setOrigin: (next: TaskOrigin) => {
      setOriginState(next)
      write(setParam('origin', next === 'all' ? null : next))
    },
    urlQuery,
    writeQuery,
  }
}

const QUERY_DEBOUNCE_MS = 250

/** Hands the search text to the page; the page calls `written` with each trimmed text its
 *  debounced write puts in the URL. */
export function useUrlQuery(urlQuery: string, onQueryChange: TasksQueryWriter | undefined) {
  const [query, setQuery] = React.useState(urlQuery)
  const shown = React.useRef(urlQuery)
  const typed = React.useRef(urlQuery)
  const sent = React.useRef<string[]>([])
  React.useEffect(() => {
    if (urlQuery === shown.current) return
    shown.current = urlQuery
    const own = sent.current.indexOf(urlQuery)
    sent.current = own === -1 ? [] : sent.current.slice(own + 1)
    if (own === -1 && urlQuery !== typed.current) setQuery(urlQuery)
  }, [urlQuery])
  React.useEffect(() => {
    typed.current = query.trim()
    onQueryChange?.(query, (written) => {
      sent.current.push(written)
    })
  }, [onQueryChange, query])
  return [query, setQuery] as const
}
