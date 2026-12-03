import { useQueryClient, type QueryClient } from '@tanstack/react-query'

import { holdUnsentDraft } from '@/lib/version-reload'

interface Slot<T> {
  key: string
  value: T
  release: (() => void) | undefined
}

/**
 * In-memory drafts that outlive the component that shows them: one slot per run id, and in it
 * the draft of one key (a question id, or one fixed key). A slot reports its unsent input to the
 * reload guard once, however many components show it. A reload loses every slot.
 */
export interface RunDraftStore<T> {
  /** The draft of `key` in this run, or the empty draft when the slot holds another key. */
  read: (runId: string, key: string) => T
  /** The key the run's slot holds, if any. */
  key: (runId: string) => string | undefined
  /** Replace the slot with `key`'s next draft; the draft of another key in the slot is dropped. */
  write: (runId: string, key: string, update: (previous: T) => T) => void
  /** Drop the run's slot when it holds `key`. */
  drop: (runId: string, key: string) => void
  /** Drop the run's slot when it holds a key other than `key`. */
  dropOther: (runId: string, key: string) => void
  subscribe: (listener: () => void) => () => void
}

export function createRunDraftStore<T>(empty: T, unsent: (value: T) => boolean): RunDraftStore<T> {
  const slots = new Map<string, Slot<T>>()
  const listeners = new Set<() => void>()
  const notify = () => listeners.forEach((listener) => listener())
  const remove = (runId: string) => {
    slots.get(runId)?.release?.()
    slots.delete(runId)
    notify()
  }
  const read = (runId: string, key: string) => {
    const slot = slots.get(runId)
    return slot?.key === key ? slot.value : empty
  }
  return {
    read,
    key: (runId) => slots.get(runId)?.key,
    write: (runId, key, update) => {
      const previous = read(runId, key)
      const value = update(previous)
      if (Object.is(value, previous)) return
      const slot = slots.get(runId)
      if (slot && slot.key !== key) slot.release?.()
      let release = slot?.key === key ? slot.release : undefined
      if (unsent(value)) release ??= holdUnsentDraft()
      else {
        release?.()
        release = undefined
      }
      slots.set(runId, { key, value, release })
      notify()
    },
    drop: (runId, key) => {
      if (slots.get(runId)?.key === key) remove(runId)
    },
    dropOther: (runId, key) => {
      const slot = slots.get(runId)
      if (slot && slot.key !== key) remove(runId)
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
