import { PanelLeftIcon } from 'lucide-react'
import * as React from 'react'

import { Button } from '@/components/ui/button'
import { useBareKeys } from '@/lib/bare-keys'
import { useThreadTaskList } from '@/lib/thread-task-list'
import { cn } from '@/lib/utils'

function scrollToOpenTask(list: HTMLElement): boolean {
  const row = list.querySelector('[data-slot="task-row"][data-active]')
  row?.scrollIntoView?.({ block: 'nearest' })
  return row !== null
}

/**
 * The task list on the left of every thread, from `md`
 * (`.ai/specs/2026-12-18-four-stations-shell.md` §6). The shell mounts it on a thread only, so `[`
 * works there and nowhere else. Closed, it takes no width.
 */
export function ThreadTaskList({ taskId, children }: { taskId: string | null; children: React.ReactNode }) {
  const { open, toggle } = useThreadTaskList()
  const scroller = React.useRef<HTMLDivElement>(null)
  useBareKeys({ 'toggle-task-list': toggle })
  // `J` and `K` can move past the edge of a long list. On a page load the rows come after the list:
  // scroll once when the row arrives, and not on a later update, or the list jumps while it is read.
  React.useEffect(() => {
    const list = scroller.current
    if (!list || scrollToOpenTask(list)) return
    const arrival = new MutationObserver(() => { if (scrollToOpenTask(list)) arrival.disconnect() })
    arrival.observe(list, { childList: true, subtree: true })
    return () => arrival.disconnect()
  }, [taskId, open])
  if (!open) return null
  return (
    <aside aria-label="Tasks" data-slot="thread-task-list" className="flex w-[248px] shrink-0 flex-col border-e border-border bg-sidebar">
      <div ref={scroller} className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-2">{children}</div>
      <p className="flex shrink-0 items-center justify-between border-t border-border px-4 py-2 text-xs text-soft-foreground">
        <span><Key>J</Key> <Key>K</Key> next, previous</span>
        <span><Key>[</Key> hide</span>
      </p>
    </aside>
  )
}

const Key = ({ children }: { children: string }) => <kbd className="rounded-xs border border-border bg-background px-1 font-mono">{children}</kbd>

/** Opens and closes the task list, from the thread's header. */
export function ThreadTaskListToggle() {
  const { open, toggle } = useThreadTaskList()
  return (
    <Button variant="ghost" size="icon-sm" data-slot="thread-task-list-toggle" aria-expanded={open} aria-label="Task list" title={`${open ? 'Hide' : 'Show'} the task list ([)`} onClick={toggle} className={cn('-ms-1.5 shrink-0', open && 'bg-muted')}>
      <PanelLeftIcon aria-hidden="true" />
    </Button>
  )
}
