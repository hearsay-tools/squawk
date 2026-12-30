import { ApiError } from '@/api/client'
import { useServerOffline } from '@/api/server-connection'
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import type { ApiRun } from '@open-mercato/cezar-api-client'
import { asksQuestion } from '@open-mercato/cezar-api-client/contract/waits'
import { BesideProjectScope } from '@/api/project-scope-context'
import { useProjectRun, useRunRelationships } from '@/api/queries'
import type { RunAddress } from '@/api/run-address'
import { useRunHistory } from '@/api/run-history'
import { Button } from '@/components/ui/button'
import { deriveAttention } from '@/lib/attention'
import { listsWorkers } from '@/routes/task-thread/run-relationships'
import { showsReviewGate } from '@/routes/task-thread/review-gate'
import { openQuestionCountOf, pendingThreadAsk, pinnedThreadAsk } from '@/routes/task-thread/session-transcript'
import { reduceThreadOnce } from '@/routes/task-thread/shared-thread'
import { TaskFactRows } from '@/routes/task-thread/thread-facts-column'
import { ThreadComposer, useThreadComposerActions } from '@/routes/task-thread/thread-composer'
import type { ThreadState } from '@/routes/task-thread/thread-state'
import { runTitle } from '@/lib/task-groups'
import { useFlightStop } from './flight-stop'
import type { FlightRow } from './flight-model'

/** Draws the facts around the rows of the full record. Without them it draws those of the list. */
type DrawFacts = (loaded?: { run: ApiRun; rows: ReactNode }) => ReactNode

interface LoadedProps {
  run: ApiRun; address: RunAddress; title: string; updating: boolean; read: () => Promise<ApiRun | undefined>
}

/** Read the same history as Session, without visiting the thread or marking it read. */
function LoadedTask({ facts, ...props }: LoadedProps & { facts: DrawFacts }) {
  const { run, address } = props
  const history = useRunHistory(address.runId, address.projectId)
  const active = run.status === 'running'
  const thread = reduceThreadOnce(history.visibleEvents, active)
  const current = reduceThreadOnce(history.currentEvents, active)
  // The list already counts the workers. Keep its rows until the first answer about
  // the family, also a failed one: the rows read again as they mount, and must stay through that read.
  const family = useRunRelationships(run.id, { enabled: listsWorkers(run) })
  return <>
    {facts(family.isLoading && !family.isFetchedAfterMount ? undefined : {
      run, rows: <TaskFactRows run={run} thread={thread} currentThread={current} currentComplete={history.currentComplete} />,
    })}
    <MessageField {...props} history={history} thread={thread} current={current} />
  </>
}

function MessageField({ history, thread, current, ...props }: LoadedProps & {
  history: ReturnType<typeof useRunHistory>; thread: ThreadState; current: ThreadState
}) {
  const { run, address } = props
  const ask = pinnedThreadAsk(history, current, run)
  const hasOpenQuestion = openQuestionCountOf(run, ask, current) > 0
  const needsAnswer = pendingThreadAsk(history, current, run).transcriptAsk || asksQuestion(run)
  const actions = useThreadComposerActions(run, address, 'lock')
  const { canStop, stopAction, dialog } = useFlightStop({ ...props, action: actions.stopAction })
  if (showsReviewGate(run, hasOpenQuestion)) return null
  return <>
    <ThreadComposer {...actions} run={run} thread={thread} attention={deriveAttention(run)}
      hasOpenQuestion={hasOpenQuestion} needsAnswer={needsAnswer} composerHidden={false}
      canStop={canStop} stopAction={stopAction} />
    {dialog}
  </>
}

/** Only a transport failure or a gateway outage can extend a confirmed read. A cache entry from before
 * this lock opened, a different id or a server refusal never authorizes the field. */
function useConfirmedRun(detail: ReturnType<typeof useProjectRun>, id: string) {
  const offline = useServerOffline()
  const { data, isFetchedAfterMount, isSuccess, error, refetch } = detail
  const confirmed = useRef<ApiRun | undefined>(undefined)
  const lostRead = useRef<Error | null>(null)
  const matched = isFetchedAfterMount && data?.id === id
  // A proxy can answer for the lost server. A project refusal (including 503) still wins.
  const unreachable = error instanceof ApiError && [0, 502, 504].includes(error.status)
  useLayoutEffect(() => {
    if (!matched || (error && !unreachable)) confirmed.current = undefined
    else if (isSuccess) confirmed.current = data
    if (offline && unreachable) lostRead.current = error
    else if (error !== lostRead.current) lostRead.current = null
    else if (!offline && error) void refetch({ cancelRefetch: false })
  }, [data, error, isSuccess, matched, offline, refetch, unreachable])
  if (!matched) return undefined
  if (isSuccess) return data
  return unreachable && (offline || lostRead.current === error) ? confirmed.current : undefined
}

/** A cached detail is not permission to write. Each new lock needs its own successful read. */
function TaskDetail({ row, facts }: { row: FlightRow; facts: DrawFacts }) {
  const address = { projectId: row.projectId, runId: row.run.id }
  const detail = useProjectRun(address.projectId, address.runId, true, { staleTime: 0, refetchOnMount: 'always' })
  const run = useConfirmedRun(detail, address.runId)
  // The summary and the detail can arrive in either order. Like Session, send with the last
  // confirmed record. Keep the editor mounted. One trailing read covers a lost detail event.
  const updating = detail.isSuccess && run?.id === address.runId &&
    (run.status !== row.run.status || run.archived !== row.run.archived)
  const { refetch } = detail
  useEffect(() => {
    if (!updating) return
    const timer = setTimeout(() => void refetch({ cancelRefetch: false }), 1_000)
    return () => clearTimeout(timer)
  }, [updating, refetch, row.run.status, row.run.archived])
  if (detail.isPending || !detail.isFetchedAfterMount) return <>{facts()}<p role="status">Loading task details…</p></>
  if (!run) {
    return <>
      {facts()}
      <p role="alert">Could not confirm task details. <Button variant="outline" size="sm" onClick={() => void detail.refetch()}>Retry</Button></p>
    </>
  }
  return <BesideProjectScope projectId={address.projectId}>
    <LoadedTask facts={facts} run={run} address={address} title={runTitle(row.run)} updating={updating} read={async () => {
      const result = await refetch()
      if (result.isError) throw result.error
      return result.data
    }} />
  </BesideProjectScope>
}

/** The lock changes immediately. Only a task the user rests on starts detail and history reads. */
export function FlightDetail({ row, facts }: { row: FlightRow; facts: DrawFacts }) {
  const [ready, setReady] = useState(false)
  useEffect(() => {
    const timer = setTimeout(() => setReady(true), 150)
    return () => clearTimeout(timer)
  }, [])
  return ready ? <TaskDetail row={row} facts={facts} /> : facts()
}
