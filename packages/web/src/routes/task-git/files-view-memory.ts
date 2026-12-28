import { createContext, useCallback, useEffect, useMemo, useRef, useState, type RefObject } from 'react'
import { useLocation, useNavigationType } from 'react-router'

import { scrollRootOf } from '@/lib/scroll-root'
import { usePageEntryKey } from '@/lib/new-task-panel'

/**
 * What the Files view keeps after it unmounts, so a return from the reader reopens it where the
 * reader left it (hearsay-tools/cezarion#2400). One snapshot per history entry: the open folders,
 * and the scroll offsets of the tree pane and of the view's scroller (`scrollRootOf`). A visit to an entry with no snapshot starts
 * with folders closed, as the lazy tree requires. In memory only: a reload starts fresh.
 */
type Snapshot = { runId: string; folders: ReadonlySet<string>; tree: number; scroller: number }
const snapshots = new Map<string, Snapshot>()

/** Tests start from an empty memory, as a reload does. */
export function clearFilesViewMemory(): void {
  snapshots.clear()
}

/** The Files entry a link into the reader came from; the reader's fallback Back carries it. */
export function restoreKeyOf(state: unknown): string | null {
  const key = (state as { filesRestoreKey?: unknown } | null)?.filesRestoreKey
  return typeof key === 'string' && key ? key : null
}

/** The tree's open folders. A folder reports its toggles, and a remembered folder reports when its
 *  listing is still loading, so the tree offset waits for the rows it was measured against. */
export type FolderMemory = {
  isOpen: (path: string) => boolean
  setOpen: (path: string, open: boolean) => void
  loading: (path: string, pending: boolean) => void
}
export const FolderMemoryContext = createContext<FolderMemory | null>(null)

/** A new view generation on Back or Forward to another entry, so the Files view remounts from
 *  that entry's snapshot. A pushed selection keeps the mounted tree and records it as the new
 *  entry's state. (Adjusting state during render: React's pattern for state derived from props.) */
export function useFilesViewGeneration(): number {
  const key = usePageEntryKey()
  const popped = useNavigationType() === 'POP'
  const [view, setView] = useState({ key, generation: 0 })
  if (view.key === key) return view.generation
  const next = { key, generation: popped ? view.generation + 1 : view.generation }
  setView(next)
  return next.generation
}

/**
 * Restores the snapshot of the entry being returned to: by Back or Forward (`POP`), or by the
 * reader's fallback Back, which pushes the Files URL and names the entry in its state. The view's
 * scroller is the tree's nearest scroll root: a pane that scrolls on its own, else the shell's main.
 * The offsets apply in a passive effect, after the shell's layout effect has reset its scroller for
 * the new pathname, and only once the root listing has settled (success or refusal) and every
 * remembered folder has loaded again. The snapshot is recorded on every scroll and folder toggle,
 * and when a new entry starts while the view stays mounted.
 */
export function useFilesViewMemory(runId: string, rootSettled: boolean): { tree: RefObject<HTMLElement | null>; folders: FolderMemory } {
  const tree = useRef<HTMLElement | null>(null)
  const location = useLocation()
  const entry = usePageEntryKey()
  const returnKey = useNavigationType() === 'POP' ? entry : restoreKeyOf(location.state)
  const [arrival] = useState(() => {
    const saved = returnKey ? snapshots.get(returnKey) : undefined
    return saved?.runId === runId ? saved : null
  })
  const open = useRef(new Set(arrival?.folders ?? []))
  const pending = useRef(new Set<string>())
  const [pendingCount, setPendingCount] = useState(0)
  const restored = useRef(arrival === null)

  const record = useCallback(() => {
    if (!restored.current) return
    snapshots.set(entry, { runId, folders: new Set(open.current), tree: tree.current?.scrollTop ?? 0, scroller: scrollRootOf(tree.current)?.scrollTop ?? 0 })
  }, [entry, runId])

  const folders = useMemo<FolderMemory>(() => ({
    isOpen: path => open.current.has(path),
    setOpen: (path, value) => { if (value) open.current.add(path); else open.current.delete(path); record() },
    loading: (path, isPending) => {
      if (!arrival?.folders.has(path)) return
      if (isPending) pending.current.add(path)
      else pending.current.delete(path)
      setPendingCount(pending.current.size)
    },
  }), [arrival, record])

  useEffect(() => {
    // Children register their pending folders in their own effects, which run before this one.
    if (restored.current || !arrival || !rootSettled || pending.current.size > 0) return
    if (tree.current) tree.current.scrollTop = arrival.tree
    const scroller = scrollRootOf(tree.current)
    if (scroller) scroller.scrollTop = arrival.scroller
    restored.current = true
    record()
  }, [arrival, rootSettled, pendingCount, record])

  useEffect(() => {
    record()
    const panes = [tree.current, scrollRootOf(tree.current)].filter((pane): pane is HTMLElement => pane !== null)
    for (const pane of panes) pane.addEventListener('scroll', record, { passive: true })
    return () => { for (const pane of panes) pane.removeEventListener('scroll', record) }
  }, [record])

  return { tree, folders }
}
