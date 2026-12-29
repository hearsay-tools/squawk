import type { ReactNode } from 'react'
import { DisclosureButton } from '@/components/ui/disclosure'
import { DecisionDiamond } from '@/components/decision-frame'
import { defaultTabTitle, tabKindText } from '@/components/needs-you-card-selector'
import type { useSupervisorCardStack } from '@/components/supervisor-card-stack'
import type { FactRow } from './thread-facts'

export type ColumnDecision = ReturnType<typeof useSupervisorCardStack>['column']

const rowClass = 'flex min-h-tap w-full min-w-0 items-center gap-1.5 border-t border-border py-2.5 text-start text-[13px] wrap-anywhere hover:bg-muted/40 active:bg-muted focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-ring'

/** These are actions on the single open decision, not a second tablist. */
export function WaitingRows({ decision }: { decision: ColumnDecision }) {
  if (!decision.rows.length) return null
  return (
    <div data-slot="waiting-rows" className="min-w-0">
      {decision.panel ? <h3 className="pb-2 font-mono text-xs font-semibold tracking-wide text-muted-foreground uppercase">After this</h3> : null}
      {decision.rows.map(tab => (
        <DisclosureButton open={false} className={rowClass} key={tab.id} data-card-row={tab.id} onClick={() => decision.select(tab)}>
          <DecisionDiamond />
          <span className="min-w-0 flex-1 font-medium">{tab.kind === 'todo' ? tabKindText(tab) : decision.resolveTitle(tab) ?? defaultTabTitle(tab)}</span>
          <span className="text-xs text-muted-foreground">Waiting</span>
        </DisclosureButton>
      ))}
    </div>
  )
}

export function ShortFacts({ rows, branch, onOpen }: {
  rows: FactRow[]
  branch: ReactNode
  onOpen: (key: 'workers' | 'workspace') => void
}) {
  const stage = rows.find(row => row.key === 'stage')
  const workers = rows.find(row => row.key === 'workers')
  const task = [stage?.stage, workers && 'text' in workers && workers.text, stage?.time].filter(Boolean).join(' · ')
  const label = 'w-[70px] shrink-0 font-mono text-xs font-semibold tracking-wide uppercase'
  return <div data-slot="decision-facts" className="text-muted-foreground">
    <DisclosureButton open={false} className={rowClass} onClick={() => onOpen('workers')}>
      <span className={label}>Task</span><span>{task || 'Show facts'}</span>
    </DisclosureButton>
    {branch ? <DisclosureButton open={false} className={rowClass} onClick={() => onOpen('workspace')}>
      <span className={label}>Branch</span><span>{branch}</span>
    </DisclosureButton> : null}
  </div>
}
