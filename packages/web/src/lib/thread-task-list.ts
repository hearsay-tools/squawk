import { useCallback, useSyncExternalStore } from 'react'

import { usePageMinWidth } from '@/lib/new-task-panel'

/** One choice for the browser: not for each project, and not for each host. */
export const THREAD_TASK_LIST_STORAGE_KEY = 'cez-thread-task-list'

/** From this width the list, the 820px reading column and the 288px side column of a later slice
 *  fit with their gutters (`.ai/specs/2026-12-18-four-stations-shell.md` §6). */
export const THREAD_TASK_LIST_MIN_WIDTH = 1404

type Choice = 'open' | 'closed'

const listeners = new Set<() => void>()
/** The newest choice of this page while the browser refuses to store it. The stored value is older. */
let unsaved: Choice | null = null

function readChoice(): Choice | null {
  if (unsaved) return unsaved
  try {
    const stored = localStorage.getItem(THREAD_TASK_LIST_STORAGE_KEY)
    return stored === 'open' || stored === 'closed' ? stored : null
  } catch {
    return null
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

// Another tab made a newer choice, or cleared the storage (no key). It counts on every page, also
// where no list is shown.
window.addEventListener('storage', ({ key }) => {
  if (key !== null && key !== THREAD_TASK_LIST_STORAGE_KEY) return
  unsaved = null
  for (const listener of listeners) listener()
})

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

/** Is the task list beside a thread open? The stored choice, else the width that the window has for the thread. */
export function useThreadTaskList(): { open: boolean; toggle: () => void } {
  const wide = usePageMinWidth(THREAD_TASK_LIST_MIN_WIDTH, true)
  const choice = useSyncExternalStore(subscribe, readChoice)
  const open = choice === null ? wide : choice === 'open'
  const toggle = useCallback(() => saveChoice(open ? 'closed' : 'open'), [open])
  return { open, toggle }
}
