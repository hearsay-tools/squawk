import * as React from 'react'
import { createPortal } from 'react-dom'
import type { RepoBase } from '@/lib/github-repo-base'
import { ReferenceChip } from '@/components/reference-chip'
import { ResolveConflictsForRun } from '@/components/reference-conflict-action'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { hostPrefixedHref } from '@/lib/host-context'
import { taskItemPath, isOwnRepoReference, referenceKey, type TaskReference } from '@/lib/tasks-table'

const HOVER_CLOSE_DELAY_MS = 220

function referenceDestination(
  projectId: string | undefined,
  runId: string,
  reference: TaskReference,
  repoBase: RepoBase | undefined,
  hostId: string | undefined,
): { to: string | undefined; fullPage: boolean } {
  if (projectId === undefined) return { to: undefined, fullPage: false }
  const localPath = taskItemPath(projectId, runId, reference, repoBase)
  if (!localPath) return { to: undefined, fullPage: false }
  return hostId !== undefined
    ? { to: hostPrefixedHref(hostId, localPath), fullPage: true }
    : { to: localPath, fullPage: false }
}

export function ReferenceOverflow({
  references,
  taskTitle,
  visibleCount,
  plain = false,
  projectId,
  hostId,
  runId,
  repoBase,
}: {
  references: readonly TaskReference[]
  taskTitle: string
  visibleCount: number
  plain?: boolean
  projectId?: string | undefined
  hostId?: string | undefined
  runId: string
  repoBase?: RepoBase | undefined
}) {
  const [open, setOpen] = React.useState(false)
  // How it was opened decides whether focus moves into the list. A CLICK should hand the keyboard
  // the links; a hover must not yank focus out of whatever the reader was doing.
  const openedByHover = React.useRef(false)
  // A mouse hovers before it presses, so by the click the list is often already open by hover.
  // Radix would toggle it shut; the press keeps it open instead and takes it over as a click-open.
  const pressOnHoverOpen = React.useRef(false)
  const content = React.useRef<HTMLDivElement>(null)
  const closeTimer = React.useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  React.useEffect(() => () => clearTimeout(closeTimer.current), [])

  // Touch has no hover: a tap fires `pointerenter` first, so without this guard the list would
  // open under the finger and then be toggled shut again by the click that follows. Excluded
  // rather than allow-listing `mouse`, so a pen (which does hover) and any device that reports
  // nothing still get the hover behaviour.
  const isHover = (event: React.PointerEvent) => event.pointerType !== 'touch'
  const cancelClose = () => clearTimeout(closeTimer.current)
  const onPointerEnter = (event: React.PointerEvent) => {
    if (!isHover(event)) return
    cancelClose()
    if (!open) openedByHover.current = true
    setOpen(true)
  }
  // On a DELAY, and the same handler on the trigger and the content: the two are separate
  // elements with a 4px gap between them, so an instant close would make the list impossible to
  // reach with the pointer.
  const onPointerLeave = (event: React.PointerEvent) => {
    if (!isHover(event)) return
    cancelClose()
    closeTimer.current = setTimeout(() => setOpen(false), HOVER_CLOSE_DELAY_MS)
  }

  const hidden = references.length - visibleCount
  const names = references.slice(visibleCount).map(reference => {
    const collision = references.some(other => other !== reference && other.kind === reference.kind && other.number === reference.number)
    const repo = collision && reference.url ? new URL(reference.url).pathname.split('/').slice(1, 3).join('/') : ''
    return `${reference.kind} #${reference.number}${repo ? ` (${repo})` : ''}`
  }).join(', ')
  if (hidden <= 0) return null
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          data-slot="reference-overflow"
          data-hidden={hidden}
          title={names}
          aria-label={`Show all ${references.length} references for ${taskTitle}`}
          onPointerEnter={onPointerEnter}
          onPointerLeave={onPointerLeave}
          // A real press — mouse, tap or keyboard — is not a hover, whatever happened before it.
          onPointerDown={(event) => {
            event.stopPropagation()
            pressOnHoverOpen.current = open && openedByHover.current
            openedByHover.current = false
          }}
          onClick={(event) => {
            event.stopPropagation()
            if (open && (pressOnHoverOpen.current || openedByHover.current)) {
              event.preventDefault() // skips Radix's toggle
              cancelClose()
              content.current?.focus()
            }
            pressOnHoverOpen.current = false
            openedByHover.current = false
          }}
          className="no-hover:min-h-[44px] no-hover:min-w-[44px] max-md:min-h-[44px] max-md:min-w-[44px] shrink-0 rounded-full px-1 text-xs font-medium text-soft-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring/50 focus-visible:outline-none"
        >
          +{hidden}
        </button>
      </PopoverTrigger>
      <PopoverContent
        ref={content}
        align="start"
        collisionPadding={8}
        className="w-auto min-w-40 max-h-(--radix-popover-content-available-height) overflow-y-auto overscroll-contain p-1.5"
        data-slot="reference-overflow-list"
        onClick={(event) => event.stopPropagation()}
        onPointerDown={(event) => event.stopPropagation()}
        onPointerEnter={onPointerEnter}
        onPointerLeave={onPointerLeave}
        onOpenAutoFocus={(event) => {
          event.preventDefault()
          // Start at the list, so focusing its first chip does not open a nested status card.
          if (!openedByHover.current && event.target instanceof HTMLElement) event.target.focus()
        }}
        onKeyDownCapture={(event) => {
          // Escape from a chip's portaled status card closes the reference list too.
          if (event.key !== 'Escape') return
          event.preventDefault()
          openedByHover.current = false
          setOpen(false)
        }}
        onCloseAutoFocus={(event) => {
          if (openedByHover.current) event.preventDefault()
        }}
      >
        <p className="px-1 pb-1.5 text-xs text-soft-foreground">References</p>
        <span className="flex flex-col items-start gap-1">
          {references.map((reference) => renderReferenceChip({
            reference, taskTitle, projectId, hostId, runId, repoBase, plain,
            className: 'no-hover:min-h-[44px] max-md:min-h-[44px]',
          }))}
        </span>
      </PopoverContent>
    </Popover>
  )
}


