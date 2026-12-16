import type { ReactNode } from 'react'

import { ArrowLeftIcon } from '@/components/design-icons'
import { Button } from '@/components/ui/button'
import { Link } from '@/lib/project-router'

import { activityPath } from './activity-route'

/**
 * The row above an agent inside the Overview tab (hearsay-tools/squawk#4712, frames G2 and G3 of
 * the task-page spec): `Overview` back to the list, the agent's name and its state, and an
 * optional action at the end (a supervised task's `Open task`). The browser's Back does the same
 * as `Overview`, because the agent has its own route.
 */
export function ActivityBackRow({ runId, icon, name, state, action }: {
  runId: string
  icon?: ReactNode
  name: ReactNode
  /** The agent's kind and state as words, never a hue alone: `subagent · running`. */
  state: ReactNode
  action?: ReactNode
}) {
  return (
    <div data-slot="activity-back-row" className="flex min-w-0 shrink-0 items-center gap-2 border-b border-border px-3 py-1.5">
      <Button asChild variant="ghost" size="sm" className="shrink-0">
        <Link to={activityPath(runId)} data-slot="activity-back">
          <ArrowLeftIcon size={16} aria-hidden="true" />
          Overview
        </Link>
      </Button>
      {/* In a narrow pane or on a phone the state moves under the name before the name truncates. */}
      <h2 className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-0.5 text-sm font-medium">
        <span className="flex min-w-0 max-w-full items-center gap-2">
          {icon}
          <span data-slot="activity-agent-name" className="min-w-0 truncate">{name}</span>
        </span>
        <span data-slot="activity-agent-state" className="min-w-0 max-w-full truncate font-normal text-soft-foreground">{state}</span>
      </h2>
      {action}
    </div>
  )
}
