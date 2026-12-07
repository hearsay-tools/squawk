import * as React from 'react'

import { Count } from '@/components/data-primitives'
import { ChevronDownIcon, ChevronRightIcon } from '@/components/design-icons'
import { StatusDot } from '@/components/status-dot'
import type { AttentionTone } from '@/lib/attention'
import type { BucketLabel } from '@/lib/task-groups'
import { cn } from '@/lib/utils'

/** True below a section card, where the section is the frame. */
const InSectionCard = React.createContext(false)

/** The section name's ink. The heading is the one place where text, not only the dot, is tinted. */
const SECTION_INK: Record<BucketLabel, string> = {
  'Needs you': 'text-semantic-amber',
  Working: 'text-semantic-violet',
  Finished: 'text-semantic-green',
  Archived: 'text-foreground',
}

/**
 * A task list's own card frame. Inside a section card the section is the frame, so the list
 * draws none.
 */
export function TaskListFrame({ className, ...props }: React.HTMLAttributes<HTMLDivElement>) {
  const framed = !React.useContext(InSectionCard)
  return <div className={cn(framed && 'rounded-lg border border-card-edge bg-card shadow-card', className)} {...props} />
}

/**
 * The status section card: how the sidebar task list and the Tasks pages draw Needs you, Working,
 * Finished and Archived. One card per section: a border, a neutral strip that holds the heading,
 * then the section's rows.
 *
 * The heading reads fold arrow, status dot, section name, count. The name takes the section's
 * status ink (`SECTION_INK`); the strip stays neutral in every section. A task that waits on the
 * user tints its row, never the strip; when it is the open task, its fill is the selected fill in
 * that amber. The dot reports the section's tone, so on Finished it alone turns red when a member
 * failed.
 *
 * A row spans the card from edge to edge and is square, so its hover, selected and waiting fills
 * meet the strip and the card's border. The card's own corners round the last row.
 */
export function TaskSectionCard({
  as: Tag = 'section',
  className,
  ...props
}: { as?: 'section' | 'div' } & React.HTMLAttributes<HTMLElement>) {
  return (
    <InSectionCard.Provider value>
      <Tag className={cn('overflow-hidden rounded-lg border border-card-edge bg-card shadow-card', className)} {...props} />
    </InSectionCard.Provider>
  )
}

/** The strip at the top of the card: the heading, then any section action beside it. */
export function TaskSectionStrip({
  open,
  className,
  ...props
}: { /** An open section draws a rule between the strip and its rows. */ open: boolean } & React.HTMLAttributes<HTMLDivElement>) {
  return <div data-slot="section-card-strip" className={cn('flex items-center gap-2 bg-muted', open && 'border-b border-border', className)} {...props} />
}

/**
 * The section's heading. With `toggle` it is the fold control; without, a plain label.
 * `countShown` is false where the caller shows the number beside the heading instead.
 */
export function TaskSectionHeading({
  id,
  label,
  count,
  countShown = true,
  tone,
  toggle,
  unread = false,
  className,
}: {
  id: string
  label: BucketLabel
  count: number
  countShown?: boolean
  tone: AttentionTone
  toggle?: {
    slot: string
    collapsed: boolean
    controls: string
    onToggle: () => void
    className?: string | undefined
  } | undefined
  className?: string | undefined
  /** A folded section that hides an unread task: draws the unread mark and names it on the toggle. */
  unread?: boolean
}) {
  const failed = tone === 'danger'
  const content = (
    <>
      {/* The dot repeats the name in colour, so it is named only for the one fact the name lacks. */}
      {failed
        ? <StatusDot tone={tone} role="img" aria-label="contains failed tasks" title="Contains failed tasks" />
        : <StatusDot tone={tone} aria-hidden="true" />}
      <span className={SECTION_INK[label]}>{label}</span>
      {countShown ? <>{' '}<Count value={count} variant="badge" className="bg-foreground/[0.11]" /></> : null}
      {unread ? <span role="img" aria-label="unread" title="Unread tasks" className="size-[5px] shrink-0 rounded-full bg-accent-text" /> : null}
    </>
  )
  if (!toggle) {
    return <h2 id={id} className={cn('flex min-w-0 items-center gap-2 text-[13px] font-semibold', className)}>{content}</h2>
  }
  const Disclosure = toggle.collapsed ? ChevronRightIcon : ChevronDownIcon
  return (
    <h2 id={id} className={cn('min-w-0 text-[13px] font-semibold', className)}>
      <button
        type="button"
        data-slot={toggle.slot}
        aria-expanded={!toggle.collapsed}
        aria-controls={toggle.controls}
        // `Finished 3`, plus the facts only the marks carry. The name replaces the marks' own names.
        aria-label={`${label} ${count}${failed ? ', contains failed tasks' : ''}${unread ? ', unread tasks' : ''}`}
        onClick={toggle.onToggle}
        className={cn('flex w-full items-center gap-2 text-left focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-link-foreground', toggle.className)}
      >
        <Disclosure className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
        {content}
      </button>
    </h2>
  )
}
