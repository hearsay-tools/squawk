import type * as React from 'react'

import { cn } from '@/lib/utils'

/**
 * Shared interactive pill button for inline tablists and stepped selectors — extracted from
 * `DesktopStepPills` so the Supervisor Card dock strip and `AskCard` question steps share one
 * control (`.ai/specs/2026-12-09-supervisor-card-views.md` §3).
 *
 * Rule:
 * - Use `PillTab` for a row of clickable pills that switch one visible panel or step in place.
 * - Keep the pill surface neutral in every state; mark the active pill with the accent border and
 *   soft tint (`border-accent-strong bg-accent-strong/15 text-foreground`).
 * - Carry status or blocking urgency through a leading `StatusDot` (never a colored pill fill).
 * - Keep touch hit areas at least `min-h-tap` on coarse/narrow viewports (`min-h-8` on desktop),
 *   with a visible `:focus-visible` outline and `:active` press feedback.
 * - For static, non-interactive status chips, use `Pill` (`@/components/pill`) instead.
 */
export interface PillTabProps extends React.ComponentProps<'button'> {
  /** Whether this pill's panel or step is currently active. */
  active?: boolean | undefined
  /** Inactive surface style: `default` (transparent), `filled` (card fill), or `dashed` (optional step). */
  surface?: 'default' | 'filled' | 'dashed' | undefined
}

export function PillTab({
  active = false,
  surface = 'default',
  className,
  type = 'button',
  ...props
}: PillTabProps) {
  return (
    <button
      type={type}
      data-slot="pill-tab"
      data-active={active ? 'true' : undefined}
      className={cn(
        'inline-flex min-h-8 shrink-0 items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs font-medium whitespace-nowrap transition-[background-color,border-color,color,filter] focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring enabled:active:brightness-90 touch:min-h-tap',
        active
          ? 'border-accent-strong bg-accent-strong/15 text-foreground'
          : surface === 'filled'
            ? 'border-border bg-card text-foreground pointer-hover:border-accent-strong/50'
            : surface === 'dashed'
              ? 'border-dashed border-border bg-transparent text-muted-foreground pointer-hover:text-foreground'
              : 'border-border bg-transparent text-muted-foreground pointer-hover:text-foreground',
        className,
      )}
      {...props}
    />
  )
}
