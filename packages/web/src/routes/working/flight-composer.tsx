import { useEffect, useState } from 'react'
import type { ApiRun } from '@open-mercato/cezar-api-client'
import { asksQuestion } from '@open-mercato/cezar-api-client/contract/waits'
import { BesideProjectScope } from '@/api/project-scope-context'
import { useProjectRun } from '@/api/queries'
import type { RunAddress } from '@/api/run-address'
import { useRunHistory } from '@/api/run-history'
import { Button } from '@/components/ui/button'
import { deriveAttention } from '@/lib/attention'
import { showsReviewGate } from '@/routes/task-thread/review-gate'
import { openQuestionCountOf, pendingThreadAsk, pinnedThreadAsk } from '@/routes/task-thread/session-transcript'
import { reduceThreadOnce } from '@/routes/task-thread/shared-thread'
import { ThreadComposer, useThreadComposerActions } from '@/routes/task-thread/thread-composer'
import { runTitle } from '@/lib/task-groups'
import { useFlightStop } from './flight-stop'
import type { FlightRow } from './flight-model'

/** Read the same history as Session, without visiting the thread or marking it read. */
function MessageField(props: {
  run: ApiRun; address: RunAddress; title: string; updating: boolean; read: () => Promise<ApiRun | undefined>
}) {
  const { run, address } = props
  const history = useRunHistory(address.runId, address.projectId)
  const active = run.status === 'running'
  const thread = reduceThreadOnce(history.visibleEvents, active)
  const current = reduceThreadOnce(history.currentEvents, active)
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

/** A cached detail is not permission to write. Each new lock needs its own successful read. */
function TaskDetail({ row }: { row: FlightRow }) {
  const address = { projectId: row.projectId, runId: row.run.id }
  const detail = useProjectRun(address.projectId, address.runId, true, { staleTime: 0, refetchOnMount: 'always' })
  const run = detail.data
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
  if (detail.isPending || !detail.isFetchedAfterMount) return <p role="status">Loading task details…</p>
  if (detail.isError || !run || run.id !== address.runId) {
    return <p role="alert">Could not confirm task details. <Button variant="outline" size="sm" onClick={() => void detail.refetch()}>Retry</Button></p>
  }
  return <BesideProjectScope projectId={address.projectId}>
    <MessageField run={run} address={address} title={runTitle(row.run)} updating={updating} read={async () => {
      const result = await refetch()
      return result.isSuccess ? result.data : undefined
    }} />
  </BesideProjectScope>
}

/** The lock changes immediately. Only a task the user rests on starts detail and history reads. */
export function FlightComposer({ row }: { row: FlightRow }) {
  const [ready, setReady] = useState(false)
  useEffect(() => {
    const timer = setTimeout(() => setReady(true), 150)
    return () => clearTimeout(timer)
  }, [])
  return ready ? <TaskDetail row={row} /> : null
}
