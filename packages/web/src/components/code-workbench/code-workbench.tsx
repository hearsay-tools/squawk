import { useEffect, useRef, useState, type CSSProperties, type KeyboardEvent, type PointerEvent, type ReactNode, type Ref } from 'react'

import {
  clampWorkbenchTreeWidth,
  DEFAULT_WORKBENCH_TREE_WIDTH,
  maxWorkbenchTreeWidth,
  MIN_WORKBENCH_TREE_WIDTH,
  readStoredWorkbenchTreeWidth,
  WORKBENCH_TREE_STEP,
  writeStoredWorkbenchTreeWidth,
} from '@/lib/workbench-split'
import { cn } from '@/lib/utils'

/**
 * The one layout every code view uses (hearsay-tools/squawk#4378): a tree pane, a divider, and
 * the detail beside it. From `md` up the divider resizes the tree; the width is one browser-local
 * preference shared by every workbench, held under half the workbench. Below `md` the tree stacks
 * above the detail and the divider is not rendered.
 *
 * The detail is `children`, placed directly in the row, so it keeps its own flex classes.
 */
export function CodeWorkbench({
  tree,
  treeSlot,
  treeClassName,
  treeRef,
  className,
  children,
}: {
  tree: ReactNode
  /** The pane's `data-slot`, which tests and the views' own CSS select it by. */
  treeSlot: string
  treeClassName?: string
  treeRef?: Ref<HTMLElement>
  className?: string
  children: ReactNode
}) {
  const workbench = useRef<HTMLDivElement>(null)
  const max = maxWorkbenchTreeWidth(useElementWidth(workbench))
  const [stored, setStored] = useState(readStoredWorkbenchTreeWidth)
  const width = clampWorkbenchTreeWidth(stored, max)
  const resize = (next: number) => {
    const value = clampWorkbenchTreeWidth(next, max)
    setStored(value)
    writeStoredWorkbenchTreeWidth(value)
  }

  return (
    <div
      ref={workbench}
      data-slot="code-workbench"
      className={cn('flex min-h-0 flex-1 flex-col items-stretch gap-4 md:flex-row md:items-start md:gap-0', className)}
      style={{ '--workbench-tree': `${width}px` } as CSSProperties}
    >
      <aside ref={treeRef} data-slot={treeSlot} className={cn('w-full shrink-0', treeClassName, 'md:w-(--workbench-tree)')}>
        {tree}
      </aside>
      <WorkbenchDivider width={width} max={max} onResize={resize} />
      {children}
    </div>
  )
}

/** The workbench's own width, for the half-width ceiling. 0 until measured. */
function useElementWidth(element: { current: HTMLElement | null }): number {
  const [width, setWidth] = useState(0)
  useEffect(() => {
    const node = element.current
    if (!node || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(([entry]) => setWidth(entry?.contentRect.width ?? 0))
    observer.observe(node)
    return () => observer.disconnect()
  }, [element])
  return width
}

/** A focusable vertical separator: drag, ←/→, Home/End, and Enter or a double-click to reset. */
function WorkbenchDivider({ width, max, onResize }: { width: number; max: number; onResize: (width: number) => void }) {
  // One drag per pointer: a second finger neither starts another drag nor moves or ends this one.
  const origin = useRef<{ pointerId: number; x: number; width: number } | null>(null)
  const [dragging, setDragging] = useState(false)

  const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || origin.current) return
    origin.current = { pointerId: event.pointerId, x: event.clientX, width }
    event.currentTarget.setPointerCapture?.(event.pointerId)
    // No text selection while dragging, but keep the keyboard on the handle afterwards.
    event.preventDefault()
    event.currentTarget.focus()
    setDragging(true)
  }
  const onPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    const start = origin.current
    if (start?.pointerId === event.pointerId) onResize(start.width + (event.clientX - start.x))
  }
  const endDrag = (event: PointerEvent<HTMLDivElement>) => {
    if (origin.current?.pointerId !== event.pointerId) return
    origin.current = null
    setDragging(false)
    if (event.currentTarget.hasPointerCapture?.(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId)
  }
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const next =
      event.key === 'ArrowLeft' ? width - WORKBENCH_TREE_STEP
        : event.key === 'ArrowRight' ? width + WORKBENCH_TREE_STEP
          : event.key === 'Home' ? MIN_WORKBENCH_TREE_WIDTH
            : event.key === 'End' ? max
              : event.key === 'Enter' ? DEFAULT_WORKBENCH_TREE_WIDTH
                : null
    if (next === null || !Number.isFinite(next)) return
    event.preventDefault()
    onResize(next)
  }

  return (
    <div
      data-slot="workbench-divider"
      data-dragging={dragging ? '' : undefined}
      role="separator"
      aria-orientation="vertical"
      aria-label="Resize the file tree"
      aria-valuenow={width}
      aria-valuemin={MIN_WORKBENCH_TREE_WIDTH}
      {...(Number.isFinite(max) ? { 'aria-valuemax': max } : {})}
      tabIndex={0}
      title="Drag to resize the file tree. Double-click to reset."
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={endDrag}
      onPointerCancel={endDrag}
      onKeyDown={onKeyDown}
      onDoubleClick={() => onResize(DEFAULT_WORKBENCH_TREE_WIDTH)}
      // A 20px strip in place of the old gap; on a touch screen it reserves the 44px target
      // (styles/accessibility.css). `touch-none` stops a touch drag from panning the page.
      className="group relative hidden w-5 shrink-0 cursor-col-resize touch-none self-stretch rounded-sm outline-none focus-visible:ring-2 focus-visible:ring-ring/50 any-pointer-coarse:w-tap md:block"
    >
      <span
        aria-hidden="true"
        className="absolute inset-y-0 left-1/2 w-px -translate-x-1/2 bg-transparent motion-safe:transition-colors group-hover:bg-border group-focus-visible:bg-ring group-data-dragging:bg-ring"
      />
      <span
        aria-hidden="true"
        className="sticky top-[calc(var(--diff-sticky-top,0px)+2rem)] mx-auto mt-8 block h-8 w-1 rounded-full bg-border motion-safe:transition-colors group-hover:bg-muted-foreground group-data-dragging:bg-ring"
      />
    </div>
  )
}
