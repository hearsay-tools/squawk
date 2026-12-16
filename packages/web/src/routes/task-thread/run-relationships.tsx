import { CodedTitle } from '@/components/squawk-code'
import { useState } from 'react'
import { ArrowUpRightIcon, CircleCheckIcon, CircleDotIcon, CircleIcon, CircleSlashIcon, CircleXIcon, GitBranchIcon, Trash2Icon } from '@/components/design-icons'
import { EyeIcon, LoaderCircleIcon } from 'lucide-react'
import { useIsDesktop } from '@/lib/use-desktop'
import { deriveAttention, rungNeedsYou, workerWaitLabel, workersWaitingLabel, type AttentionInput } from '@/lib/attention'
import { canonicalRungLabel, rawRunStatusLabel } from '@/lib/status-semantics'
import { completionWaitView, requestsToPeers, workerWaitView } from '@open-mercato/cezar-api-client/contract/waits'
import { isLiveStatus } from '@open-mercato/cezar-api-client/contract/run-predicates'
import { runTitle } from '@/lib/task-groups'
import type { ApiRun, RunRelationships, WorkerCompletionWait, WorkerDestroyView, WorkerDestroyWork, WorkerInspection } from '@open-mercato/cezar-api-client'

import { ApiError } from '@/api/client'
import { useDestroyWorker, useRunRelationships, useRuns } from '@/api/queries'
import { Button } from '@/components/ui/button'
import { Link } from '@/lib/project-router'
import { cn } from '@/lib/utils'
import { relativeIn } from '@/lib/format-relative'
import { useNow } from '@/lib/use-now'
import { clockOf, fullTimeOf } from '@/routes/activity/activity-format'

import { activityTaskPath } from './activity-route'
import { ActivityRow } from './run-activity-row'
import { listsWorkers as recordListsWorkers, ownsDirectory } from '@open-mercato/cezar-api-client/contract/delegation'

/** The run's own delegation metadata, and the wait note's half of it — read off `ApiRun` so the
 *  Workers section and dock header never drift from whichever schema the record actually carries. */
type Delegation = NonNullable<ApiRun['delegation']>
type DelegationWait = NonNullable<Exclude<Delegation, { role: 'invalid' }>['wait']> | WorkerCompletionWait

/** Whether the run's page has a Workers section: a root, and a worker that holds a spawn grant. */
export function listsWorkers(run: ApiRun): boolean {
  return recordListsWorkers(run.delegation)
}

/** The worker ids this run is known to link, newest receipts first — the durable list that survives a
 *  failed or offline relationships lookup (a fetched-only list would blink the links away). */
export function workerIdsOf(metadata: Delegation | undefined, data: RunRelationships | undefined): string[] {
  const known = metadata?.role === 'root' ? metadata.receipts.map(receipt => receipt.workerId).reverse() : []
  // #816: receipts are bounded by the 1,024 creation ceiling, so nothing is sliced away here.
  return [...new Set([...known, ...(data?.workers ?? []).map(worker => worker.workerId)])]
}

/** Whether the relationships answer lists this worker as supervised by `runId`: a root's family
 *  also holds the workers that its workers started, which their own supervisor's page lists. */
export function supervisedBy(worker: WorkerInspection, runId: string): boolean {
  return (worker.supervisorRunId ?? worker.parentRunId) === runId
}

/** Whether a Workers row opens its task inside Activity (hearsay-tools/squawk#4713): a supervised
 *  task does; a sub-worker, and a receipt the answer does not list, keep their link to their own
 *  page. While the answer loads, the run's own receipt names the supervisor, so the link does not
 *  change under the pointer when the answer arrives (hearsay-tools/squawk#5223). */
