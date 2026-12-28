import { useMemo, useRef, useState } from 'react'
import { MoreHorizontalIcon } from 'lucide-react'
import { canBeUnread, isSweepable } from '@open-mercato/cezar-api-client/contract/run-predicates'
import { guardSwipeStart, RunRowSwipeFrame } from '@/components/run-row-actions'
import { keepFocusAfterRemoval } from '@/components/sidebar-archive'
import { TaskListItems } from '@/components/task-list-items'
import { TaskRowLink } from '@/components/task-row-link'
import { Button } from '@/components/ui/button'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { useSwipeToArchive } from '@/components/use-swipe-to-archive'
import type { TaskRowModel } from '@/lib/task-model'
import { cn } from '@/lib/utils'
import type { FinishedSource, TaskRowActions } from '../finished-source'
import { hostIsOffline, readResults } from './hangar-model'
import { ResultLine } from './result-facts'

/** Capture both neighbours before an optimistic write can remove the row. The same guard as
 *  the sidebar leaves focus alone if the user moved it elsewhere while the write ran. */
function afterChoice(button: HTMLButtonElement | null) {
  const section = button?.closest('[data-slot="hangar-read"]')
  const row = button?.closest('[data-slot="hangar-read-row"]') ?? null
  const key = row?.closest<HTMLElement>('[data-task-item]')?.dataset.taskItem
  const returned = () => [...section?.querySelectorAll<HTMLElement>('[data-task-item]') ?? []]
    .find(item => item.dataset.taskItem === key)?.querySelector<HTMLButtonElement>('[data-task-control="menu"]') ?? null
  return keepFocusAfterRemoval(row, current => {
    const links = [...section?.querySelectorAll('[data-slot="hangar-read-row"] a') ?? []]
    const index = links.findIndex(link => current.contains(link))
    return links[index + 1] ?? links[index - 1] ?? null
  }, section?.querySelector('[data-slot="hangar-view-link"]') ?? null, returned)
}

/** A pending write blocks only this row. Its trigger stays focusable when the menu closes. */
function useRowWrite() {
  const [busy, setBusy] = useState(false)
  const write = async (send: () => unknown) => {
    if (busy) return false
    setBusy(true)
    try {
      return await send()
    } finally {
      setBusy(false)
    }
  }
  return { busy, write }
}

function ResultMenu({ row, actions, pending }: { row: TaskRowModel; actions: TaskRowActions; pending: ReturnType<typeof useRowWrite> }) {
  const { togglePin, setRead, archive } = actions
  const { busy, write } = pending
  const button = useRef<HTMLButtonElement>(null)
  const [open, setOpen] = useState(false)
  const remove = (send: () => unknown) => {
    const restore = afterChoice(button.current)
    void write(send).then(outcome => restore(outcome !== false))
  }
  return <DropdownMenu open={open} onOpenChange={setOpen}>
    <DropdownMenuTrigger asChild>
      <Button ref={button} variant="ghost" size="icon" data-task-control="menu" aria-label={`Actions for ${row.title}`}
        // A touch can still become a swipe or a vertical scroll. Only a tap reaches click.
        onPointerDown={event => { if (busy || event.pointerType === 'touch') event.preventDefault() }}
        onClick={() => { if (!busy) setOpen(true) }}
        onKeyDown={event => { if (busy && ['Enter', ' ', 'ArrowDown'].includes(event.key)) event.preventDefault() }}
        disabled={hostIsOffline(row)} aria-disabled={busy || hostIsOffline(row)} aria-busy={busy} className="shrink-0 text-muted-foreground focus-visible:ring-inset forced-colors:-outline-offset-2">
        <MoreHorizontalIcon aria-hidden="true" />
      </Button>
    </DropdownMenuTrigger>
    <DropdownMenuContent align="end">
      {togglePin && <DropdownMenuItem data-task-control="pin" disabled={busy} onSelect={() => void write(() => togglePin(row, !row.pinned))}>{row.pinned ? 'Unpin' : 'Pin'}</DropdownMenuItem>}
      {setRead && canBeUnread(row.run) && <DropdownMenuItem disabled={busy} onSelect={() => remove(() => setRead(row, false))}>Mark unread</DropdownMenuItem>}
      {archive && <DropdownMenuItem disabled={busy || !isSweepable(row.run)} onSelect={() => remove(() => archive(row))}>Archive</DropdownMenuItem>}
    </DropdownMenuContent>
  </DropdownMenu>
}

function ReadRow({ row, source, desktop }: { row: TaskRowModel; source: FinishedSource; desktop: boolean }) {
  const { actions, metrics, now } = source
  const offline = hostIsOffline(row)
  const swipeable = !desktop && !offline && Boolean(actions.archive) && isSweepable(row.run)
  const pending = useRowWrite()
  const archive = () => pending.write(() => actions.archive?.(row))
  const swipe = useSwipeToArchive({ id: row.key, enabled: swipeable, onArchive: archive })
  const content = <ResultLine row={row} showCost={metrics.cost} now={now} read />
  const line = 'flex min-h-tap min-w-0 flex-1 items-center gap-2 py-2.5'
  return <RunRowSwipeFrame inertReferences={!desktop} swipeable={swipeable} swipe={swipe} title={row.title} onArchive={archive}>
    <article data-slot="hangar-read-row" data-run-id={row.runId} data-project={row.projectId} data-host-id={row.hostId}
      data-host-stale={row.hostStale || undefined} data-status={row.run.status}
      {...(swipeable ? guardSwipeStart(swipe.bind) : {})}
      onDragStart={swipeable ? event => event.preventDefault() : undefined}
      style={swipe.offset ? { transform: `translateX(${swipe.offset}px)` } : undefined}
      className={cn('flex min-w-0 items-center gap-1 border-border [border-block-start-width:1px] bg-background pointer-hover:bg-muted/50',
        swipeable && 'select-none', swipeable && swipe.phase !== 'dragging' && 'motion-safe:transition-transform motion-safe:duration-200 motion-safe:ease-out')}>
      {offline ? <span className={cn(line, 'text-muted-foreground')}>{content}</span> :
        <TaskRowLink scoped={source.fixed.table.scopedLinks === true} fullPage={row.fullPageNav} to={row.href} title={row.title}
          data-task-control="title" className={cn(line, 'active:bg-muted focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring')}>{content}</TaskRowLink>}
      <ResultMenu row={row} actions={actions} pending={pending} />
    </article>
  </RunRowSwipeFrame>
}

/** A single virtual list preserves order, stable focus keys and one scroll owner across hosts. */
export function ReadResults({ source, desktop }: { source: FinishedSource; desktop: boolean }) {
  const rows = useMemo(() => readResults(source.rows), [source.rows])
  return <TaskListItems items={rows} itemKey={row => row.key} itemSize={60}>
    {(row, index) => <>
      {row.hostId !== undefined && rows[index - 1]?.hostId === undefined && <h3 className="py-2 text-sm font-semibold">On other hosts</h3>}
      <ReadRow row={row} source={source} desktop={desktop} />
    </>}
  </TaskListItems>
}
