import { useMutation, useQueryClient } from '@tanstack/react-query'
import { RotateCcwIcon } from 'lucide-react'
import { useEffect, useLayoutEffect } from 'react'
import type { ApiRun } from '@open-mercato/cezar-api-client'
import { toRunSummary } from '@open-mercato/cezar-api-client/contract/runs'
import { archiveRun } from '@/api/client'
import { onLiveReconcile } from '@/api/live-coordinator'
import { queryKeys, useProjectRun } from '@/api/queries'
import { runAddress } from '@/api/run-address'
import { dropFinishVerdict } from '@/api/run-detail-refresh'
import { ArchiveIcon } from '@/components/design-icons'
import { Button } from '@/components/ui/button'
import { Textarea } from '@/components/ui/textarea'
import { toast } from '@/components/ui/toaster'
import { needsYouGroups, type NeedsYouRow } from '@/lib/needs-you-model'
import { DecisionWrite, useDecisionMutation } from '@/lib/decision-write'
import { useDecisionDelivery } from './decision-delivery'
import { ReviewPanel } from '@/routes/task-thread/review-panel'
import { useFinishRun } from '@/routes/task-thread/use-finish-run'
import { runTitle } from '@/lib/task-groups'
import { stateVersion, useDecisionDraft } from '@/lib/decision-drafts'

function Reply({
  run,
  projectId,
  onResolved,
  version,
}: {
  run: ApiRun
  projectId: string
  version: string
  onResolved: () => void
}) {
  const mutate = useDecisionMutation()
  const delivery = useDecisionDelivery(run, projectId)
  const { draft, update, clear } = useDecisionDraft(projectId, run.id, 'reply', version)
  const finish = useFinishRun(run.id, { projectId, onSuccess: () => { clear(); onResolved() } })
  const text = draft.text
  const submit = async () => {
    const trimmed = text.trim()
    if (!trimmed) return
    const error = await delivery.send(trimmed)
    if (error === undefined) {
      clear()
      onResolved()
    }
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

function Failure({
  record,
  run,
  onResolved,
  version,
}: {
  version: string
  record: { projectId: string; runId: string; blockingReason: string }
  run: ApiRun
  onResolved: () => void
}) {
  const queryClient = useQueryClient()
  const mutate = useDecisionMutation()
  const delivery = useDecisionDelivery(run, record.projectId)
  const { draft, update, clear } = useDecisionDraft(record.projectId, record.runId, 'failed', version)
  const retryNote = draft.text
  const archive = useMutation({
    mutationFn: () => archiveRun(runAddress(record.runId, { projectId: record.projectId }), true),
    onSuccess: () => {
      clear()
      toast('Failed task archived.')
      void queryClient.invalidateQueries({ queryKey: queryKeys.runs.list(record.projectId) })
      onResolved()
    },
  })
  const retry = async () => {
    const prompt = retryNote.trim() || 'Continue and resolve the failure.'
    const error = await delivery.send(prompt)
    if (error === undefined) {
      toast('Task resumed.')
      clear()
      onResolved()
    }
  }
  const errorMessage = run.error !== record.blockingReason ? run.error : undefined
  return (
    <div data-slot="failed-triage" className="flex flex-col gap-3">
      {errorMessage ? <div className="rounded-lg border border-danger/40 bg-card-2 p-3.5">
        <p className="text-xs font-semibold text-signal-word-red">Failure details</p>
        <pre className="mt-2 overflow-x-auto font-mono text-xs whitespace-pre-wrap text-foreground">
          {errorMessage}
        </pre>
      </div> : null}
      {delivery.mode !== 'unavailable' ? (
        <div className="flex flex-col gap-2">
          <label htmlFor="retry-note" className="text-xs font-medium text-foreground">
            Retry instruction (optional)
          </label>
          <Textarea
            id="retry-note"
            rows={2}
            placeholder="Leave blank to continue and resolve the failure…"
            value={retryNote}
            disabled={delivery.isPending || delivery.blockedBy !== undefined}
            onChange={(event) => update(previous => ({ ...previous, text: event.target.value }))}
            className="bg-card text-base md:text-[13px]"
          />
          {delivery.reason ? <p className="text-xs text-muted-foreground">{delivery.reason}</p> : null}
          {delivery.error ? <p role="alert" className="text-xs text-semantic-red">{delivery.error}</p> : null}
        </div>
      ) : null}
      <div className="flex flex-wrap items-center gap-2">
        {delivery.mode !== 'unavailable' ? (
          <Button
            type="button"
            size="sm"
            variant="primary"
            disabled={delivery.isPending || delivery.blockedBy !== undefined}
            onClick={() => void retry()}
          >
            <RotateCcwIcon aria-hidden="true" className="size-3.5" />
            Retry task
          </Button>
        ) : null}
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={archive.isPending}
          onClick={() => mutate(archive, undefined)}
        >
          <ArchiveIcon aria-hidden="true" className="size-3.5" />
          Archive
        </Button>
      </div>
    </div>
  )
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

export function StateDecision({ projectId, runId, row, version, onResolved, setDetailStale, dismiss }: DetailNotice & {
  projectId: string
  runId: string
  row: NeedsYouRow
  version: string
  onResolved: () => void
}) {
  const client = useQueryClient()
  const detail = useProjectRun(projectId, runId, true, { staleTime: 0, refetchOnMount: 'always' })
  useEffect(() => onLiveReconcile(() => {
    const queryKey = queryKeys.runs.detail(runId, projectId)
    dropFinishVerdict(client, queryKey)
    return client.invalidateQueries({ queryKey, exact: true })
  }), [client, projectId, runId])
  if (detail.isError) {
    return <div role="alert">Could not load task details. <Button variant="outline" onClick={() => void detail.refetch()}>Retry</Button></div>
  }
  const run = detail.data
  if (!run || !detail.isFetchedAfterMount) return <p role="status">Loading task details…</p>
  const summary = toRunSummary(run)
  const current = needsYouGroups([summary])[0]?.rows.some(item => item.id === row.id)
  if (!current || (row.kind !== 'review' && stateVersion(summary, row.kind) !== version)) return <StaleDetail setDetailStale={setDetailStale} dismiss={dismiss} />
  return <DecisionWrite title={runTitle(run)} identity={[projectId, runId, row.kind, version]}>
    {row.kind === 'review' ? <ReviewPanel run={run} projectId={projectId} onResolved={onResolved} />
      : row.kind === 'failed' ? <Failure record={{ projectId, runId, blockingReason: row.title }} run={run} version={version} onResolved={onResolved} />
      : <Reply run={run} projectId={projectId} version={version} onResolved={onResolved} />}
  </DecisionWrite>
}
