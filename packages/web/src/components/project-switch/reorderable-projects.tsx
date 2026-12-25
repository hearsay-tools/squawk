import { GripVerticalIcon } from 'lucide-react'
import * as React from 'react'

import type { ProjectListEntry } from '@open-mercato/cezar-api-client'
import { cn } from '@/lib/utils'

const SortableProjects = React.lazy(() => import('./sortable-projects'))

/** What a row needs from the list's `useSortable` call. Absent when the list cannot reorder. */
export type ProjectSort = {
  setNodeRef: (element: HTMLElement | null) => void
  setActivatorNodeRef: (element: HTMLElement | null) => void
  style: React.CSSProperties
  /** Pointer and keyboard listeners, on the row wrapper: pointerdown from anywhere in the row
   *  bubbles up to it, and dnd-kit only lifts on a key when the target is the activator. */
  listeners: Record<string, unknown> | undefined
  /** dnd-kit's aria attributes, for the activator. */
  attributes: Record<string, unknown>
  isDragging: boolean
  position: number
  total: number
}

/** The lifted row, faded in place and above its neighbours (no overlay copy: the row moves). */
export function dragClass(sort: ProjectSort | undefined) {
  // No iOS link callout on a sortable row: a long press there lifts the project instead.
  if (sort === undefined) return undefined
  return sort.isDragging ? 'relative z-10 opacity-40 [-webkit-touch-callout:none]' : '[-webkit-touch-callout:none]'
}

/**
 * A row's reorder handle: a real `<button>` carrying dnd-kit's attributes, which is what makes
 * Space-lift / arrows-move / Space-drop work without a pointer. A SIBLING of the row's link, never
 * a child: a button inside a link is invalid. Positioned over the row's right edge so the row's
 * hover fill runs under it.
 *
 * Ink only on hover or focus where hovering exists, so a list of projects does not read as a list
 * of grab handles; always visible under `(hover: none)`, where neither will ever happen.
 */
export function ProjectGrip({ name, sort, slot }: { name: string; sort: ProjectSort; slot: string }) {
  return (
    <button
      type="button"
      ref={sort.setActivatorNodeRef}
      data-slot={slot}
      {...sort.attributes}
      aria-label={`Reorder ${name}, position ${sort.position} of ${sort.total}`}
      className={cn(
        'absolute top-1/2 right-0.5 flex h-10 w-5 -translate-y-1/2 cursor-grab touch-none items-center justify-center rounded text-soft-foreground opacity-0 outline-none transition-opacity hover:text-foreground motion-reduce:transition-none',
        'focus-visible:opacity-100 focus-visible:ring-[3px] focus-visible:ring-ring/50',
        'group-hover/row:opacity-100 group-focus-within/row:opacity-100 [@media(hover:none)]:opacity-100',
      )}
    >
      <GripVerticalIcon aria-hidden="true" className="size-3.5" />
    </button>
  )
}

/** Capture focus before React removes the static rows during the sortable handover. */
function StaticProjects({ children, rememberFocus, restoreFocus }: {
  children: React.ReactNode; rememberFocus: () => void; restoreFocus: () => void
}) {
  React.useLayoutEffect(() => {
    restoreFocus()
    return rememberFocus
  }, [rememberFocus, restoreFocus])
  return <>{children}</>
}

/**
 * The open server's projects in their order, reordered by drag or from the keyboard. Without
 * `onReorder`, with one project and until the drag code loads, the same rows are plain. A row sets
 * `data-project-id`, so a focused link keeps focus when the sortable rows replace the plain ones.
 */
export function ReorderableProjects({ projects, onReorder, renderProject, list }: {
  /** Stable while the order does not change: a new array drops the order a drop just chose. */
  projects: readonly ProjectListEntry[]
  onReorder: ((ids: readonly string[]) => void) | undefined
  renderProject: (project: ProjectListEntry, sort?: ProjectSort) => React.ReactNode
  /** The element that holds the rows. */
  list: React.RefObject<HTMLElement | null>
}) {
  const pendingFocus = React.useRef<{ link: HTMLAnchorElement; projectId: string } | null>(null)
  const rememberFocus = React.useCallback(() => {
    const link = document.activeElement
    if (!(link instanceof HTMLAnchorElement) || !list.current?.contains(link)) return
    const projectId = link.closest<HTMLElement>('[data-project-id]')?.dataset.projectId
    if (projectId) pendingFocus.current = { link, projectId }
  }, [list])
  const restoreFocus = React.useCallback(() => {
    const previous = pendingFocus.current
    pendingFocus.current = null
    if (!previous || previous.link.isConnected || document.activeElement !== document.body) return
    const rows = list.current?.querySelectorAll<HTMLElement>('[data-project-id]') ?? []
    for (const row of rows) {
      if (row.dataset.projectId === previous.projectId) {
        row.querySelector<HTMLAnchorElement>('a')?.focus({ preventScroll: true })
        break
      }
    }
  }, [list])
  const plain = (
    <StaticProjects rememberFocus={rememberFocus} restoreFocus={restoreFocus}>
      {projects.map((project) => renderProject(project))}
    </StaticProjects>
  )
  if (onReorder === undefined || projects.length < 2) return plain
  return (
    <React.Suspense fallback={plain}>
      <SortableProjects projects={projects} onReorder={onReorder} renderProject={renderProject} onReady={restoreFocus} />
    </React.Suspense>
  )
}
