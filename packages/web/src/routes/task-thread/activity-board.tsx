import { CpuIcon, GitBranchIcon } from '@/components/design-icons'

import type { ApiRun } from '@open-mercato/cezar-api-client'
import { useRunRelationships } from '@/api/queries'
import { cn } from '@/lib/utils'

import { ActivityHero } from './activity-hero'
import {
  AgentDetails, PlanSection, RunReferenceScope, SubagentsSection, WorkspaceConflicts, WorkspaceDetails, showsWorkspace, useSectionDisclosure, useSessionActivity,
} from './run-activity-dock'
import { ActivityRow } from './run-activity-row'
import { listsWorkers, workerIdsOf } from './run-relationships'
import { useResumeInTerminal } from './run-workspace'
import { TaskReport } from './task-report'
import type { ThreadState } from './thread-state'
import { WorkerRoster } from './worker-roster'

/** An `ActivityRow` as a card of its own: the board's sections stand apart, they do not stack
 *  inside one accordion. `first:border-t` undoes the accordion's first-row rule. */
const CARD = 'overflow-clip rounded-xl border border-border bg-card shadow-xs first:border-t'

interface ActivityBoardProps {
  run: ApiRun
  thread: ThreadState
  currentThread: ThreadState
  /** `currentThread` holds the run's whole current state (`RunHistoryState.currentComplete`). */
  currentComplete: boolean
}

/**
 * The Activity tab's content, on the whole page and in the side pane: the task's report, then the
 * status card (`ActivityHero`) over the run's work (workers, subagents, plan) and the session's facts (agent,
 * workspace). The layout follows the board's own width, not the window's: two columns from
 * `56rem`, one column below, so the side pane and a phone get the same sections in one column.
 *
 * Sections start open, because the tab has the room; each still folds from its head, and the
 * choice is the one the header popover's accordion (`RunActivityDock`) remembers for the task.
 * A section with nothing to show does not render.
 */
export function ActivityBoard(props: ActivityBoardProps) {
  return <RunReferenceScope run={props.run}>{(scope) => <Board {...props} prNumbers={scope.prNumbers} hasReferences={scope.hasReferences} />}</RunReferenceScope>
}

function Board({ run, thread, currentThread, currentComplete, prNumbers, hasReferences }: ActivityBoardProps & { prNumbers: number[]; hasReferences: boolean }) {
  const activity = useSessionActivity(run, thread, currentThread, currentComplete, prNumbers)
  const resume = useResumeInTerminal(run)
  const disclosure = useSectionDisclosure(run.id, () => true)
  // Receipts name a root's workers before the lookup answers; a section with no worker does not render.
  const relationships = useRunRelationships(run.id, { enabled: listsWorkers(run) })
  const workers = listsWorkers(run) && (!relationships.isSuccess || workerIdsOf(run.delegation, relationships.data).length > 0)
  const hasWork = workers || activity.agents.length > 0 || activity.planEntries.length > 0
  return (
    <section data-slot="run-activity-dock" data-presentation="board" data-state="open" aria-label="Task overview" className="@container min-w-0">
      <div className={cn('grid min-w-0 gap-3.5', hasWork && '@4xl:grid-cols-[minmax(0,1fr)_21.25rem] @4xl:items-start')}>
        <TaskReport run={run} className="@4xl:col-span-full" />
        <ActivityHero run={run} activity={activity} className="@4xl:col-span-full" />
        {hasWork ? (
          <div data-slot="activity-work" className="grid min-w-0 gap-3.5">
            {workers ? <WorkerRoster run={run} className={CARD} {...disclosure('workers')} /> : null}
            <SubagentsSection runId={run.id} activity={activity} desktop card={CARD} {...disclosure('subagents')} />
            <PlanSection activity={activity} desktop card={CARD} {...disclosure('plan')} />
          </div>
        ) : null}
        {/* With no work column the two fact cards share the row instead of leaving half of it empty. */}
        <div data-slot="activity-facts" className={cn('grid min-w-0 gap-3.5', !hasWork && '@2xl:grid-cols-2 @2xl:items-start')}>
          <ActivityRow slot="usage" icon={<CpuIcon className="size-4" />} title="Agent" className={CARD} {...disclosure('usage')}>
            {/* Cost and tokens show once, in the status card's tiles. */}
            <AgentDetails run={run} tokens={undefined} />
          </ActivityRow>
          {showsWorkspace(run, hasReferences) ? (
            <ActivityRow
              slot="workspace"
              icon={<GitBranchIcon className="size-4" />}
              title="Workspace"
              meta={activity.conflicts.length > 0 ? <WorkspaceConflicts conflicts={activity.conflicts} /> : undefined}
              className={CARD}
              {...disclosure('workspace')}
            >
              <WorkspaceDetails run={run} onResume={() => resume.mutate()} />
            </ActivityRow>
          ) : null}
        </div>
      </div>
    </section>
  )
}