export function opensInActivity({ run, id, worker, loading }: { run: ApiRun; id: string; worker: WorkerInspection | undefined; loading: boolean }): boolean {
  if (worker) return supervisedBy(worker, run.id)
  if (!loading || run.delegation?.role !== 'root') return false
  const receipt = run.delegation.receipts.find(candidate => candidate.workerId === id)
  // A receipt whose history was deleted is not listed in the answer, so it keeps its own page.
  return receipt !== undefined && receipt.deletion === undefined && (receipt.supervisorRunId ?? run.id) === run.id
}

/** A supervised task of `runId` that the relationships answer lists (hearsay-tools/squawk#4713). */
export function findSupervisedTask(data: RunRelationships, runId: string, taskId: string): WorkerInspection | undefined {
  return data.workers.find(worker => worker.workerId === taskId && supervisedBy(worker, runId))
}

/** A related run's title from the run list or the relationships answer, which names the runs the
 *  run list leaves out (#864). */
export function useRelatedRunTitle(data: RunRelationships | undefined) {
  const runs = useRuns()
  return (id: string) => {
    const record = runs.data?.find(candidate => candidate.id === id) ?? data?.titles?.find(candidate => candidate.id === id)
    return record ? <CodedTitle code={record.squawkCode} title={runTitle(record)} /> : undefined
  }
}

/**
 * The Workers section's verdict for the dock header (#402), in three values because the
 * header has three things to say:
 *
 * - `complete` — every linked worker settled well. `cancelled` counts: someone stopped that
 *   worker on purpose and the run carried on, exactly as `planCounts` leaves cancelled
 *   entries out of its total. A done parent whose only oddity was a cancelled worker used to
 *   read "In progress" forever, which is the report this split answers.
 * - `pending` — an answer is on its way: the lookup is in flight, or a worker is queued,
 *   running, waiting or parked at its review gate. Unknown is deliberately not complete;
 *   claiming it would flip the green line under the reader.
 * - `unknown` — no answer is coming: the lookup failed, or it is paused offline with nothing
 *   cached. Distinct from `pending` because nothing further arrives on its own, so a header
 *   that read "In progress" for a pending lookup would keep saying it after the run ended.
 * - `issue` — settled badly and will not change again: a worker that failed, or a receipt
 *   whose record is gone. Not complete, but not in progress either.
 *
 * It lives here because `workerIdsOf` does: receipts outlive a failed lookup, and the dock
 * must judge the same id set the section lists.
 */
export type WorkersVerdict = 'complete' | 'pending' | 'unknown' | 'issue'

export function useWorkersVerdict(run: ApiRun): WorkersVerdict {
  const metadata = run.delegation
  // Every run that shows a Workers section is judged by the workers it lists.
  const delegated = listsWorkers(run)
  const query = useRunRelationships(run.id, { enabled: delegated })
  if (!delegated || !metadata) return 'complete'
  if (!query.isSuccess) return query.isError || query.fetchStatus === 'paused' ? 'unknown' : 'pending'
  const workers = new Map(query.data.workers.map(worker => [worker.workerId, worker]))
  const verdicts = workerIdsOf(metadata, query.data).map(id => {
    const status = workers.get(id)?.status
    if (status === 'done' || status === 'cancelled') return 'complete'
    // A record that never arrived is gone for good; a live status still moves.
    if (status === undefined || status === 'failed') return 'issue'
    return 'pending'
  })
  if (verdicts.includes('pending')) return 'pending'
  return verdicts.includes('issue') ? 'issue' : 'complete'
}

/** Whether a root has a queued, running or waiting worker, from the relationships answer the dock
 *  already loads. False while it loads or fails, so Stop stays hidden then (hearsay-tools/squawk#3360). */
export function useWorkersLive(run: ApiRun): boolean {
  const query = useRunRelationships(run.id, { enabled: run.delegation?.role === 'root' })
  return query.isSuccess && query.data.workers.some(worker => isLiveStatus(worker.status))
}

