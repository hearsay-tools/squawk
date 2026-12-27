import { useMutation, useQueryClient } from '@tanstack/react-query'
import { RotateCcwIcon } from 'lucide-react'
import { useEffect } from 'react'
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
import { useAskAnswer } from '@/routes/task-thread/ask-answer'
import { ReviewPanel } from '@/routes/task-thread/review-panel'
import { useFinishRun } from '@/routes/task-thread/use-finish-run'
import { useDecisionDraft } from './decision-drafts'

function Reply({
  run,
  projectId,
  prompt,
  onResolved,
}: {
  run: ApiRun
  projectId: string
  prompt: string
  onResolved: () => void
}) {
  const delivery = useAskAnswer(run, projectId)
  const finish = useFinishRun(run.id, { projectId, onSuccess: onResolved })
  const { draft, update, clear } = useDecisionDraft(projectId, run.id, 'reply', run.createdAt)
  const text = draft.replyText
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
    <div data-slot="quick-reply" className="flex flex-col gap-3 rounded-lg border border-border bg-card p-3.5">
      <p className="text-[13px] text-foreground">{prompt}</p>
      <Textarea
        aria-label="Reply to task"
        placeholder="Write your reply…"
        rows={3}
        value={text}
        disabled={delivery.isPending || delivery.blockedBy !== undefined}
        onChange={(event) => update(previous => ({ ...previous, replyText: event.target.value }))}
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
            onClick={() => finish.mutate()}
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
}: {
  record: { projectId: string; runId: string; blockingReason: string }
  run: ApiRun
  onResolved: () => void
}) {
  const queryClient = useQueryClient()
  const delivery = useAskAnswer(run, record.projectId)
  const { draft, update, clear } = useDecisionDraft(record.projectId, record.runId, 'failed', run.createdAt)
  const retryNote = draft.retryNote
  const archive = useMutation({
    mutationFn: () => archiveRun(runAddress(record.runId, { projectId: record.projectId }), true),
    onSuccess: () => {
      toast('Failed task archived.')
      void queryClient.invalidateQueries({ queryKey: queryKeys.runs.list(record.projectId) })
      onResolved()
    },
    onError: (error: Error) => toast(error.message, { tone: 'danger' }),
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
  const errorMessage = run.error ?? record.blockingReason
  return (
    <div data-slot="failed-triage" className="flex flex-col gap-3">
      <div className="rounded-lg border border-danger/40 bg-card-2 p-3.5">
        <p className="text-xs font-semibold text-signal-word-red">Failure details</p>
        <pre className="mt-2 overflow-x-auto font-mono text-xs whitespace-pre-wrap text-foreground">
          {errorMessage}
        </pre>
      </div>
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
            onChange={(event) => update(previous => ({ ...previous, retryNote: event.target.value }))}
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
          onClick={() => archive.mutate()}
        >
          <ArchiveIcon aria-hidden="true" className="size-3.5" />
          Archive
        </Button>
      </div>
    </div>
  )
}

export function StateDecision({ projectId, runId, row, onResolved }: {
  projectId: string
  runId: string
  row: NeedsYouRow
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
  const current = needsYouGroups([toRunSummary(run)])[0]?.rows.some(item => item.id === row.id)
  if (!current) return <p role="status">This no longer needs you</p>
  if (row.kind === 'review') return <ReviewPanel run={run} projectId={projectId} onResolved={onResolved} />
  if (row.kind === 'failed') {
    return <Failure record={{ projectId, runId, blockingReason: row.title }} run={run} onResolved={onResolved} />
  }
  return <Reply run={run} projectId={projectId} prompt={row.title} onResolved={onResolved} />
}
