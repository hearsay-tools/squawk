import { useCallback } from 'react'

import { browserDisclosure } from './browser-disclosure'
import { usePageMinWidth } from '@/lib/new-task-panel'

/** One choice for the browser: not for each project, and not for each host. */
export const THREAD_TASK_LIST_STORAGE_KEY = 'cez-thread-task-list'

/** From this width the list is open until the user chooses. The column beside the conversation
 *  fits with it from 1,436px (`.ai/specs/2026-12-18-four-stations-shell.md` §6). */
export const THREAD_TASK_LIST_MIN_WIDTH = 1404

const { useChoice, saveChoice } = browserDisclosure(THREAD_TASK_LIST_STORAGE_KEY)

/** Is the task list beside a thread open? The stored choice, else the width that the window has for the thread. */
export function useThreadTaskList(): { open: boolean; toggle: () => void } {
  const wide = usePageMinWidth(THREAD_TASK_LIST_MIN_WIDTH, true)
  const choice = useChoice()
  const open = choice === null ? wide : choice === 'open'
  const toggle = useCallback(() => saveChoice(open ? 'closed' : 'open'), [open])
  return { open, toggle }
}