function renderReferenceChip({
  reference, taskTitle, projectId, hostId, runId, repoBase, plain, inert = false, className,
}: {
  reference: TaskReference; taskTitle: string; projectId?: string | undefined; hostId?: string | undefined;
  runId: string; repoBase?: RepoBase | undefined; plain: boolean; inert?: boolean; className: string;
}) {
  const dest = referenceDestination(projectId, runId, reference, repoBase, hostId)
  return (
    <ReferenceChip
      key={referenceKey(reference)}
      reference={reference}
      taskTitle={taskTitle}
      projectId={projectId}
      hostId={hostId}
      repoBase={repoBase}
      to={dest.to}
      fullPage={dest.fullPage}
      plain={plain}
      inert={inert}
      className={className}
      conflictAction={projectId && isOwnRepoReference(reference, repoBase) ? <ResolveConflictsForRun projectId={projectId} hostId={hostId} runId={runId} prNumber={reference.number} /> : undefined}
    />
  )
}

const OVERFLOW_CACHE_DRIFT_PX = 0.5
const EXPAND_SLACK_PX = 1

function overflowWidthKey(inertInline: boolean, hidden: number): string {
  return `${inertInline ? 1 : 0}:${hidden}`
}

function measureTrailingWidth(element: HTMLElement): number {
  let trailing = 0
  for (let sibling = element.nextElementSibling; sibling; sibling = sibling.nextElementSibling) {
    if (sibling.getAttribute('data-slot') === 'task-row-age' ||
      (sibling.getAttribute('aria-hidden') === 'true' && sibling.nextElementSibling?.getAttribute('data-slot') === 'task-row-age')) continue
    const style = getComputedStyle(sibling)
    trailing += sibling.getBoundingClientRect().width + (parseFloat(style.marginLeft) || 0) + (parseFloat(style.marginRight) || 0)
  }
  return trailing
}

function recordOverflowWidth({
  overflowContainer,
  element,
  inertInline,
  cache,
}: {
  overflowContainer: HTMLElement | null | undefined
  element: HTMLElement
  inertInline: boolean
  cache: Map<string, number>
}): { measured: number; fallback: number } {
  const portaled = overflowContainer !== undefined
  const host = portaled ? overflowContainer : element
  const button = host?.querySelector<HTMLElement>('[data-slot="reference-overflow"]') ?? null
  const measured = (portaled ? overflowContainer?.getBoundingClientRect().width : button?.getBoundingClientRect().width) ?? 0
  const currentHidden = button ? Number(button.dataset.hidden) : 0
  if (currentHidden > 0 && measured > 0) {
    const key = overflowWidthKey(inertInline, currentHidden)
    const previous = cache.get(key)
    // Font loading or density switches change every overflow label's width; drop stale entries.
    if (previous !== undefined && Math.abs(previous - measured) > OVERFLOW_CACHE_DRIFT_PX) cache.clear()
    cache.set(key, measured)
  }
  return { measured, fallback: measured || (inertInline ? 44 : 26) }
}