/**
 * The **Workers** row of the Session activity accordion (#402, mockups `pasted-2/3.png`): relationships
 * rendered as one accordion section — `Workers · 2 linked · 1 done · 1 cancelled`, opening
 * to a row per worker with its status and a jump control to the worker task.
 *
 * It builds its own `ActivityRow` rather than handing the dock a body, because the meter in
 * the head is fetched data: only the component holding the query knows it. The dock still owns
 * the open state, so one map remembers every section of a run.
 */
export function WorkerActivitySection({ run, open, onToggle, onOpenTask }: {
  run: ApiRun
  open: boolean
  onToggle: () => void
  /** Called when a supervised task's row is followed to its view inside Activity: the Activity
   *  popover closes (hearsay-tools/squawk#4713). */
  onOpenTask?: (() => void) | undefined
}) {
  const query = useRunRelationships(run.id)
  const titleOfRun = useRelatedRunTitle(query.data)
  const desktop = useIsDesktop()
  const metadata = run.delegation
  const workers = new Map(query.data?.workers.map(worker => [worker.workerId, worker]))
  const ids = workerIdsOf(metadata, query.data)
  // A worker wait is a wait-list entry (hearsay-tools/cezarion#1235). Squawk's completion wait, which
  // has no deadline, comes first, as it did from `delegation.wait` (hearsay-tools/cezarion#1301).
  const wait = completionWaitView(run) ?? workerWaitView(run)
  const dependencyLabel = wait ? workerDependencyLabel(run, wait) : undefined
  const titleOf = (id: string) => titleOfRun(id) ?? `worker ${id.slice(0, 8)}`
  const shownStatus = useShownWorkerStatus()
  return (
    <ActivityRow
      slot="workers"
      icon={<GitBranchIcon className="size-4" />}
      title="Workers"
      meta={workerMeta({ ids, workers, desktop, query })}
      aside={query.data?.capacity ? <CapacityNote capacity={query.data.capacity} /> : undefined}
      open={open}
      onToggle={onToggle}
    >
      <div aria-label="Task relationships" className="min-w-0 text-[13px] text-muted-foreground" role="group">
        {query.data?.capacity && query.data.capacity.outstanding >= query.data.capacity.limit
          ? <p role="status" className="px-1 py-1">All worker slots are in use. Clean up finished workers to free a slot.</p> : null}
        {wait ? <WaitNote wait={wait} dependencyLabel={dependencyLabel} /> : null}
        {ids.length > 0 ? (
          <ul className="grid max-h-64 min-w-0 gap-0.5 overflow-y-auto">
            {ids.map(id => {
              const worker = workers.get(id)
              const shown = worker ? shownStatus(worker) : undefined
              const status = shown ? workerStatusLabel(shown) : query.isSuccess ? 'Record unavailable or deleted' : 'Status unavailable'
              const inPlace = opensInActivity({ run, id, worker, loading: query.isPending })
              return (
                <li key={id} data-slot="worker-item" data-status={worker?.status} className="min-w-0">
                  <Link
                    to={inPlace ? activityTaskPath(run.id, id) : `/tasks/${id}`}
                    aria-label={`Worker task ${id}`}
                    onClick={inPlace ? onOpenTask : undefined}
                    className="group flex min-h-tap min-w-0 items-center gap-2.5 rounded-md px-1 text-foreground hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    <WorkerGlyph status={shown} />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate">{titleOfRun(id) ?? `Worker ${id.slice(0, 8)}`}</span>
                      {worker?.supervisorRunId && worker.supervisorRunId !== run.id ? <span data-slot="worker-supervisor" className="block truncate text-xs text-muted-foreground">Started by {titleOf(worker.supervisorRunId)}</span> : null}
                    </span>
                    <span className={cn('max-w-[45%] shrink-0 truncate text-xs', workerStatusTone(shown))}>{status}</span>
                    {inPlace ? null : <ArrowUpRightIcon aria-hidden className="size-3.5 shrink-0 text-soft-foreground" />}
                  </Link>
                  {worker ? <CleanUpWorker parentRunId={run.id} worker={worker} /> : null}
                  {worker?.destroy ? <Cleanup state={worker.destroy} /> : null}
                </li>
              )
            })}
          </ul>
        ) : listsWorkers(run) && query.isSuccess ? <p className="px-1 py-1">No workers</p> : null}
        {query.fetchStatus === 'paused' ? <p role="status" className="px-1 py-1">Offline — relationship details will refresh when connected.</p>
          : query.isPending ? <p role="status" className="px-1 py-1">Loading relationships…</p> : null}
        {query.isError ? <div className="flex flex-wrap items-center gap-2 px-1 py-1">
          <p role="status">Could not load relationships. Known task links are retained.</p>
          <Button variant="outline" onClick={() => void query.refetch()}>Retry relationships</Button>
        </div> : null}
      </div>
    </ActivityRow>
  )
}

