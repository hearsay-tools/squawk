import { useEffect, useLayoutEffect } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import type { ApiRun } from '@open-mercato/cezar-api-client'
import { toRunSummary } from '@open-mercato/cezar-api-client/contract/runs'
import { observedResult } from '@open-mercato/cezar-api-client/contract/run-predicates'
import { archiveRun, formatApiError } from '@/api/client'
import { hostLabelFor } from '@/api/client-core'
import { onLiveReconcile } from '@/api/live-coordinator'
import { useHostScope } from '@/api/project-scope-context'
import { queryKeys, useProjectRun } from '@/api/queries'
import { hostScopedKey, remoteWrite } from '@/api/query-keys'
import { runAddress } from '@/api/run-address'
import { useRunCacheWriter } from '@/api/use-run-cache-writer'
import { dropFinishVerdict } from '@/api/run-detail-refresh'
import { ArchiveIcon } from '@/components/design-icons'
import { DecisionSkeleton } from '@/components/decision-skeleton'
import { Button } from '@/components/ui/button'
import { Textarea } from '@/components/ui/textarea'
import { toast } from '@/components/ui/toaster'
import { needsYouGroups, type NeedsYouRow } from '@/lib/needs-you-model'
import { DecisionWrite, useDecisionMutation } from '@/lib/decision-write'
import { useDecisionDraft } from '@/lib/decision-drafts'
import { placeOf, useRefusal } from '@/lib/refused-notes'
import { ReviewPanel } from '@/routes/task-thread/review-panel'
import { useFinishRun } from '@/routes/task-thread/use-finish-run'
import { isStaleResult, namingStaleTask } from '@/lib/stale-result'
import { runTitle } from '@/lib/task-groups'
import { ContinueForm } from '@/routes/hangar/continue-form'
import { useDecisionDelivery } from './decision-delivery'
import { REMOTE_TASK_REFRESH_MS } from './remote-refresh'
import { stateVersion } from '@/lib/decision-drafts'

function Reply({
  run,
  projectId,
  projectName,
  onResolved,
  version,
}: {
  run: ApiRun
  projectId: string
  projectName: string
  version: string
  onResolved: () => void
}) {
  const mutate = useDecisionMutation()
  const hostId = useHostScope()
  const delivery = useDecisionDelivery(run, projectId)
  const store = useDecisionDraft(projectId, run.id, 'reply', version)
  const { draft, update, clear } = store
  const refusal = useRefusal({ identity: [projectId, run.id, 'reply', version], place: placeOf([hostId && hostLabelFor(hostId), projectName, run.squawkCode]), store })
  const finish = useFinishRun(run.id, { projectId, onSuccess: () => { refusal.end(); clear(); onResolved() } })
  const text = draft.text
  const submit = async () => {
    const trimmed = text.trim()
    if (!trimmed) return
    const settled = refusal.start()
    const error = await delivery.send(trimmed)
    if (error === undefined) {
      clear()
      onResolved()
    } else refusal.refused(delivery.isStaleRefusal?.() ? error : undefined)
    settled()
  }
  return (
    <div data-slot="quick-reply" className="flex flex-col gap-3">
      <Textarea
        aria-label="Reply to task"
        placeholder="Write your reply…"
        rows={3}
        value={text}
        disabled={delivery.isPending || delivery.blockedBy !== undefined}
        onChange={(event) => update(previous => ({ ...previous, text: event.target.value }))}
        className="bg-background text-base md:text-[13px]"
      />
      {delivery.reason ? <p className="text-xs text-muted-foreground">{delivery.reason}</p> : null}
      {delivery.error ? <p role="alert" className="text-xs text-semantic-red">{delivery.error}</p> : null}
      <div className="flex flex-wrap items-center gap-2">
        <Button
          type="button"
          size="sm"
          variant="primary"
          disabled={delivery.isPending || delivery.blockedBy !== undefined || text.trim().length === 0}
          onClick={() => void submit()}
        >
          Send reply
        </Button>
        {run.finishBlocked === null ? (
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={finish.isPending}
            onClick={() => mutate(finish, undefined)}
          >
            Finish task
          </Button>
        ) : null}
      </div>
    </div>
  )
}

