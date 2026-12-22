import type { ActivityRequest } from '@open-mercato/cezar-api-client/contract/activity'

import { TaskReportHeadline } from '@/components/task-report-headline'
import { PENDING_FINISH_LABEL } from '@/lib/pr-watch-display'
import { cn } from '@/lib/utils'

import { LineText } from './activity-card'
import type { BehindRecord, OutsideRecord } from './activity-flow-model'
import { ActionBadge, BehindRows, OpenPeerLinks, ProjectBadge, SectionHeading, StateAge, TaskTitleLink } from './activity-flow-parts'
import { lineTexts, type PeerWait, type RunEntry } from './activity-model'
import { EMPTY_MOTION, passedChecks, type MotionState } from './activity-motion'
import { ActivityProjectGroups, EMPTY_INDEX, EMPTY_REQUESTS, EMPTY_WAITS, type ActivityListSharedProps } from './activity-project-groups'
import { NOW_ICON, RunShape, TONE_INK, shapeOf } from './activity-tone'
import { rootNow, type NowBox, type NowContext } from './now-box'
import { CheckSegments } from './now-box-view'

/**
 * "Waiting outside" (Activity view rules, `activity-flow-model.ts`): tasks that no agent and no person
 * holds. CI, a merge, a timer, a command, a usage limit or the queue starts them again. One line
 * each, and under it the tasks that wait behind it.
 */

const CHECK_LIMIT = 12
const BUCKET_SEVERITY = { fail: 4, pending: 3, pass: 2, skipping: 1, cancel: 0 } as const

/** The checks past `CHECK_LIMIT` as one more segment in their worst tone. */
export function compactCheckOverflow(checks: NonNullable<NowBox['checks']>, existing: NowBox['overflow']): NowBox['overflow'] {
  const omitted = checks.slice(CHECK_LIMIT)
  if (omitted.length === 0) return existing
  let bucket = existing?.bucket ?? omitted[0]!.bucket
  for (const check of omitted) if (BUCKET_SEVERITY[check.bucket] > BUCKET_SEVERITY[bucket]) bucket = check.bucket
  return { count: omitted.length + (existing?.count ?? 0), bucket }
}