/** The parked note's wording. The count covers every open worker wait, as the Activity row's does
 *  (hearsay-tools/cezarion#2588); a request to a peer task reads "waiting on replies"
 *  (hearsay-tools/cezarion#1995). */
export function workerDependencyLabel(run: ApiRun, wait: DelegationWait): string | undefined {
  const metadata = run.delegation
  if (!metadata || metadata.role === 'invalid') return undefined
  return workersWaitingLabel(run) ?? workerWaitLabel(metadata.role, wait, 'requestIds' in wait && requestsToPeers(metadata, wait.requestIds))
}

/** `2 linked · 1 done · 1 cancelled` on a desktop row; the bare odometer when the row is narrow
 *  (the phone mockup shows `2 linked` alone). Zero-count outcomes are left out rather than
 *  spelled `0 failed`, and a list that has not arrived says so instead of claiming none. */
function workerMeta({
  ids,
  workers,
  desktop,
  query,
}: {
  ids: string[]
  workers: Map<string, WorkerInspection>
  desktop: boolean
  query: { isSuccess: boolean; isError: boolean; isPending: boolean }
}): string {
  if (ids.length === 0) {
    if (query.isError) return 'Unavailable'
    if (query.isPending) return 'Linking…'
    return 'No workers'
  }
  const linked = `${ids.length} linked`
  if (!desktop) return linked
  const tally = new Map<string, number>()
  for (const id of ids) {
    const status = workers.get(id)?.status
    if (status !== undefined) tally.set(status, (tally.get(status) ?? 0) + 1)
  }
  const parts = [...tally.entries()].map(([status, count]) => `${count} ${status}`)
  return [linked, ...parts].join(' · ')
}

/**
 * A worker's status as the cockpit shows it. `waiting` splits by what the worker waits on: a
 * worker whose own run asks for a person (a question, a permission) is `needs-you`, in the amber
 * of every Needs you; a worker parked on a timer, a check or its parent's reply stays `waiting`,
 * in the working violet Live Activity paints it with (hearsay-tools/squawk#5107). The server's
 * status enum is unchanged.
 */
export type ShownWorkerStatus = WorkerInspection['status'] | 'needs-you'

/** `run` is the worker's own run, when the run list or its detail holds it. Without it, a waiting
 *  worker stays `waiting`: amber is only for attention the record shows. */
export function shownWorkerStatus(status: WorkerInspection['status'], run: AttentionInput | undefined): ShownWorkerStatus {
  return status === 'waiting' && run !== undefined && rungNeedsYou(deriveAttention(run).rung) ? 'needs-you' : status
}

/** `shownWorkerStatus` over the run list, which holds the family's worker runs. */
export function useShownWorkerStatus(): (worker: WorkerInspection) => ShownWorkerStatus {
  const runs = useRuns()
  return worker => shownWorkerStatus(worker.status, runs.data?.find(candidate => candidate.id === worker.workerId))
}

