import { useCallback, useSyncExternalStore } from 'react'

import { useMediaQuery } from '@/lib/use-media-query'

/** One choice for the browser: not for each project, and not for each host. */
export const THREAD_TASK_LIST_STORAGE_KEY = 'cez-thread-task-list'

/** From this width the list, the 820px reading column and the 288px side column of a later slice
 *  fit with their gutters (`.ai/specs/2026-12-18-four-stations-shell.md` §6). */
export const THREAD_TASK_LIST_QUERY = '(min-width: 1404px)'

type Choice = 'open' | 'closed'

const listeners = new Set<() => void>()
/** The choice of this page, for a browser that refuses storage. */
let unsaved: Choice | null = null

function readChoice(): Choice | null {
  try {
    const stored = localStorage.getItem(THREAD_TASK_LIST_STORAGE_KEY)
    return stored === 'open' || stored === 'closed' ? stored : unsaved
  } catch {
    return unsaved
  }
}

function saveChoice(choice: Choice): void {
  unsaved = null
  try {
    localStorage.setItem(THREAD_TASK_LIST_STORAGE_KEY, choice)
  } catch {
    unsaved = choice
  }
  for (const listener of listeners) listener()
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  window.addEventListener('storage', listener)
  return () => {
    listeners.delete(listener)
    window.removeEventListener('storage', listener)
  }
}

/** Is the task list beside a thread open? The stored choice, else the width of the window. */
export function useThreadTaskList(): { open: boolean; toggle: () => void } {
  const wide = useMediaQuery(THREAD_TASK_LIST_QUERY, true)
  const choice = useSyncExternalStore(subscribe, readChoice)
  const open = choice === null ? wide : choice === 'open'
  const toggle = useCallback(() => saveChoice(open ? 'closed' : 'open'), [open])
  return { open, toggle }
}
