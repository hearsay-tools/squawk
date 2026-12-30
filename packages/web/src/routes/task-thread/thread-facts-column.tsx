import { useServerOffline } from '@/api/server-connection'
import { useContext, useLayoutEffect, useRef, type ReactNode } from 'react'
import type { ApiRun } from '@open-mercato/cezar-api-client'
import { useCockpitTaskItems, useRunRelationships } from '@/api/queries'
import { usePullRequestLookup, useReferenceScope } from '@/components/reference-status'
import { REFERENCE_STATUS } from '@/lib/reference-status'
import { TASK_STAGES } from '@/lib/task-stages'
import { isOwnRepoReference, workflowLabel } from '@/lib/tasks-table'
import { useNow } from '@/lib/use-now'
import { cn } from '@/lib/utils'
import {
  PlanSection, RunReferenceScope, StatusSection, SubagentsSection, UsageSection, WorkersSection, WorkflowSection,
  WorkspaceConflicts, WorkspaceDetails, WorkspaceSection, showsWorkspace, useSectionDisclosure, useSessionActivity,
  type RunReferenceFacts, type SectionKey, type SessionActivity,
} from './run-activity-dock'
import { runActionFlags } from './run-actions'
import { ActivityFactContext, meterText } from './run-activity-row'
import { useAgentIdentity } from './run-agent-identity'
import { CapacityNote, hasWorkerWaitDetails, listsWorkers, workerStatusLabel } from './run-relationships'
import { statusLineText } from './run-status'
import { useResumeInTerminal } from './run-workspace'
import { StepRail, railSteps } from './step-rail'
import { THREAD_FACTS_ID } from './preview/thread-right'
import { WaitingRows, ShortFacts, type ColumnDecision } from './thread-decision'
import { ThreadStageContext } from './thread-stage'
import { factRows, preferredPullRequest, workerCounts, type FactRow } from './thread-facts'
import type { ThreadState } from './thread-state'
import { useWorkerTally } from './worker-roster'

interface ColumnProps {
  decision?: ColumnDecision
  run: ApiRun
  thread: ThreadState
  currentThread: ThreadState
  currentComplete: boolean
}

const labels: Record<SectionKey, string> = {
  status: 'Waits', workers: 'Workers', subagents: 'Subagents', plan: 'Plan', workflow: 'Workflow', workspace: 'Branch', usage: 'Agent',
}

function useWorkerFacts(run: ApiRun) {
  const enabled = listsWorkers(run)
  const query = useRunRelationships(run.id, { enabled })
  const { entries, tally } = useWorkerTally(run, query.data)
  if (!enabled) return {}
  const counts = tally.map(mark => `${mark.count} ${workerStatusLabel(mark.status).toLowerCase()}`)
  const missing = entries.filter(entry => !entry.worker).length
  const text = workerCounts(counts, entries.length, missing, query)
  return { text, capacity: text ? undefined : query.data?.capacity }
}

function agentCounts({ agents }: SessionActivity) {
  const counts = new Map<string, number>()
  for (const agent of agents) {
    const state = agent.stalled ? 'stalled' : agent.status
    counts.set(state, (counts.get(state) ?? 0) + 1)
  }
  return [...counts].map(([status, count]) => `${count} ${status}`).join(', ')
}

function workflowText(run: ApiRun, lines: number) {
  if (!lines && run.steps.length < 2) return undefined
  // A plugin can supply a line even on a task with no workflow name or steps.
  const summary = lines ? `${lines} plugin ${lines === 1 ? 'line' : 'lines'}` : `${run.steps.length} steps`
  return workflowLabel(run) || summary
}