/** The worker row's glyph — shape first, color second, matching the canonical status model. */
export function WorkerGlyph({ status }: { status?: ShownWorkerStatus | undefined }) {
  const base = 'size-[15px] shrink-0'
  if (status === 'done') return <CircleCheckIcon aria-hidden className={cn(base, 'text-semantic-green')} />
  if (status === 'failed') return <CircleXIcon aria-hidden className={cn(base, 'text-semantic-red')} />
  if (status === 'cancelled') return <CircleSlashIcon aria-hidden className={cn(base, 'text-soft-foreground')} />
  if (status === 'review') return <EyeIcon aria-hidden className={cn(base, 'text-semantic-info')} />
  if (status === 'needs-you') return <CircleDotIcon aria-hidden className={cn(base, 'text-semantic-amber')} />
  if (status === 'waiting') return <CircleDotIcon aria-hidden className={cn(base, 'text-semantic-violet')} />
  if (status === 'running') {
    return (
      <LoaderCircleIcon
        role="status"
        aria-label="Worker running"
        className={cn(base, 'animate-spin stroke-status-running motion-reduce:animate-none')}
      />
    )
  }
  return <CircleIcon aria-hidden className={cn(base, 'text-soft-foreground')} />
}

export function workerStatusLabel(status: ShownWorkerStatus): string {
  return status === 'needs-you' ? 'Needs you' : rawRunStatusLabel(status)
}

export function workerStatusTone(status?: ShownWorkerStatus): string {
  if (status === 'done') return 'text-semantic-green'
  if (status === 'failed') return 'text-semantic-red'
  if (status === 'review') return 'text-semantic-info'
  if (status === 'needs-you') return 'text-semantic-amber'
  if (status === 'waiting') return 'text-semantic-violet'
  return 'text-muted-foreground'
}

/** Format a wait deadline as local wall-clock time plus a relative countdown, or overdue once past.
 *  Invalid timestamps fall back to the raw string (hearsay-tools/squawk#4854). */
function formatWaitDeadline(deadline: string, now: number): string {
  const at = Date.parse(deadline)
  if (Number.isNaN(at)) return deadline
  return `${clockOf(deadline)} (${at > now ? relativeIn(now, at) : 'overdue'})`
}

/** A wait's deadline, rendered with a machine-readable `dateTime` and full local tooltip, ticking
 *  on the slow clock so the countdown stays true while the task sits open. */
export function WaitDeadline({ deadline }: { deadline: string }) {
  const now = useNow(30_000)
  const valid = !Number.isNaN(Date.parse(deadline))
  return (
    <time
      dateTime={deadline}
      title={fullTimeOf(deadline)}
      className={cn('tabular-nums', valid && 'whitespace-nowrap')}
    >
      {formatWaitDeadline(deadline, now)}
    </time>
  )
}

export function WaitNote({ wait, dependencyLabel }: { wait: DelegationWait; dependencyLabel: string | undefined }) {
  return <p className="px-2 break-words">
    {wait.phase === 'parked' && dependencyLabel ? canonicalRungLabel('waiting-on-workers', dependencyLabel)
      : 'requestIds' in wait && wait.requestIds ? (wait.phase === 'parked' ? 'Waiting for request replies' : wait.phase === 'wake-pending'
      ? 'Conversation update queued for this task' : 'Request wait registered — the agent is finishing its turn')
      : wait.phase === 'parked' ? 'Waiting for workers' : wait.phase === 'wake-pending'
      ? 'Worker update queued for the parent' : 'Worker wait registered — the agent is finishing its turn'}.
    {'deadline' in wait ? <>{' '}Deadline: <WaitDeadline deadline={wait.deadline} /></>
      : ` No deadline: Squawk wakes this task when they have all settled.`}
  </p>
}

/** General wait details show open worker waits. A resolved worker wait still owes its update. */
export function hasWorkerWaitDetails(run: ApiRun): boolean {
  return run.delegation?.role === 'worker' && workerWaitView(run)?.phase === 'wake-pending'
}

