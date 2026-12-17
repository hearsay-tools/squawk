import { defined } from '@open-mercato/cezar-api-client/contract/defined'
import type { ReactNode } from 'react'

import { Link } from '@/lib/project-router'

import { cn } from '@/lib/utils'

/** One underline tab (mockup `.tab`) — the segment grammar the run header's
 *  Session | Changes | Files row uses, extracted (R5 1.7) so the repo view's
 *  Changes | Commits | Branches row is the same component rather than a fork.
 *  A real `<Link>` on purpose: every segment is a URL (spec §"Routing"). */
export function TabLink({
  to,
  active = false,
  onClick,
  count,
  label,
  replace,
  slot,
  className,
  children,
}: {
  to: string
  active?: boolean
  /** Fires alongside the navigation (e.g. persisting the choice, #417) — it does not
   *  intercept it; `<Link>` still navigates unless the handler itself prevents it. */
  onClick?: () => void
  /** A quiet trailing tally ("Changes 12", "Preview :5173"). Omitted, not zeroed, when the caller has none. */
  count?: number | string | undefined
  /** The accessible name, where the visible parts do not read as one (the Preview tab). */
  label?: string | undefined
  /** Swap the current history entry instead of pushing one. */
  replace?: boolean | undefined
  slot?: string | undefined
  className?: string | undefined
  children: ReactNode
}) {
  return (
    <Link
      to={to}
      {...defined({ replace })}
      data-slot={slot}
      aria-label={label}
      aria-current={active ? 'page' : undefined}
      onClick={onClick}
      className={cn(
        '-mb-px flex h-8 items-center rounded-t-md border-b-2 px-3 text-[13px] font-medium',
        active
          ? 'border-foreground font-semibold text-foreground'
          : 'border-transparent text-muted-foreground hover:bg-muted hover:text-foreground',
        className,
      )}
    >
      {children}
      {count !== undefined ? (
        <span data-slot="tab-count" className="ml-1.5 text-xs font-normal text-soft-foreground">{count}</span>
      ) : null}
    </Link>
  )
}