function fitReferenceCount({
  references,
  maxVisible,
  chipWidths,
  overflowWidths,
  inertInline,
  portaled,
  totalAvailable,
  fallbackOverflow,
  currentVisible,
}: {
  references: readonly TaskReference[]
  maxVisible: number
  chipWidths: ReadonlyMap<string, number>
  overflowWidths: ReadonlyMap<string, number>
  inertInline: boolean
  portaled: boolean
  totalAvailable: number
  fallbackOverflow: number
  currentVisible: number
}): number {
  let count = Math.min(maxVisible, references.length)
  // Cached chip and per-count overflow widths survive hiding a chip so thresholds cannot oscillate
  // when a larger hidden count renders narrower digits (for example `+11` vs `+10`).
  while (count > 0) {
    const hidden = references.length - count
    const inlineOverflow = !portaled && hidden > 0
    const gaps = (inlineOverflow ? count : Math.max(0, count - 1)) * 4
    const overflowNeeded = hidden > 0
      ? (overflowWidths.get(overflowWidthKey(inertInline, hidden)) ?? fallbackOverflow)
      : 0
    const needed = references.slice(0, count).reduce((sum, reference) => sum + (chipWidths.get(referenceKey(reference)) ?? 48), 0)
      + gaps
      + overflowNeeded
    const slack = count > currentVisible ? EXPAND_SLACK_PX : 0
    if (needed + slack <= totalAvailable) break
    count--
  }
  return count
}

/** Both surfaces share partitioning, so hidden counts and destinations cannot diverge. */
export function ReferenceList({ references, maxVisible, taskTitle, projectId, hostId, runId, repoBase,
  plain = false, inertInline = false, fitContainer = false, overflowContainer,
}: {
  references: readonly TaskReference[]; maxVisible: number; taskTitle: string; projectId?: string | undefined;
  hostId?: string | undefined; runId: string; repoBase?: RepoBase | undefined; plain?: boolean; inertInline?: boolean; fitContainer?: boolean; overflowContainer?: HTMLElement | null;
}) {
  const container = React.useRef<HTMLSpanElement>(null)
  const [visibleCount, setVisibleCount] = React.useState(maxVisible)
  const widths = React.useRef(new Map<string, number>())
  const overflowWidths = React.useRef(new Map<string, number>())
  const signature = references.map(referenceKey).join('|')
  React.useLayoutEffect(() => {
    const element = container.current
    if (!fitContainer || !element?.parentElement) { setVisibleCount(maxVisible); return }
    const parent = element.parentElement
    let live = true
    const measure = () => {
      if (!live) return
      const children = [...element.querySelectorAll<HTMLElement>(':scope > [data-slot="pr-chip"], :scope > [data-slot="issue-chip"]')]
      children.forEach((child, index) => {
        const width = child.getBoundingClientRect().width
        if (width) widths.current.set(referenceKey(references[index]!), width)
      })
      const rect = parent.getBoundingClientRect()
      if (!rect.width) return // jsdom or a hidden section
      // The age policy measures the preferred inline content even after fitting hides chips.
      // Otherwise collapsing references makes the age return and steal their space again.
      const preferred = Math.min(maxVisible, references.length)
      element.dataset.referenceWidth = String(references.slice(0, preferred).reduce((sum, reference) =>
        sum + (widths.current.get(referenceKey(reference)) ?? 48), 0) + Math.max(0, preferred - 1) * 4)
      // Overflow rendered into a row's protected sibling already reserves its own width.
      // Keep trailing tokens out of the inline budget. Age and its separator drop first.
      const available = rect.right - element.getBoundingClientRect().left - measureTrailingWidth(element)
      const portaled = overflowContainer !== undefined
      const { measured, fallback } = recordOverflowWidth({
        overflowContainer,
        element,
        inertInline,
        cache: overflowWidths.current,
      })
      // Add the portaled overflow's current width back to recover the invariant row budget, then
      // charge each candidate count its own overflow width.
      const totalAvailable = available + (portaled ? measured : 0)
      setVisibleCount(fitReferenceCount({
        references,
        maxVisible,
        chipWidths: widths.current,
        overflowWidths: overflowWidths.current,
        inertInline,
        portaled,
        totalAvailable,
        fallbackOverflow: fallback,
        currentVisible: children.length,
      }))
    }
    measure()
    if (document.fonts && document.fonts.status !== 'loaded') {
      void document.fonts.ready.then(() => {
        if (!live) return
        overflowWidths.current.clear()
        measure()
      })
    }
    if (typeof ResizeObserver === 'undefined') return () => { live = false }
    const observer = new ResizeObserver(measure)
    observer.observe(parent)
    observer.observe(element)
    if (overflowContainer) observer.observe(overflowContainer)
    return () => {
      live = false
      observer.disconnect()
    }
  }, [fitContainer, maxVisible, signature, inertInline, references, overflowContainer])
  const count = Math.min(visibleCount, maxVisible, references.length)
  const overflow = <ReferenceOverflow references={references} visibleCount={count} taskTitle={taskTitle} projectId={projectId}
    hostId={hostId} runId={runId} repoBase={repoBase} plain={plain} />
  return <span ref={container} data-slot="reference-list" className="inline-flex max-w-full flex-nowrap items-center gap-1 align-middle">
      {references.slice(0, count).map((reference) => renderReferenceChip({
        reference, taskTitle, projectId, hostId, runId, repoBase, plain, inert: inertInline, className: 'shrink-0',
      }))}
      {overflowContainer === undefined ? overflow : overflowContainer ? createPortal(overflow, overflowContainer) : null}
    </span>
}