export function WorkerWaitDetails({ run }: { run: ApiRun }) {
  const wait = workerWaitView(run)
  return run.delegation?.role === 'worker' && wait?.phase === 'wake-pending'
    ? <WaitNote wait={wait} dependencyLabel={workerWaitLabel('worker', wait)} /> : null
}

/**
 * The parent's worker capacity (#816): outstanding allocations against the fixed limit. A
 * slot comes back only when a worker's cleanup is verified complete, so at the limit the note
 * names the one recovery a human has here — cleaning up finished workers.
 */
export function CapacityNote({ capacity }: { capacity: NonNullable<RunRelationships['capacity']> }) {
  return <span data-slot="worker-capacity" role="status" aria-label={`Worker capacity: ${capacity.outstanding} of ${capacity.limit} in use`}
    className="ms-auto shrink-0 whitespace-nowrap text-[13px] font-normal text-muted-foreground tabular-nums">
    {capacity.outstanding} of {capacity.limit} in use
  </span>
}

const SETTLED = new Set<WorkerInspection['status']>(['review', 'done', 'failed', 'cancelled'])

/**
 * Verified cleanup of one settled worker through the human destroy route (#816). Offered only
 * once the worker has stopped and until its cleanup is proven complete. Cleanup removes the
 * worker's worktree AND branch — work a reviewer may not have read yet — so it takes an inline
 * confirmation. A worker that runs in its parent's worktree has neither, and the text says so. Its result is checkpointed first, and it never accepts a review gate. A refusal
 * is reported in the server's own words, because some (history deletion under way) cannot be
 * fixed by clicking again. A refusal to delete uncommitted changes or unlanded commits names
 * them and offers one more step that deletes them (hearsay-tools/squawk#3553).
 */
/** Whether a worker has stopped and its cleanup is not proven complete: the clean up offer. */
export function offersCleanUp(worker: WorkerInspection): boolean {
  return SETTLED.has(worker.status) && !(worker.destroy?.phase === 'complete' && worker.destroy.remaining.length === 0)
}

/** `compact`: at rest the offer is one icon button at the row's end; the confirmation and a
 *  refusal take a line of their own (`data-state="open"`). */
export function CleanUpWorker({ parentRunId, worker, compact = false }: { parentRunId: string; worker: WorkerInspection; compact?: boolean }) {
  const destroy = useDestroyWorker(parentRunId)
  const [confirming, setConfirming] = useState(false)
  if (!offersCleanUp(worker)) return null
  const short = worker.workerId.slice(0, 8)
  // A destroy already under way retries on its own; this runs one now and restarts its backoff (hearsay-tools/cezarion#879).
  const retrying = !!worker.destroy && worker.destroy.phase !== 'complete'
  const work = destroy.error instanceof ApiError ? destroy.error.work : undefined
  const atRest = !confirming && !destroy.isError
  return <div data-slot="worker-clean-up" data-state={atRest ? 'rest' : 'open'} className={cn('flex min-w-0 flex-wrap items-center gap-2 px-1', compact && (atRest ? 'shrink-0' : 'basis-full pb-1'))}>
    {confirming ? <>
      <span className="break-words text-xs">{ownsDirectory(worker.workspace)
        ? 'Removes this worker\'s worktree and branch. Its result is saved first.'
        : 'Stops this worker and frees its slot. It runs in this task\'s worktree, so no worktree or branch is removed. Its result is saved first.'}</span>
      <Button
        variant="danger-ghost"
        size="sm"
        aria-label={`Confirm clean up of worker ${short}`}
        onClick={() => { setConfirming(false); destroy.mutate({ workerId: worker.workerId }) }}
      >
        Clean up
      </Button>
      <Button variant="outline" size="sm" onClick={() => setConfirming(false)}>Cancel</Button>
    </> : <CleanUpTrigger icon={compact && atRest} retrying={retrying} pending={destroy.isPending} short={short} onPress={() => setConfirming(true)} />}
    {destroy.isError && !confirming ? <span role="status" className="break-words text-xs">{work
      ? `Cleanup stopped: this worker holds ${describeWork(work)}. Land or commit what you need first, or discard it.`
      : `Cleanup did not finish: ${destroy.error.message}`}</span> : null}
    {work && !confirming && !destroy.isPending ? <Button
      variant="danger-ghost"
      size="sm"
      aria-label={`Discard work and clean up worker ${short}`}
      onClick={() => destroy.mutate({ workerId: worker.workerId, discardWork: true })}
    >
      Discard work and clean up
    </Button> : null}
  </div>
}

