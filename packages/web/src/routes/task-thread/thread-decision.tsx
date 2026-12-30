import { useLayoutEffect, useRef, type ReactNode } from 'react'
import { ChevronRightIcon } from '@/components/design-icons'
import { DecisionDiamond } from '@/components/decision-frame'
import { defaultTabTitle, tabKindText } from '@/components/needs-you-card-selector'
import type { useSupervisorCardStack } from '@/components/supervisor-card-stack'
import type { DockTab } from '@/lib/card-dock-state'
import { TASK_STAGES } from '@/lib/task-stages'
import { THREAD_FACTS_ID } from './preview/thread-right'
import type { FactRow } from './thread-facts'

export type ColumnDecision = ReturnType<typeof useSupervisorCardStack>['column']

type Destination = 'workers' | 'workspace' | 'frame' | { row: string }

function focusTarget(root: HTMLElement, destination: Destination) {
  if (typeof destination === 'object') {
    return [...root.querySelectorAll<HTMLElement>('[data-card-row]')].find(row => row.dataset.cardRow === destination.row)
  }
  if (destination === 'frame') return root.querySelector<HTMLElement>('[data-slot="decision-frame"]')
  return root.querySelector<HTMLElement>(`[data-slot="run-activity-${destination}"] > button`)
    ?? root.querySelector<HTMLElement>('[data-slot="task-stage"], [data-slot="run-activity-usage"] > button')
}

/** Only an explicit row or Fold action transfers focus. An arrival or settlement does not. */
export function useColumnActions(tab: DockTab | undefined, click: (tab: DockTab) => void) {
  const next = useRef<Destination | null>(null)
  useLayoutEffect(() => {
    const destination = next.current
    next.current = null
    if (!destination) return
    const column = document.getElementById(THREAD_FACTS_ID)
    if (column) focusTarget(column, destination)?.focus()
  })
  const select = (item: DockTab) => {
    next.current = 'frame'
    click(item)
  }
  const fold = tab ? (fact?: 'workers' | 'workspace') => {
    next.current = fact ?? { row: tab.id }
    click(tab)
  } : undefined
  return { select, fold }
}

const rowClass = 'flex min-h-tap w-full min-w-0 items-center gap-1.5 border-t border-border py-2.5 text-start text-[13px] wrap-anywhere hover:bg-muted/40 active:bg-muted focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-ring'

function DecisionRow({ children, onClick, id, slot }: {
  children: ReactNode
  onClick: () => void
  id?: string
  slot?: 'decision-task-row' | 'decision-branch-row'
}) {
  return <button type="button" className={rowClass} data-slot={slot} data-card-row={id} onClick={onClick}>
    <ChevronRightIcon aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground [:hover>&]:text-foreground" />
    {children}
  </button>
}

/** These are actions on the single open decision, not a second tablist. */
export function WaitingRows({ decision }: { decision: ColumnDecision }) {
  if (!decision.rows.length) return null
  return (
    <div data-slot="waiting-rows" className="min-w-0">
      {decision.panel ? <h3 className="pb-2 font-mono text-xs font-semibold tracking-wide text-muted-foreground uppercase">After this</h3> : null}
      {decision.rows.map(tab => (
        <DecisionRow key={tab.id} id={tab.id} onClick={() => decision.select(tab)}>
          <DecisionDiamond />
          <span className="min-w-0 flex-1 font-medium">{tab.kind === 'todo' ? tabKindText(tab) : decision.resolveTitle(tab) ?? defaultTabTitle(tab)}</span>
          <span className="text-xs text-muted-foreground">Waiting</span>
        </DecisionRow>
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
  const stageLabel = TASK_STAGES.find(item => item.stage === stage?.stage)?.label
  const workers = rows.find(row => row.key === 'workers')
  const task = [stageLabel, workers && 'text' in workers && workers.text, stage?.time].filter(Boolean).join(' · ')
  const label = 'w-[70px] shrink-0 font-mono text-xs font-semibold tracking-wide uppercase'
  return <div data-slot="decision-facts" className="text-muted-foreground">
    <DecisionRow slot="decision-task-row" onClick={() => onOpen('workers')}>
      <span className={label}>Task</span><span>{task || 'Show facts'}</span>
    </DecisionRow>
    {branch ? <DecisionRow slot="decision-branch-row" onClick={() => onOpen('workspace')}>
      <span className={label}>Branch</span><span>{branch}</span>
    </DecisionRow> : null}
  </div>
}