/** A failed task that is on Tower because it has an open card. */
function Failure({ run, projectId, projectName, title, version, onResolved }: {
  run: ApiRun
  projectId: string
  projectName: string
  /** What the row says already. */
  title: string
  version: string
  onResolved: () => void
}) {
  const queryClient = useQueryClient()
  const writer = useRunCacheWriter()
  const mutate = useDecisionMutation()
  const hostId = useHostScope()
  const address = runAddress(run.id, { projectId, hostId })
  const store = useDecisionDraft(projectId, run.id, 'failed', version)
  const refusal = useRefusal({ identity: [projectId, run.id, 'failed', version], place: placeOf([hostId && hostLabelFor(hostId), projectName, run.squawkCode]), store })
  const done = (words: string) => {
    store.clear()
    toast(words)
    onResolved()
  }
  const archive = useMutation({
    ...remoteWrite(address),
    mutationFn: (expectedResult: string) => namingStaleTask(runTitle(run), archiveRun(address, true, { expectedResult })),
    onMutate: refusal.start,
    onError: error => {
      const stale = isStaleResult(error)
      refusal.refused(stale ? formatApiError(error) : undefined)
      if (stale) void writer.invalidateAfter('runs', address)
    },
    onSettled: (_answer, _error, _expected, settled) => settled?.(),
    onSuccess: () => {
      done('Failed task archived.')
      if (hostId !== undefined) void writer.invalidateAfter('runs', address)
      else void queryClient.invalidateQueries({ queryKey: queryKeys.runs.list(projectId) })
    },
  })
  return <div data-slot="failed-triage" className="flex flex-col gap-3">
    {run.error && run.error !== title ? <div className="rounded-lg border border-danger/40 bg-card-2 p-3.5">
      <p className="text-xs font-semibold text-signal-word-red">Failure details</p>
      <pre className="mt-2 overflow-x-auto font-mono text-xs whitespace-pre-wrap text-foreground">{run.error}</pre>
    </div> : null}
    <ContinueForm run={run} address={address} draft={store} action="Retry task" onSent={() => done('Task resumed.')}
      onSend={refusal.start} onRefused={(reason, stale) => refusal.refused(stale ? reason : undefined)}>
      <Button type="button" variant="outline" disabled={archive.isPending} onClick={() => mutate(archive, observedResult(run))}>
        <ArchiveIcon aria-hidden="true" className="size-3.5" /> Archive
      </Button>
    </ContinueForm>
  </div>
}

type DetailNotice = { setDetailStale: (shown: boolean) => void; dismiss: () => void }

// Keep observing both reads: a later matching wait must become answerable without a reload.
function StaleDetail({ setDetailStale, dismiss }: DetailNotice) {
  useLayoutEffect(() => {
    setDetailStale(true)
    return () => setDetailStale(false)
  }, [setDetailStale])
  return <div role="status">This no longer needs you <Button size="sm" variant="outline" onClick={dismiss}>Dismiss</Button></div>
}

/** A saved copy shows its text at once, but Finish and Accept wait for the verdict of a new read. */
function withoutFinishVerdict({ finishBlocked: _saved, ...run }: ApiRun): ApiRun {
  return run
}

export function StateDecision({ projectId, projectName, runId, row, version, onResolved, setDetailStale, dismiss }: DetailNotice & {
  projectId: string
  projectName: string
  runId: string
  row: NeedsYouRow
  version: string
  onResolved: () => void
}) {
  const client = useQueryClient()
  const hostId = useHostScope()
  const detail = useProjectRun(projectId, runId, true, { staleTime: 0, refetchOnMount: 'always', remoteRefreshMs: REMOTE_TASK_REFRESH_MS })
  useEffect(() => onLiveReconcile(() => {
    const queryKey = hostScopedKey(hostId, queryKeys.runs.detail(runId, projectId))
    dropFinishVerdict(client, queryKey)
    return client.invalidateQueries({ queryKey, exact: true })
  }), [client, hostId, projectId, runId])
  if (detail.isError) {
    return <div role="alert">Could not load task details. <Button variant="outline" onClick={() => void detail.refetch()}>Retry</Button></div>
  }
  const loading = <DecisionSkeleton label="Loading task details…" />
  if (!detail.data) return loading
  const synced = detail.isFetchedAfterMount
  const run = synced ? detail.data : withoutFinishVerdict(detail.data)
  const summary = toRunSummary(run)
  const current = needsYouGroups([summary])[0]?.rows.some(item => item.id === row.id)
  const matches = stateVersion(summary, row.kind) === version
  if (!synced && !(current && matches)) return loading
  if (!current || (row.kind !== 'review' && !matches)) return <StaleDetail setDetailStale={setDetailStale} dismiss={dismiss} />
  return <DecisionWrite title={runTitle(run)} identity={[projectId, runId, row.kind, version]}>
    {row.kind === 'review' ? <ReviewPanel run={run} projectId={projectId} onResolved={onResolved} />
      : row.kind === 'failed' ? <Failure projectId={projectId} projectName={projectName} title={row.title} run={run} version={version} onResolved={onResolved} />
      : <Reply run={run} projectId={projectId} projectName={projectName} version={version} onResolved={onResolved} />}
  </DecisionWrite>
}