/** The clean up offer at rest: a labelled button, or the icon button of a compact row. */
function CleanUpTrigger({ icon, retrying, pending, short, onPress }: { icon: boolean; retrying: boolean; pending: boolean; short: string; onPress: () => void }) {
  const label = retrying ? 'Retry clean up' : 'Clean up'
  return (
    <Button
      variant={icon ? 'ghost' : 'outline'}
      size={icon ? 'icon-sm' : 'sm'}
      aria-label={`${label} ${retrying ? 'of ' : ''}worker ${short}`}
      title={icon ? label : undefined}
      disabled={pending}
      onClick={onPress}
    >
      {icon ? <Trash2Icon aria-hidden className="size-4" /> : pending ? 'Cleaning up…' : label}
    </Button>
  )
}

const plural = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`

/** The work a refused cleanup would have deleted, as one phrase. */
function describeWork(work: WorkerDestroyWork): string {
  return [
    ...(work.uncommittedFiles ? [plural(work.uncommittedFiles, 'uncommitted file', 'uncommitted files')] : []),
    ...(work.commits ? [`${plural(work.commits, 'commit', 'commits')} no other branch reaches`] : []),
  ].join(' and ')
}

/**
 * Teardown, reported only when there is something to report (#402 feedback). A cleanup that
 * reached `complete` with nothing remaining and no error is the expected end of every
 * destroyed worker, so a line saying so appeared on every worker row and carried no
 * information — it just pushed the rows that DO carry some off the first screen.
 *
 * A pending cleanup retries on its own, backing off to hourly; once its retries see nothing
 * change it needs attention (hearsay-tools/cezarion#879). The line says which, when the next check is, and that
 * Retry clean up tries at once.
 */
export function hasCleanupDetails(state: WorkerDestroyView | undefined): state is WorkerDestroyView {
  return state !== undefined && (state.phase !== 'complete' || state.remaining.length > 0 || state.error !== undefined)
}

export function Cleanup({ state }: { state: WorkerDestroyView }) {
  if (!hasCleanupDetails(state)) return null
  const retry = state.phase === 'complete' ? undefined : state.retry
  const next = retry && <NextCheck at={retry.nextAt} />
  return <p className="px-2 pb-2 break-words">
    {retry?.needsAttention ? 'Cleanup needs attention' : state.phase === 'incomplete' ? 'Cleanup incomplete' : state.phase === 'complete' ? 'Cleanup complete' : `Cleanup ${state.phase}`}
    {state.remaining.length ? ` — remaining: ${state.remaining.join(', ')}` : ''}
    {state.error ? ` — ${retry ? state.error.replace(/\.$/, '') : state.error}` : ''}
    {retry?.needsAttention ? <>. Nothing changed after {retry.attempts} automatic attempts; checking hourly, next check {next}. Retry clean up to try now.</>
      : retry ? <>. Retrying automatically, next attempt {next}.</> : null}
  </p>
}

/** When a retrying cleanup checks next. It re-renders on the slow clock, since an hourly retry writes
 * nothing in between; only a row with a pending retry mounts one, however large the family. */
function NextCheck({ at }: { at: string }) {
  const now = useNow(30_000)
  return <time dateTime={at} title={new Date(at).toLocaleString()}>{relativeIn(now, Date.parse(at))}</time>
}
