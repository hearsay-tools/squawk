import { useCallback, useEffect, useRef, useState } from 'react'

import { hostStorageKey } from './host-storage'
import { BUCKET_ORDER, parseSectionParam, SECTION_PARAM, SIDEBAR_SECTIONS, type BucketLabel, type ListView } from './task-groups'
import { useSearchParamsWriter } from './use-search-params-writer'

/** One browser's folds, for each host: a narrow phone and a wide desktop want different answers. */
export const TASK_LIST_FOLDS_STORAGE_KEY = 'cez-task-list-folds'

/** The fold of each group by its key (`keyOf`). An absent entry is open. */
type Folds = Record<string, boolean>

/** The stored folds. A value that is no fold is dropped, and storage that cannot be read has none. */
export function readStoredFolds(): Folds {
  try {
    const raw: unknown = JSON.parse(localStorage.getItem(hostStorageKey(TASK_LIST_FOLDS_STORAGE_KEY)) ?? '{}')
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return {}
    return Object.fromEntries(Object.entries(raw).filter((entry): entry is [string, boolean] => typeof entry[1] === 'boolean'))
  } catch {
    return {}
  }
}

export function writeStoredFolds(folds: Folds): void {
  try {
    localStorage.setItem(hostStorageKey(TASK_LIST_FOLDS_STORAGE_KEY), JSON.stringify(folds))
  } catch {
    // Private mode or full storage: the fold still applies for this page.
  }
}

const CHANGED = 'cez-task-list-folds-changed'

const ALL_GROUPS: ReadonlySet<BucketLabel> = new Set(BUCKET_ORDER)
const NO_GROUPS: ReadonlySet<BucketLabel> = new Set()

/** What a search reveals: a folded group on the page holds a match, so every one of them opens. */
export function revealedBySearch(query: string): ReadonlySet<BucketLabel> {
  return query.trim() === '' ? NO_GROUPS : ALL_GROUPS
}

/**
 * The status groups' fold state for one task list. `scope` names the list (`project:<id>` or
 * `global`) and `view` the archive tab, so Active and Archived keep separate answers. Groups start
 * open: an absent entry is open.
 *
 * `revealed` is the search override: a folded group holding a match shows its rows while the
 * search lasts, and the saved choice is never written for it, so clearing the search folds it
 * again.
 */
export function useTaskListFolds(scope: string, view: ListView, revealed: ReadonlySet<BucketLabel> = new Set()) {
  const [stored, setStored] = useState(readStoredFolds)
  useEffect(() => {
    const receive = (event: Event) => {
      if (event instanceof StorageEvent && event.key !== null && event.key !== hostStorageKey(TASK_LIST_FOLDS_STORAGE_KEY)) return
      setStored(event instanceof CustomEvent ? event.detail as Folds : readStoredFolds())
    }
    window.addEventListener('storage', receive)
    window.addEventListener(CHANGED, receive)
    return () => {
      window.removeEventListener('storage', receive)
      window.removeEventListener(CHANGED, receive)
    }
  }, [])
  const keyOf = useCallback((label: BucketLabel) => JSON.stringify([scope, view, label]), [scope, view])
  const write = useCallback((change: (current: Folds) => Folds) => {
    setStored((current) => {
      const next = change(current)
      writeStoredFolds(next)
      // Keep the page's other mounted copies (desktop table and mobile cards) in step.
      queueMicrotask(() => window.dispatchEvent(new CustomEvent(CHANGED, { detail: next })))
      return next
    })
  }, [])
  /** The saved choice, ignoring the search override: what the disclosure reports. */
  const isFolded = (label: BucketLabel) => stored[keyOf(label)] === true
  const isCollapsed = (label: BucketLabel) => isFolded(label) && !revealed.has(label)
  const toggle = (label: BucketLabel) => write((current) => ({ ...current, [keyOf(label)]: current[keyOf(label)] !== true }))
  /** Expand groups / Collapse groups: visibility only, never a filter. */
  const setAll = (labels: readonly BucketLabel[], collapsed: boolean) =>
    write((current) => ({ ...current, ...Object.fromEntries(labels.map((label) => [keyOf(label), collapsed])) }))
  /** Unfold `open` and fold the rest of `labels`, in one saved write. */
  const only = useCallback((open: BucketLabel, labels: readonly BucketLabel[]) =>
    write((current) => ({ ...current, ...Object.fromEntries(labels.map((label) => [keyOf(label), label !== open])) })), [write, keyOf])
  return { isFolded, isCollapsed, toggle, setAll, only }
}

/**
 * `useTaskListFolds`, plus the task list's "3 of 24" link (`?section=`). On arrival the named
 * section opens and the other status sections fold. The choice is saved, as if the reader had
 * clicked each disclosure, and the parameter leaves the URL so a reload keeps their later folds.
 *
 * `onSection` runs on arrival too. The page clears its search there: the link promises the whole
 * section, and a search typed just before the click would otherwise still filter it.
 */
export function useTaskListFoldsFromUrl(scope: string, view: ListView, revealed?: ReadonlySet<BucketLabel>, onSection?: () => void) {
  const folds = useTaskListFolds(scope, view, revealed)
  const arrived = useRef(onSection)
  arrived.current = onSection
  const [params, write] = useSearchParamsWriter()
  // The link carries no `archived`, so a reader on the Archived tab lands on Active first.
  const section = view === 'active' ? parseSectionParam(params.get(SECTION_PARAM)) : null
  const { only } = folds
  useEffect(() => {
    if (section === null) return
    only(section, SIDEBAR_SECTIONS)
    arrived.current?.()
    write((current) => {
      current.delete(SECTION_PARAM)
      return current
    })
  }, [section, only, write])
  return folds
}
