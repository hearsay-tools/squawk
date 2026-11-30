import { useEffect, useRef, useState, useSyncExternalStore } from 'react'

import type { DiffHandle } from '@/components/diff'

/**
 * The task's selected file, shared by its Changes, Files and Commits tabs
 * (hearsay-tools/squawk#4375). One path per task, kept in memory while this browser tab lives,
 * like the Send back notes draft: a pick on any of the three tabs updates it, and the next tab
 * opens at that file. A reload starts with none.
 */

const selections = new Map<string, string>()
const listeners = new Set<() => void>()

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function selectedFile(runId: string): string | null {
  return selections.get(runId) ?? null
}

export function setSelectedFile(runId: string, path: string): void {
  if (selections.get(runId) === path) return
  selections.set(runId, path)
  for (const listener of listeners) listener()
}

/** Test seam: no task has a selected file, as on a fresh page. */
export function resetSelectedFiles(): void {
  selections.clear()
  for (const listener of listeners) listener()
}

export function useSelectedFile(runId: string): string | null {
  return useSyncExternalStore(subscribe, () => selectedFile(runId))
}

/**
 * A `<Diff>` view ref that can scroll to a file before the diff has a handle to scroll with: the
 * renderer loads lazily, so the handle arrives after the files do. `reveal` scrolls at once when
 * the handle is there, and otherwise as soon as it arrives; `reveal(null)` drops a waiting scroll.
 */
export interface RevealingDiffRef {
  current: DiffHandle | null
  reveal: (path: string | null) => void
}

export function createRevealingDiffRef(): RevealingDiffRef {
  let handle: DiffHandle | null = null
  let pending: string | null = null
  return {
    get current() {
      return handle
    },
    set current(next: DiffHandle | null) {
      handle = next
      if (next === null || pending === null) return
      const path = pending
      pending = null
      next.scrollToPath(path)
    },
    reveal(path) {
      pending = handle === null ? path : null
      if (handle !== null && path !== null) handle.scrollToPath(path)
    },
  }
}

/**
 * The diff ref of one view of the task's files, and its first scroll: once `files` has loaded for
 * a new `view` (a commit, or the Changes list), the diff scrolls to the selected file when that
 * view holds it, and stays at the top when it does not. Later refetches and picks never scroll it
 * again through here.
 */
export function useRevealSelectedFile(runId: string, view: string, files: readonly { path: string }[] | undefined): RevealingDiffRef {
  const [diffRef] = useState(createRevealingDiffRef)
  const revealed = useRef<string | null>(null)
  const selected = useSelectedFile(runId)
  const viewKey = `${runId}\u0000${view}`
  useEffect(() => {
    if (files === undefined || revealed.current === viewKey) return
    revealed.current = viewKey
    diffRef.reveal(selected !== null && files.some((file) => file.path === selected) ? selected : null)
  }, [diffRef, files, selected, viewKey])
  return diffRef
}