function useRows(run: ApiRun, activity: SessionActivity, complete: boolean) {
  const { repoBase } = useReferenceScope()
  const { data } = useCockpitTaskItems(run.id)
  const stage = useContext(ThreadStageContext)
  const { planCounts } = activity
  const workers = useWorkerFacts(run)
  const rows = factRows(run, {
    now: useNow(30_000), stage: stage === 'pending' ? undefined : stage, stagePending: stage === 'pending', repoBase,
    status: statusLineText(activity.line), waitDetails: hasWorkerWaitDetails(run),
    workers: workers.text, subagents: agentCounts(activity),
    plan: complete && activity.planEntries.length ? meterText(planCounts.done, planCounts.total, true) : undefined,
    workflow: workflowText(run, data?.lines.length ?? 0),
  })
  return { rows, capacity: workers.capacity }
}

function Stage({ stage, time }: Pick<Extract<FactRow, { key: 'stage' }>, 'stage' | 'time'>) {
  const pending = useContext(ThreadStageContext) === 'pending'
  const current = TASK_STAGES.findIndex(item => item.stage === stage)
  return (
    <div tabIndex={-1} data-slot="task-stage" className="min-w-0 pb-4 text-xs text-muted-foreground">
      <div className="flex min-h-4 items-baseline justify-between gap-2 font-mono">
        {stage ? <span className="font-semibold tracking-wide uppercase">{TASK_STAGES[current]?.label}</span> : null}
        <span className="text-end text-balance">{time}</span>
      </div>
      {stage || pending ? <ol aria-label="Task stages" aria-hidden={pending} className={cn('mt-2.5 grid grid-cols-4 gap-1', pending && 'invisible')}>
        {TASK_STAGES.map(({ stage: value, label }, index) => (
          <li key={value} aria-current={value === stage ? 'step' : undefined} className={cn('border-t-[3px] pt-1 font-semibold', index < current ? 'border-success' : index === current ? 'border-status-running text-foreground' : 'border-border')}>
            {label}{value === stage ? <><span className="sr-only"> (current stage)</span><span aria-hidden> ●</span></> : null}
          </li>
        ))}
      </ol> : null}
    </div>
  )
}

function Branch({ prs, changes }: Pick<Extract<FactRow, { key: 'workspace' }>, 'prs' | 'changes'>) {
  const { repoBase } = useReferenceScope()
  const lookup = usePullRequestLookup()
  const best = preferredPullRequest(prs.map(pr => ({ ...pr, status: isOwnRepoReference(pr, repoBase) ? lookup(pr.number).status : undefined })))
  return <>
    {best ? <span className="text-foreground">PR #{best.number}{best.status ? ` ${REFERENCE_STATUS[best.status].label.toLowerCase()}` : ''}{prs.length > 1 && ` +${prs.length - 1}`}</span> : 'No pull request'}
    {changes && ` · ${changes}`}
  </>
}

export function ThreadFactsColumn(props: ColumnProps) {
  const offline = useServerOffline()
  const column = useRef<HTMLElement>(null)
  useLayoutEffect(() => {
    const region = column.current
    return () => {
      if (!region?.contains(document.activeElement)) return
      const layout = region.closest('[data-slot="task-layout"]')
      // A width change also replaces the toggle with a popover trigger. Focus its new node.
      queueMicrotask(() => {
        if (document.activeElement !== document.body) return
        const controls = layout?.querySelectorAll<HTMLElement>('[data-slot="run-activity-trigger"], [data-slot="run-activity-trigger-mobile"]')
        for (const control of controls ?? []) {
          if (control.getClientRects().length) control.focus({ preventScroll: true })
        }
      })
    }
  }, [])
  const { decision } = props
  const open = Boolean(decision?.panel)
  return (
    <section ref={column} id={THREAD_FACTS_ID} aria-label={open ? 'Decision' : 'Task facts'} data-slot="run-activity-dock" data-presentation="column" data-state="open"
      className={cn('flex shrink-0 flex-col overscroll-contain px-[18px] pb-4', open ? 'w-[452px] gap-3 pt-4' : 'w-[288px] overflow-y-auto pt-6')}>
      {decision?.notice ? <div className="flex max-h-[25%] shrink-0 flex-col gap-1.5 overflow-y-auto overscroll-contain">{decision.notice}</div> : null}
      {decision?.panel}
      <div data-slot="column-rows" className={open ? 'min-h-0 max-h-[32%] shrink-0 overflow-y-auto overscroll-contain' : 'contents'}>
        {decision && <WaitingRows decision={decision} />}
        {offline && <p className="pb-2 text-xs font-medium text-muted-foreground">Last known facts</p>}
        <RunReferenceScope run={props.run}>{scope => <Rows {...props} {...scope} />}</RunReferenceScope>
      </div>
      <p className={cn('mt-auto text-xs text-soft-foreground', !open && 'pt-4')}>
        <kbd className="rounded-xs border border-border bg-background px-1 font-mono">]</kbd> hide
      </p>
    </section>
  )
}

