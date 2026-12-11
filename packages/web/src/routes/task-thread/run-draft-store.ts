import { useQueryClient, type QueryClient } from '@tanstack/react-query'

import { holdUnsentDraft } from '@/lib/version-reload'

interface Slot<T> {
  value: T
  release: (() => void) | undefined
}

/**
 * In-memory drafts that outlive the component that shows them: one map of keyed drafts per run id
 * (for example, one answer draft per open question card, or fixed composer draft keys). Each
 * `(runId, key)` slot reports its unsent input to the reload guard independently and releases its
 * hold once cleared or dropped. A reload loses every slot.
 */
export interface RunDraftStore<T> {
  /** The draft of `key` in this run, or the empty draft when absent. */
  read: (runId: string, key: string) => T
  /** The keys currently held for this run. */
  keys: (runId: string) => readonly string[]
  /** Update `key`'s draft in this run without touching other keys of the same run. */
  write: (runId: string, key: string, update: (previous: T) => T) => void
  /** Drop `key`'s draft in this run. */
  drop: (runId: string, key: string) => void
  /** Drop every draft held for this run. */
  dropAll: (runId: string) => void
  /** Drop every draft in this run whose key is not in `keep`. */
  dropExcept: (runId: string, keep: ReadonlySet<string>) => void
  subscribe: (listener: () => void) => () => void
}

export function createRunDraftStore<T>(empty: T, unsent: (value: T) => boolean): RunDraftStore<T> {
  const runs = new Map<string, Map<string, Slot<T>>>()
  const listeners = new Set<() => void>()
  const notify = () => listeners.forEach((listener) => listener())
  const read = (runId: string, key: string) => runs.get(runId)?.get(key)?.value ?? empty
  const releaseRun = (runId: string) => {
    const entries = runs.get(runId)
    if (!entries || entries.size === 0) return
    for (const slot of entries.values()) slot.release?.()
    runs.delete(runId)
    notify()
  }
  return {
    read,
    keys: (runId) => {
      const entries = runs.get(runId)
      return entries ? [...entries.keys()] : []
    },
    write: (runId, key, update) => {
      const previous = read(runId, key)
      const value = update(previous)
      if (Object.is(value, previous)) return
      let entries = runs.get(runId)
      if (!entries) {
        entries = new Map()
        runs.set(runId, entries)
      }
      const existing = entries.get(key)
      let release = existing?.release
      if (unsent(value)) release ??= holdUnsentDraft()
      else {
        release?.()
        release = undefined
      }
      entries.set(key, { value, release })
      notify()
    },
    drop: (runId, key) => {
      const entries = runs.get(runId)
      const slot = entries?.get(key)
      if (!entries || !slot) return
      slot.release?.()
      entries.delete(key)
      if (entries.size === 0) runs.delete(runId)
      notify()
    },
    dropAll: releaseRun,
    dropExcept: (runId, keep) => {
      const entries = runs.get(runId)
      if (!entries) return
      let changed = false
      for (const [key, slot] of entries) {
        if (keep.has(key)) continue
        slot.release?.()
        entries.delete(key)
        changed = true
      }
      if (entries.size === 0) runs.delete(runId)
      if (changed) notify()
    },
    subscribe: (listener) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  }
}

/**
 * One store per page: the query client lives as long as the page, and a test's fresh client
 * starts with no drafts. `create` gets that client, so a store can follow its cache.
 */
export function pageDraftStore<T>(create: (client: QueryClient) => RunDraftStore<T>) {
  const stores = new WeakMap<QueryClient, RunDraftStore<T>>()
  return function usePageDraftStore(): RunDraftStore<T> {
    const client = useQueryClient()
    let store = stores.get(client)
    if (!store) stores.set(client, store = create(client))
    return store
  }
}
