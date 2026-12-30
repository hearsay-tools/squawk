import { useEffect, useRef, useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { ArrowUpRightIcon, GitBranchIcon, Trash2Icon, TriangleAlertIcon } from '@/components/design-icons'
import type { ApiRun, RunRelationships, WorkerInspection } from '@open-mercato/cezar-api-client'
import { completionWaitView, workerWaitView } from '@open-mercato/cezar-api-client/contract/waits'
import { queryScope } from '@open-mercato/cezar-api-client/utils/project-scope'

import { ApiError } from '@/api/client'
import { useDestroyWorker, useRunRelationships } from '@/api/queries'
import { queryKeys } from '@/api/query-keys'
import { Count } from '@/components/data-primitives'
import { Pill } from '@/components/pill'
import type { StatusDotShape, StatusDotTone } from '@/components/status-dot'
import { Button } from '@/components/ui/button'
import { Link } from '@/lib/project-router'
import { cn } from '@/lib/utils'

import { ActivityRow } from './run-activity-row'
import type { SectionDisclosure } from './run-activity-dock'
import {
  CapacityNote, CleanUpWorker, Cleanup, WaitNote, WorkerGlyph, offersCleanUp, useRelatedRunTitle,
  useShownWorkerStatus, workerAgentLine, workerDependencyLabel, workerIdsOf, workerStatusLabel, workerStatusTone, type ShownWorkerStatus,
} from './run-relationships'
import { WorkerPeekSheet, WorkerPeekTrigger } from './worker-peek-sheet'

type WorkerStatus = WorkerInspection['status']

/** How many finished workers show before "Show all". Workers in progress always show. */
export const FINISHED_FOLD = 8

/** One status in the family: its filter pill's dot and its segment of the proportion bar. The
 *  order is the order of the pills and of the bar: what asks for a person first, then what still
 *  moves. Amber is only for a worker that needs a person; a worker parked on a timer, a check or
 *  its parent's reply waits in the working violet, with the ring of a run waiting outside itself
 *  (hearsay-tools/squawk#5107). */
const STATUS_MARKS: ReadonlyArray<{ status: ShownWorkerStatus; tone: StatusDotTone; shape: StatusDotShape; bar: string }> = [
  { status: 'needs-you', tone: 'pending', shape: 'filled', bar: 'bg-pending-strong' },
  { status: 'running', tone: 'running', shape: 'filled', bar: 'bg-status-running' },
  { status: 'waiting', tone: 'running', shape: 'ring', bar: 'bg-status-running/50' },
  { status: 'queued', tone: 'neutral', shape: 'ring', bar: 'bg-disabled-foreground' },
  { status: 'review', tone: 'info', shape: 'filled', bar: 'bg-info' },
  { status: 'done', tone: 'success', shape: 'filled', bar: 'bg-success' },
  { status: 'failed', tone: 'danger', shape: 'filled', bar: 'bg-danger' },
  { status: 'cancelled', tone: 'neutral', shape: 'filled', bar: 'bg-soft-foreground' },
]

const FINISHED = new Set<WorkerStatus>(['done', 'failed', 'cancelled'])

interface RosterEntry {
  id: string
  worker: WorkerInspection | undefined
  /** The worker's status as shown: `waiting` split by whether it needs a person. */
  shown?: ShownWorkerStatus | undefined
}

/** The statuses present in a family, in the order of the pills. */
export function tallyWorkers(statuses: readonly (ShownWorkerStatus | undefined)[]) {
  return STATUS_MARKS.map(mark => ({ ...mark, count: statuses.filter(status => status === mark.status).length })).filter(mark => mark.count > 0)
}

export function workerTallyTexts(tally: ReturnType<typeof tallyWorkers>): string[] {
  return tally.map(mark => `${mark.count} ${workerStatusLabel(mark.status).toLowerCase()}`)
}

/** Both the Overview filters and the thread count each receipt once, even before its status arrives. */
export function useWorkerTally(run: ApiRun, data: RunRelationships | undefined) {
  const shownStatus = useShownWorkerStatus()
  const workers = new Map(data?.workers.map(worker => [worker.workerId, worker]))
  const entries: RosterEntry[] = workerIdsOf(run.delegation, data).map(id => {
    const worker = workers.get(id)
    return { id, worker, shown: worker ? shownStatus(worker) : undefined }
  })
  return { entries, tally: tallyWorkers(entries.map(entry => entry.shown)) }
}

/** A worker the bulk clean up takes: finished, with cleanup still owed. A worker at its review gate
 *  is left out, because a reviewer has not read its work yet. */
function bulkCleanable(entry: RosterEntry): entry is RosterEntry & { worker: WorkerInspection } {
  return entry.worker !== undefined && FINISHED.has(entry.worker.status) && offersCleanUp(entry.worker)
}

/**
 * The **Workers** section of the Activity tab: the family as a roster. Status pills filter the list,
 * and a proportion bar under them shows the statuses at a glance; a rule sets both apart from the
 * wait note above (only when the Overview's status card does not list that wait), so the bar does not read as the deadline's progress; workers in progress come before
 * finished ones, which fold after `FINISHED_FOLD`. The page scrolls the list (ADR 0034).
 *
 * The header popover keeps `WorkerActivitySection`; both read the same relationships answer.
 */
export function WorkerRoster({ run, open, onToggle, className }: { run: ApiRun; className?: string | undefined } & SectionDisclosure) {
  const query = useRunRelationships(run.id)
  const [filter, setFilter] = useState<ShownWorkerStatus | 'all'>('all')
  const [showAll, setShowAll] = useState(false)
  const [peekWorkerId, setPeekWorkerId] = useState<string | null>(null)
  const titleOfRun = useRelatedRunTitle(query.data)
  const { entries, tally } = useWorkerTally(run, query.data)
  // A filter whose last worker changed status shows everything again instead of an empty list.
  const active = filter !== 'all' && tally.some(mark => mark.status === filter) ? filter : 'all'
  const shown = active === 'all' ? entries : entries.filter(entry => entry.shown === active)
  const finished = shown.filter(entry => entry.worker === undefined || FINISHED.has(entry.worker.status))
  const inProgress = shown.filter(entry => !finished.includes(entry))
  const visibleFinished = showAll ? finished : finished.slice(0, FINISHED_FOLD)
  // The Overview's status card lists an open worker wait with its deadline already, so the roster
  // does not say it again (hearsay-tools/squawk#5130).
  const heroListsWorkerWait = run.waitDisplay?.open.some(row => row.slot === 'worker-wait-status') === true
  const wait = heroListsWorkerWait ? undefined : completionWaitView(run) ?? workerWaitView(run)
  const capacity = query.data?.capacity
  return (
    <ActivityRow
      slot="workers"
      icon={<GitBranchIcon className="size-4" />}
      title="Workers"
      meta={rosterMeta(entries.length, query)}
      aside={capacity ? <CapacityNote capacity={capacity} /> : undefined}
      open={open}
      onToggle={onToggle}
      className={className}
    >
      <div aria-label="Task relationships" className="flex min-w-0 flex-col gap-2.5 text-[13px] text-muted-foreground" role="group">
        {capacity && capacity.outstanding >= capacity.limit ? (
          <p role="status" className="flex items-start gap-2 rounded-lg bg-muted/60 px-3 py-2">
            <TriangleAlertIcon aria-hidden className="mt-0.5 size-3.5 shrink-0 text-soft-foreground" />
            All worker slots are in use. Clean up finished workers to free a slot.
          </p>
        ) : null}
        {wait ? <WaitNote wait={wait} dependencyLabel={workerDependencyLabel(run, wait)} /> : null}
        {tally.length > 0 ? (
          <div data-slot="worker-status" className="flex min-w-0 flex-col gap-2 border-t border-border pt-2.5">
            <div className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-1">
              <div data-slot="worker-filters" role="group" aria-label="Filter workers by status" className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-1">
                <FilterPill pressed={active === 'all'} onPress={() => setFilter('all')}>All {entries.length}</FilterPill>
                {tally.map(mark => (
                  <FilterPill key={mark.status} tone={mark.tone} shape={mark.shape} pressed={active === mark.status} onPress={() => setFilter(mark.status)}>
                    {mark.count} {workerStatusLabel(mark.status)}
                  </FilterPill>
                ))}
              </div>
              <BulkCleanUp parentRunId={run.id} workers={entries.filter(bulkCleanable).map(entry => entry.worker)} />
            </div>
            <div
              data-slot="worker-proportions"
              role="img"
              aria-label={`Workers by status: ${tally.map(mark => `${mark.count} ${workerStatusLabel(mark.status)}`).join(', ')}`}
              className="flex h-1 gap-0.5 overflow-hidden rounded-full bg-muted"
            >
              {tally.map(mark => <span key={mark.status} data-status={mark.status} className={cn('min-w-1', mark.bar)} style={{ flexGrow: mark.count, flexBasis: 0 }} />)}
            </div>
          </div>
        ) : null}
        <RosterGroup label="In progress" entries={inProgress} total={inProgress.length} run={run} titles={query.data} lookedUp={query.isSuccess} loading={query.isPending} onPeek={setPeekWorkerId} />
        <RosterGroup label="Finished" entries={visibleFinished} total={finished.length} run={run} titles={query.data} lookedUp={query.isSuccess} loading={query.isPending} onPeek={setPeekWorkerId} />
        {finished.length > visibleFinished.length ? (
          <div>
            <Button variant="ghost" size="sm" data-slot="worker-show-all" className="text-link-foreground" onClick={() => setShowAll(true)}>
              Show all {finished.length} finished
            </Button>
          </div>
        ) : null}
        <LookupState empty={entries.length === 0} query={query} />
      </div>
      <RosterPeekSheet peekWorkerId={peekWorkerId} entries={entries} titleOfRun={titleOfRun} onClose={() => setPeekWorkerId(null)} />
    </ActivityRow>
  )
}

function RosterPeekSheet({ peekWorkerId, entries, titleOfRun, onClose }: {
  peekWorkerId: string | null
  entries: RosterEntry[]
  titleOfRun: ReturnType<typeof useRelatedRunTitle>
  onClose: () => void
}) {
  const entry = peekWorkerId ? entries.find(candidate => candidate.id === peekWorkerId) : undefined
  const title = peekWorkerId ? (titleOfRun(peekWorkerId) ?? `Worker ${peekWorkerId.slice(0, 8)}`) : null
  return <WorkerPeekSheet workerId={peekWorkerId} worker={entry?.worker} shown={entry?.shown} title={title} onClose={onClose} />
}

/** What the relationships lookup has to say when it is not a plain answer. */
function LookupState({ empty, query }: { empty: boolean; query: ReturnType<typeof useRunRelationships> }) {
  return (
    <>
      {empty && query.isSuccess ? <p>No workers</p> : null}
      {query.fetchStatus === 'paused' ? <p role="status">Offline — relationship details will refresh when connected.</p>
        : query.isPending ? <p role="status">Loading relationships…</p> : null}
      {query.isError ? <div className="flex flex-wrap items-center gap-2">
        <p role="status">Could not load relationships. Known task links are retained.</p>
        <Button variant="outline" onClick={() => void query.refetch()}>Retry relationships</Button>
      </div> : null}
    </>
  )
}

function rosterMeta(count: number, query: { isError: boolean; isPending: boolean }): React.ReactNode {
  if (count > 0) return <Count value={count} variant="badge" />
  return query.isError ? 'Unavailable' : query.isPending ? 'Linking…' : 'No workers'
}

/** A status pill that filters: the `Pill` and `StatusDot` of every status in the cockpit, inside a
 *  toggle button. The pressed pill takes the accent tint of every pressed filter chip (task origin
 *  filter, facet filters); the status colour stays in the dot. */
function FilterPill({ tone, shape, pressed, onPress, children }: {
  tone?: StatusDotTone
  shape?: StatusDotShape
  pressed: boolean
  onPress: () => void
  children: React.ReactNode
}) {
  return (
    <button
      type="button"
      aria-pressed={pressed}
      onClick={onPress}
      className="group/filter inline-flex items-center rounded-full touch:min-h-tap focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
    >
      <Pill
        {...(tone ? { dot: tone } : {})}
        {...(shape ? { shape } : {})}
        className={cn('tabular-nums', pressed ? 'bg-accent-strong/10 text-accent-text ring-1 ring-accent-strong ring-inset' : 'group-hover/filter:text-foreground')}
      >
        {children}
      </Pill>
    </button>
  )
}

function RosterGroup({ label, entries, total, run, titles, lookedUp, loading, onPeek }: {
  label: string
  entries: RosterEntry[]
  total: number
  run: ApiRun
  titles: Parameters<typeof useRelatedRunTitle>[0]
  lookedUp: boolean
  loading: boolean
  onPeek: (workerId: string) => void
}) {
  const titleOfRun = useRelatedRunTitle(titles)
  if (entries.length === 0) return null
  return (
    <div data-slot="worker-group" className="min-w-0">
      <h4 className="flex items-center gap-1.5 pb-0.5 text-xs font-semibold text-muted-foreground">{label} <Count value={total} variant="badge" /></h4>
      <ul className="-mx-1.5 grid min-w-0 gap-px">
        {entries.map(entry => <RosterRow key={entry.id} entry={entry} run={run} titleOfRun={titleOfRun} lookedUp={lookedUp} loading={loading} onPeek={onPeek} />)}
      </ul>
    </div>
  )
}

/** One worker: a direct link to its task page, its runner/model/effort line, a secondary Peek
 *  sheet trigger, and the clean up offer at the row's end (hearsay-tools/squawk#5641). */
function RosterRow({ entry: { id, worker, shown }, run, titleOfRun, lookedUp, onPeek }: {
  entry: RosterEntry
  run: ApiRun
  titleOfRun: ReturnType<typeof useRelatedRunTitle>
  lookedUp: boolean
  loading: boolean
  onPeek: (workerId: string) => void
}) {
  const detail = worker ? workerDetail(worker, run.id, titleOfRun) : undefined
  const title = titleOfRun(id) ?? `Worker ${id.slice(0, 8)}`
  return (
    <li data-slot="worker-item" data-status={worker?.status} className="flex min-w-0 flex-wrap items-center gap-x-1">
      <Link
        to={`/tasks/${id}`}
        aria-label={`Worker task ${id}`}
        className="group flex min-h-tap min-w-0 flex-1 basis-48 items-center gap-2.5 rounded-md px-1.5 py-1 text-foreground hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        <WorkerGlyph status={shown} />
        <span className="min-w-0 flex-1">
          <span className="block truncate font-medium">{title}</span>
          {detail}
        </span>
        <span className={cn('max-w-[45%] shrink-0 truncate text-xs', workerStatusTone(shown))}>{shown ? workerStatusLabel(shown) : unknownStatus(lookedUp)}</span>
        <ArrowUpRightIcon aria-hidden className="size-3.5 shrink-0 text-soft-foreground" />
      </Link>
      {worker ? <WorkerPeekTrigger workerId={id} onPeek={() => onPeek(id)} /> : null}
      {worker ? <CleanUpWorker parentRunId={run.id} worker={worker} compact /> : null}
      {worker?.destroy ? <div className="basis-full empty:hidden"><Cleanup state={worker.destroy} /></div> : null}
    </li>
  )
}

/** A listed id with no record: the lookup answered without it, or has not answered. */
function unknownStatus(lookedUp: boolean): string {
  return lookedUp ? 'Record unavailable or deleted' : 'Status unavailable'
}

/** The row's second line: who started the worker when it was not this task, then its agent. */
function workerDetail(worker: WorkerInspection, runId: string, titleOfRun: ReturnType<typeof useRelatedRunTitle>) {
  const supervisor = worker.supervisorRunId && worker.supervisorRunId !== runId ? worker.supervisorRunId : undefined
  const agent = workerAgentLine(worker)
  if (!supervisor && !agent) return null
  return (
    <span className="block truncate text-xs text-muted-foreground">
      {supervisor ? <span data-slot="worker-supervisor">Started by {titleOfRun(supervisor) ?? `worker ${supervisor.slice(0, 8)}`}</span> : null}
      {supervisor && agent ? ' · ' : null}
      {agent ? <span data-slot="worker-agent">{agent}</span> : null}
    </span>
  )
}

type BulkResult = { cleaned: number; held: number; failed: number; changed: number }

/**
 * Clean up of every finished worker in one step: one confirmation, then the single-worker
 * destroy call for each, one at a time. A worker that holds uncommitted files or commits no other
 * branch reaches is refused by the server and stays; its own row still offers "Discard work and
 * clean up". Nothing here discards work.
 *
 * The batch runs for a while, so it reads the relationships cache before each worker: a worker that left the offer since
 * the confirmation (its parent resumed it, or it reached its review gate) stays, because the
 * destroy call would stop a running worker. A project switch or an unmount ends the batch: the
 * destroy call reads the API scope at call time, and the next one would leave under the new project.
 */
function BulkCleanUp({ parentRunId, workers }: { parentRunId: string; workers: WorkerInspection[] }) {
  const destroy = useDestroyWorker(parentRunId)
  const [confirming, setConfirming] = useState(false)
  const [progress, setProgress] = useState<{ done: number; total: number } | undefined>(undefined)
  const [result, setResult] = useState<BulkResult | undefined>(undefined)
  const queryClient = useQueryClient()
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])
  if (workers.length === 0 && !progress && !result) return null
  const run = async () => {
    setConfirming(false)
    setResult(undefined)
    const outcome: BulkResult = { cleaned: 0, held: 0, failed: 0, changed: 0 }
    const batch = workers.map(worker => worker.workerId)
    const scope = queryScope()
    for (const [index, workerId] of batch.entries()) {
      if (!mounted.current || queryScope() !== scope) return
      // The cache, not a rendered value: the refetch after the previous cleanup writes the cache
      // before React renders it, and that answer may be the first to show a resumed worker.
      const current = queryClient.getQueryData<RunRelationships>(queryKeys.runs.relationships(parentRunId))?.workers.find(worker => worker.workerId === workerId)
      if (!bulkCleanable({ id: workerId, worker: current })) {
        outcome.changed += 1
        continue
      }
      setProgress({ done: index, total: batch.length })
      try {
        await destroy.mutateAsync({ workerId })
        outcome.cleaned += 1
      } catch (error) {
        if (error instanceof ApiError && error.work) outcome.held += 1
        else outcome.failed += 1
      }
    }
    if (!mounted.current) return
    setProgress(undefined)
    setResult(outcome)
  }
  const count = `${workers.length} finished`
  return (
    <div data-slot="worker-bulk-clean-up" className={cn('flex min-w-0 flex-wrap items-center gap-2', confirming || result ? 'basis-full' : 'ms-auto')}>
      {confirming ? <>
        <span className="break-words text-xs">Removes the worktree and branch of {workers.length === 1 ? '1 finished worker' : `${workers.length} finished workers`}. Each result is saved first. A worker that holds uncommitted files or unlanded commits stays.</span>
        <Button variant="danger-ghost" size="sm" aria-label={`Confirm clean up of ${count} workers`} onClick={() => void run()}>Clean up {workers.length}</Button>
        <Button variant="outline" size="sm" onClick={() => setConfirming(false)}>Cancel</Button>
      </> : progress ? (
        <span role="status" className="text-xs tabular-nums">Cleaning up {progress.done + 1} of {progress.total}…</span>
      ) : <>
        {result ? <span role="status" data-slot="worker-bulk-result" className="break-words text-xs">{bulkResultText(result)}</span> : null}
        {workers.length > 0 ? (
          <Button variant="outline" size="sm" className={result ? undefined : 'ms-auto'} onClick={() => setConfirming(true)}>
            <Trash2Icon aria-hidden className="size-3.5" />
            Clean up {count}
          </Button>
        ) : null}
      </>}
    </div>
  )
}

const plural = (count: number) => `${count} ${count === 1 ? 'worker' : 'workers'}`

export function bulkResultText({ cleaned, held, failed, changed }: BulkResult): string {
  return [
    `Cleaned up ${plural(cleaned)}.`,
    ...(held ? [`${plural(held)} ${held === 1 ? 'holds' : 'hold'} uncommitted files or unlanded commits and ${held === 1 ? 'stays' : 'stay'}: land the work, or discard it from the worker's row.`] : []),
    ...(changed ? [`${plural(changed)} changed state after the confirmation and ${changed === 1 ? 'stays' : 'stay'}.`] : []),
    ...(failed ? [`Cleanup did not finish for ${plural(failed)}: try again from the worker's row.`] : []),
  ].join(' ')
}