/** A single step and a workspace without its own branch have no row. Keep their tools in Agent. */
function AgentExtras({ run, rows, workspace }: { run: ApiRun; rows: FactRow[]; workspace: ReactNode }) {
  return <div className="flex min-w-0 flex-col gap-2">
    {run.steps.length === 1 && !rows.some(row => row.key === 'workflow') ? <StepRail steps={railSteps(run)} runStatus={run.status} /> : null}
    {!rows.some(row => row.key === 'workspace') ? workspace : null}
  </div>
}

function Rows({ decision, run, thread, currentThread, currentComplete, ...scope }: ColumnProps & RunReferenceFacts) {
  const activity = useSessionActivity(run, thread, currentThread, currentComplete, scope.prNumbers)
  const { rows, capacity } = useRows(run, activity, currentComplete)
  const disclosure = useSectionDisclosure(run.id, () => false)
  const identity = useAgentIdentity(run)
  const resume = useResumeInTerminal(run)
  if (decision?.fold) {
    const branch = rows.find(row => row.key === 'workspace')
    const open = (key: 'workers' | 'workspace') => {
      const section = disclosure(key)
      if (rows.some(row => row.key === key) && !section.open) section.onToggle()
      decision.fold?.(key)
    }
    return <ShortFacts rows={rows} branch={branch && <Branch {...branch} />} onOpen={open} />
  }
  const onResume = () => resume.mutate()
  const conflicts = activity.conflicts.length ? <WorkspaceConflicts conflicts={activity.conflicts} /> : null
  const workspace = showsWorkspace(run, scope.hasReferences) || runActionFlags(run).terminal
    ? <>{conflicts}<WorkspaceDetails run={run} onResume={onResume} column /></> : null
  const sections: Record<SectionKey, ReactNode> = {
    status: <StatusSection run={run} activity={activity} {...disclosure('status')} />,
    workflow: <WorkflowSection run={run} desktop={false} {...disclosure('workflow')} />,
    subagents: <SubagentsSection runId={run.id} activity={activity} desktop={false} card="" {...disclosure('subagents')} />,
    workers: <WorkersSection run={run} {...disclosure('workers')} />,
    plan: <PlanSection activity={activity} desktop={false} {...disclosure('plan')} />,
    usage: <UsageSection run={run} identity={identity} activity={activity} {...disclosure('usage')} />,
    workspace: <WorkspaceSection run={run} column {...scope} conflicts={activity.conflicts} onResume={onResume} {...disclosure('workspace')} />,
  }
  const agent = [identity.runner, identity.model, activity.cost].filter(Boolean).join(' · ')
  const extras = <>
    {capacity ? <CapacityNote capacity={capacity} /> : null}
    <AgentExtras run={run} rows={rows} workspace={workspace} />
  </>
  return rows.map(row => {
    if (row.key === 'stage') return <Stage key={row.key} stage={row.stage} time={row.time} />
    const value = row.key === 'workspace' ? <Branch prs={row.prs} changes={row.changes} /> : row.key === 'usage' ? agent : row.text
    const details = row.key === 'usage' ? extras : row.key === 'workspace' ? conflicts : null
    return <ActivityFactContext.Provider key={row.key} value={{ label: labels[row.key], value, details }}>{sections[row.key]}</ActivityFactContext.Provider>
  })
}
