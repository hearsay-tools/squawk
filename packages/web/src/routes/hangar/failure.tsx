import { useMutation, useQueryClient } from '@tanstack/react-query'
import { RotateCcwIcon } from 'lucide-react'
import type { ApiRun } from '@open-mercato/cezar-api-client'

import { archiveRun } from '@/api/client'
import { queryKeys, useProjectRun } from '@/api/queries'
import { runAddress } from '@/api/run-address'
import { ArchiveIcon } from '@/components/design-icons'
import { Button } from '@/components/ui/button'
import { Textarea } from '@/components/ui/textarea'
import { toast } from '@/components/ui/toaster'
import { useDecisionMutation } from '@/lib/decision-write'
import { useDecisionDraft } from '@/lib/decision-drafts'
import { useDecisionDelivery } from '@/routes/needs-you/decision-delivery'
import { runTitle } from '@/lib/task-groups'

export interface FailureRecord {
  projectId: string
  runId: string
  blockingReason: string
  hostId?: string | undefined
}

export function Failure({ record, run, onResolved, version, retryLabel = 'Retry task', stale = false }: {
  version: string
  record: FailureRecord
  run: ApiRun
  onResolved: () => void
  retryLabel?: string
  stale?: boolean
}) {
  const queryClient = useQueryClient()
  const mutate = useDecisionMutation()
  const delivery = useDecisionDelivery(run, record.projectId, record.hostId)
  const { draft, update, clear } = useDecisionDraft(record.projectId, record.runId, 'failed', version, record.hostId)
  const retryNote = draft.text
  const archive = useMutation({
    mutationFn: () => archiveRun(runAddress(record.runId, { projectId: record.projectId, hostId: record.hostId }), true),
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
      {stale ? <p role="status" className="text-xs text-muted-foreground">This result changed in another window. Your note is kept, but it cannot be sent.</p> : null}
      {errorMessage ? <div className="rounded-lg border border-danger/40 bg-card-2 p-3.5">
        <p className="text-xs font-semibold text-signal-word-red">Failure details</p>
        <pre className="mt-2 overflow-x-auto font-mono text-xs whitespace-pre-wrap text-foreground">{errorMessage}</pre>
      </div> : null}
      {delivery.mode !== 'unavailable' ? <div className="flex flex-col gap-2">
        <label htmlFor="retry-note" className="text-xs font-medium text-foreground">Retry instruction (optional)</label>
        <Textarea id="retry-note" rows={2} placeholder="Leave blank to continue and resolve the failure…" value={retryNote}
          disabled={stale || delivery.isPending || delivery.blockedBy !== undefined}
          onChange={(event) => update(previous => ({ ...previous, text: event.target.value }))}
          className="bg-card text-base md:text-[13px]" />
        {delivery.reason ? <p className="text-xs text-muted-foreground">{delivery.reason}</p> : null}
        {delivery.error ? <p role="alert" className="text-xs text-semantic-red">{delivery.error}</p> : null}
      </div> : null}
      <div className="flex flex-wrap items-center gap-2">
        {delivery.mode !== 'unavailable' ? <Button type="button" size="sm" variant="primary"
          disabled={stale || delivery.isPending || delivery.blockedBy !== undefined} onClick={() => void retry()}>
          <RotateCcwIcon aria-hidden="true" className="size-3.5" /> {retryLabel}
        </Button> : null}
        <Button type="button" size="sm" variant="outline" disabled={stale || archive.isPending} onClick={() => mutate(archive, undefined)}>
          <ArchiveIcon aria-hidden="true" className="size-3.5" /> Archive
        </Button>
      </div>
    </div>
  )
}

export function UnreadFailure({ row, onResolved }: { row: { projectId?: string; hostId?: string; runId: string; run: ApiRun }; onResolved: () => void }) {
  const detail = useProjectRun(row.projectId, row.runId, true, { staleTime: 0, refetchOnMount: 'always', hostId: row.hostId })
  if (detail.isError) return <div role="alert">Could not load task details. <Button variant="outline" onClick={() => void detail.refetch()}>Retry</Button></div>
  if (!detail.data || !detail.isFetchedAfterMount) return <p role="status">Loading task details…</p>
  return <Failure record={{ projectId: row.projectId ?? 'default', runId: row.runId, blockingReason: row.run.error ?? '', hostId: row.hostId }}
    run={detail.data} version={detail.data.finishedAt ?? detail.data.createdAt} onResolved={onResolved} retryLabel="Retry" />
}

export function failureTitle(run: ApiRun): string {
  return runTitle(run)
}
