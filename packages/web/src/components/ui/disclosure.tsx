import type * as React from 'react'
import { Collapsible as CollapsiblePrimitive } from 'radix-ui'

import { ChevronRightIcon } from '@/components/design-icons'
import { cn } from '@/lib/utils'

/*
 * The one way to fold and unfold content in the cockpit.
 *
 * - One icon: a right-pointing chevron, 14 px, muted ink, full ink while the trigger is hovered.
 * - One place: the trigger's first child, before any icon, dot or chip. Never at the right
 *   edge, never after the label.
 * - One motion: folded it points right; open it turns 90° to point down. It moves only under
 *   `motion-safe`. Never an icon swap.
 * - One target: the whole row is the trigger. Row actions (Archive all, Open) sit outside it.
 *   No icon-only fold buttons.
 * - The trigger always carries `aria-expanded`.
 *
 * Pick the trigger by who owns the open state:
 * - `Disclosure` + `DisclosureTrigger` + `DisclosureContent`: Radix owns it (or `open`/`onOpenChange`).
 * - `DisclosureButton`: the caller owns it and passes `open` (and `controls` for `aria-controls`).
 * - `DisclosureSummary`: a native `<details>` owns it.
 *
 * Each trigger draws the chevron itself, so no caller draws its own fold icon (`cez/disclosure-chevron`).
 * Text toggles that lengthen a list ("Show all 12", "Show fewer") are not folds and stay text.
 */

/** The fold chevron. It reads the open state from its trigger: `aria-expanded`, or `[open]` on a `<details>`. */
function DisclosureChevron() {
  return (
    <ChevronRightIcon
      aria-hidden="true"
      data-slot="disclosure-chevron"
      className={cn(
        'size-3.5 shrink-0 text-muted-foreground motion-safe:transition-transform motion-safe:duration-(--app-duration-1)',
        '[[aria-expanded=true]>&]:rotate-90 [details[open]>summary>&]:rotate-90 [:hover>&]:text-foreground',
      )}
    />
  )
}

const TRIGGER_LAYOUT = 'flex items-center gap-2 text-left'

const Disclosure = CollapsiblePrimitive.Root

/** The Radix fold trigger: the chevron, then the row. */
function DisclosureTrigger({
  className,
  children,
  ...props
}: Omit<React.ComponentProps<typeof CollapsiblePrimitive.Trigger>, 'asChild'>) {
  return (
    <CollapsiblePrimitive.Trigger data-slot="disclosure-trigger" className={cn(TRIGGER_LAYOUT, className)} {...props}>
      <DisclosureChevron />
      {children}
    </CollapsiblePrimitive.Trigger>
  )
}

function DisclosureContent(props: React.ComponentProps<typeof CollapsiblePrimitive.Content>) {
  return <CollapsiblePrimitive.Content data-slot="disclosure-content" {...props} />
}

/** A fold trigger whose open state the caller owns. */
function DisclosureButton({
  open,
  controls,
  className,
  children,
  ...props
}: Omit<React.ComponentProps<'button'>, 'aria-expanded' | 'aria-controls' | 'type'> & {
  open: boolean
  /** The id of the region this button shows and hides. */
  controls?: string | undefined
}) {
  return (
    <button
      type="button"
      data-slot="disclosure-trigger"
      aria-expanded={open}
      aria-controls={controls}
      className={cn(TRIGGER_LAYOUT, className)}
      {...props}
    >
      <DisclosureChevron />
      {children}
    </button>
  )
}

/** The `<summary>` of a native `<details>`: the chevron replaces the browser's marker. */
function DisclosureSummary({ className, children, ...props }: React.ComponentProps<'summary'>) {
  return (
    <summary
      data-slot="disclosure-trigger"
      className={cn(TRIGGER_LAYOUT, 'cursor-pointer list-none [&::-webkit-details-marker]:hidden', className)}
      {...props}
    >
      <DisclosureChevron />
      {children}
    </summary>
  )
}

export { Disclosure, DisclosureButton, DisclosureContent, DisclosureSummary, DisclosureTrigger }