function OutsideRow({ record, behind, requests, waits, index, ctx, global, motion }: {
  record: OutsideRecord
  behind: readonly BehindRecord[] | undefined
  requests: readonly ActivityRequest[]
  waits: readonly PeerWait[]
  index: ReadonlyMap<string, RunEntry>
  ctx: NowContext
  global: boolean
  motion: MotionState
}) {
  const { task } = record
  const box = rootNow(task, ctx)
  const Icon = NOW_ICON[box.icon]
  return (
    <article
      data-activity-row={record.runId}
      data-activity-card={record.runId}
      data-slot="activity-outside-row"
      data-rung={task.rung}
      data-pending-finish={box.pendingFinish ? 'true' : undefined}
      className={cn(
        'flex min-w-0 flex-col gap-y-1.5 px-3.5 py-2.5 md:col-span-full md:grid md:grid-cols-subgrid',
        record.runId in motion.entering && 'activity-card-enter',
      )}
    >
      <div className="grid min-w-0 grid-cols-[14px_minmax(0,1fr)_auto] items-center gap-x-2.5 gap-y-1 md:col-span-full md:grid-cols-subgrid">
        <RunShape run={task} role="root" />
        <span className="flex min-w-0 items-center gap-2">
          <h3 className="flex min-w-0 text-[13px] font-semibold text-foreground">
            <TaskTitleLink projectId={record.projectId} runId={record.runId} title={task.title} code={task.squawkCode} tone={shapeOf(task, 'root').tone} global={global} className="min-w-0 md:truncate" />
          </h3>
          <ActionBadge task={task} />
          {global ? <ProjectBadge name={record.projectName} /> : null}
        </span>
        <TaskReportHeadline headline={task.reportHeadline} className="col-span-2 col-start-2 md:col-span-4 md:col-start-2 md:row-start-2" />
        <div data-slot="activity-now-line" className="col-span-2 col-start-2 flex min-w-0 items-center gap-2 text-[12.5px] text-muted-foreground md:col-span-1 md:col-start-3">
          <Icon aria-hidden="true" className="size-3.5 shrink-0" />
          <b data-slot="activity-verb" className={cn('shrink-0 font-semibold', TONE_INK[box.tone])}>{box.verb}</b>
          <span data-slot="activity-main" className="min-w-0 truncate">· {box.main}</span>
          {box.checks && box.checks.length > 0 ? (
            <CheckSegments
              checks={box.checks.slice(0, CHECK_LIMIT)}
              overflow={compactCheckOverflow(box.checks, box.overflow)}
              passed={passedChecks(motion, task.runId)}
              className="inline-flex w-28 shrink-0 items-center gap-[2px] max-sm:hidden"
            />
          ) : null}
          {box.checkSummary ? <span data-slot="activity-checks-summary" className="sr-only">{box.checkSummary}</span> : null}
        </div>
        {box.detail ? (
          <span
            data-slot="activity-detail"
            className={cn(
              'justify-self-end text-xs whitespace-nowrap text-muted-foreground tabular-nums max-md:hidden md:col-start-4 md:row-start-1',
              !box.since && 'md:col-span-2',
            )}
          >
            {box.detail}
          </span>
        ) : null}
        <StateAge at={box.since} now={ctx.now} className="col-start-3 row-start-1 justify-self-end md:col-start-5" />
      </div>
      {box.pendingFinish || (box.watchFacts && box.watchFacts.length > 0) ? (
        <div data-slot="activity-watch-facts" className="ms-6 flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground md:col-span-full">
          {box.pendingFinish ? (
            <span
              data-slot="pending-finish-pill"
              className="inline-flex h-[18px] shrink-0 items-center rounded-full border border-border bg-muted px-2 text-xs leading-none font-medium text-foreground"
            >
              {PENDING_FINISH_LABEL}
            </span>
          ) : null}
          {box.watchFacts?.map((fact, index) => (
            <span key={fact} className="inline-flex items-center gap-2">
              {index > 0 ? <span aria-hidden="true">·</span> : null}
              <span>{fact}</span>
            </span>
          ))}
        </div>
      ) : null}
      <LineText texts={lineTexts(record.runId, requests, index, waits)} />
      <OpenPeerLinks runId={record.runId} projectId={record.projectId} requests={requests} waits={waits} index={index} global={global} className="ms-6 min-w-0 md:col-span-full" />
      {behind && behind.length > 0 ? (
        <div className="min-w-0 md:col-span-full">
          <BehindRows holderId={record.runId} projectId={record.projectId} behind={behind} requests={requests} waits={waits} index={index} ctx={ctx} global={global} />
        </div>
      ) : null}
    </article>
  )
}

export interface ActivityOutsideProps extends ActivityListSharedProps {
  items: readonly OutsideRecord[]
  behind: ReadonlyMap<string, readonly BehindRecord[]>
}

export function ActivityOutside({ items, behind, requestsByProject, waitsByProject, indexByProject, now, global, grouped, projectOrder, motion = EMPTY_MOTION }: ActivityOutsideProps) {
  if (items.length === 0) return null
  const renderRows = (records: readonly OutsideRecord[]) => (
    <div data-slot="activity-outside-list" className="divide-y divide-border rounded-xl border border-card-edge bg-card shadow-card md:grid md:grid-cols-[calc(14px+var(--spacing)*3.5)_minmax(0,5fr)_minmax(0,6fr)_auto_auto] md:gap-x-2.5">
      {records.map((record) => {
        const index = indexByProject.get(record.projectId) ?? EMPTY_INDEX
        return (
          <OutsideRow
            key={record.runId}
            record={record}
            behind={behind.get(record.runId)}
            requests={requestsByProject.get(record.projectId) ?? EMPTY_REQUESTS}
            waits={waitsByProject.get(record.projectId) ?? EMPTY_WAITS}
            index={index}
            ctx={{ now, titleOf: (runId) => index.get(runId)?.title ?? 'Unreadable task' }}
            global={global}
            motion={motion}
          />
        )
      })}
    </div>
  )
  return (
    <section data-slot="activity-outside" aria-label="Waiting outside" className="flex min-w-0 flex-col gap-2.5">
      <SectionHeading title="Waiting outside" count={items.length} countSlot="activity-outside-count" help="CI, merges, timers, commands and limits. These start again by themselves" />
      <ActivityProjectGroups items={items} grouped={grouped} projectOrder={projectOrder} countSuffix={() => 'waiting'} renderItems={renderRows} />
    </section>
  )
}
