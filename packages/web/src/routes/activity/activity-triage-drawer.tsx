import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { ExternalLinkIcon, RotateCcwIcon } from 'lucide-react'
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { Link as RouterLink } from 'react-router'

import type { ApiRun, RunEvent, UiAskQuestion } from '@open-mercato/cezar-api-client'
import { hasOpenCard, isOpenCardPhase } from '@open-mercato/cezar-api-client/contract/cards'
import { askCardOf, pinnedAskOf } from '@open-mercato/cezar-api-client/contract/pending-ask'
import { questionWaits } from '@open-mercato/cezar-api-client/contract/waits'

import { archiveRun, getRunHistoryContext } from '@/api/client'
import { onLiveReconcile } from '@/api/live-coordinator'
import { queryKeys, useProjectRun } from '@/api/queries'
import { runAddress } from '@/api/run-address'
import { dropFinishVerdict } from '@/api/run-detail-refresh'
import { hasCardCoveringHostAsk } from '@/components/card-views'
import { ArchiveIcon, XIcon } from '@/components/design-icons'
import { SupervisorCardStack } from '@/components/supervisor-card-stack'
import { Button } from '@/components/ui/button'
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@/components/ui/sheet'
import { Textarea } from '@/components/ui/textarea'
import { toast } from '@/components/ui/toaster'
import { cn } from '@/lib/utils'

import { useAskAnswer } from '@/routes/task-thread/ask-answer'
import { QuestionView } from '@/routes/task-thread/question-view'
import { ReviewPanel } from '@/routes/task-thread/review-panel'
import type { ThreadAsk } from '@/routes/task-thread/thread-state'
import { useFinishRun } from '@/routes/task-thread/use-finish-run'

import { fullTimeOf, since, span } from './activity-format'
import type { DecisionRecord } from './activity-queue-model'
import { TONE_INK } from './activity-tone'

/**
 * Right-hand supervision triage drawer for Live Activity (hearsay-tools/squawk#4376):
 * opens the Question view, `ReviewPanel`, failure inspection/retry, or quick reply
 * without leaving Activity or losing queue scroll position. Uses explicit `projectId`
 * addressing so global `/activity` can triage any project without mutating global API scope.
 * It is 576 px wide, the cockpit's one sheet width (spec 2026-12-02 "The sheet on the Activity pages").
 */

export interface ActivityTriageDrawerProps {
  record: DecisionRecord | null
  /** Monotonic token for the active drawer selection so late completions from a closed task cannot clear a newer selection. */
  selectionToken?: number | undefined
  /** True when the open task left the Attention queue externally (answered elsewhere, cancelled, or resumed). */
  resolved?: boolean | undefined
  now: number
  onClose: () => void
  onResolved: (runId: string, token?: number) => void
  onRestoreFocus?: () => void
}

function fullTaskHref(record: Pick<DecisionRecord, 'projectId' | 'runId'>): string {
  return `/p/${encodeURIComponent(record.projectId)}/tasks/${encodeURIComponent(record.runId)}`
}

/** `Open task`: the Question tab for a `Needs answer` row whose run shows that tab (`questionWaits`),
 *  else the task. While the run loads, the task. */
function openTaskHref(record: Pick<DecisionRecord, 'projectId' | 'runId' | 'kind'>, run: ApiRun | undefined): string {
  const href = fullTaskHref(record)
  return record.kind === 'answer' && run !== undefined && questionWaits(run) ? `${href}/question` : href
}

/** The padded scroller of the drawer bodies. A card stack whose open view owns its scrolling (the
 *  Question view) fills its height instead of scrolling in it. */
function DrawerScroller({ children }: { children: ReactNode }) {
  return <div data-slot="activity-triage-scroll" className="flex min-h-0 flex-1 flex-col overflow-y-auto px-4 py-4">{children}</div>
}

function OpenTaskLink({ record }: { record: DecisionRecord }) {
  // Shares the body's run detail query; only a `Needs answer` row reads it.
  const runQuery = useProjectRun(record.projectId, record.runId, record.kind === 'answer')
  return (
    <Button asChild size="sm" variant="ghost" className="px-2.5 text-xs">
      <RouterLink to={openTaskHref(record, record.kind === 'answer' ? runQuery.data : undefined)}>
        Open task
        <ExternalLinkIcon aria-hidden="true" className="size-3.5" />
      </RouterLink>
    </Button>
  )
}

function toUiQuestion(question: ReturnType<typeof askCardOf> extends infer T ? T extends { questions: (infer Q)[] } ? Q : never : never): UiAskQuestion {
  return {
    ...(question.id !== undefined ? { id: question.id } : {}),
    header: question.header,
    question: question.question,
    ...(question.options !== undefined
      ? {
          options: question.options.map((option) => ({
            label: option.label,
            ...(option.description !== undefined ? { description: option.description } : {}),
          })),
        }
      : {}),
    ...(question.multiSelect !== undefined ? { multiSelect: question.multiSelect } : {}),
    ...(question.allowFreeText !== undefined ? { allowFreeText: question.allowFreeText } : {}),
  }
}

function toThreadAsk(run: ApiRun, events: readonly RunEvent[]): ThreadAsk | undefined {
  const pending = pinnedAskOf(run, events)
  if (!pending) return undefined
  const card = askCardOf(pending)
  if (!card) return undefined
  return {
    kind: 'ask',
    id: card.id,
    askSeq: card.askSeq,
    questions: card.questions.map(toUiQuestion),
    ...(card.context !== undefined ? { context: card.context } : {}),
    resolved: false,
    ...(run.delegation?.role === 'worker' ? { parentRunId: run.delegation.parentRunId } : {}),
  }
}

function openHumanWaitCoveredByCard(
  run: ApiRun,
  wait: Extract<NonNullable<ApiRun['waits']>[number], { kind: 'human' }>,
): boolean {
  if (wait.askSeq === undefined) return false
  return (run.cards ?? []).some(
    (card) => isOpenCardPhase(card.phase) && card.kind === 'question' && card.payload.askSeq === wait.askSeq,
  )
}

function QuickReplyFallback({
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
  const [text, setText] = useState('')
  const submit = async () => {
    const trimmed = text.trim()
    if (!trimmed) return
    const error = await delivery.send(trimmed)
    if (error === undefined) {
      setText('')
      onResolved()
    }
  }
  return (
    <div data-slot="activity-quick-reply" className="flex flex-col gap-3 rounded-lg border border-border bg-card p-3.5">
      <p className="text-[13px] text-foreground">{prompt}</p>
      <Textarea
        aria-label="Reply to task"
        placeholder="Write your reply…"
        rows={3}
        value={text}
        disabled={delivery.isPending || delivery.blockedBy !== undefined}
        onChange={(event) => setText(event.target.value)}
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

function openHumanWaitOf(run: ApiRun): Extract<NonNullable<ApiRun['waits']>[number], { kind: 'human' }> | undefined {
  return (run.waits ?? []).find(
    (wait): wait is Extract<typeof wait, { kind: 'human' }> =>
      wait.kind === 'human' && wait.phase === 'open' && wait.source !== 'cezar',
  )
}

function runStillAwaitsAsk(run: ApiRun, ask: ThreadAsk): boolean {
  if (hasCardCoveringHostAsk(run.cards, ask)) return true
  if (run.waits === undefined) return true
  const openHuman = openHumanWaitOf(run)
  if (!openHuman) return false
  return openHuman.askSeq === undefined || ask.askSeq === undefined || openHuman.askSeq === ask.askSeq
}

/** Always read fresh history context when opening a question or a card run requesting the `question` view:
 *  answering Q1 and opening Q2 on the same task within 5 minutes must never reuse Q1's cached options. */
function useTriageAskContext(record: DecisionRecord, run: ApiRun, enabled: boolean) {
  const openHuman = openHumanWaitOf(run)
  const query = useQuery({
    queryKey: [
      'activity-triage',
      'history-context',
      record.projectId,
      record.runId,
      record.ageSince ?? '',
      record.blockingReason,
      openHuman?.id ?? '',
      openHuman?.askSeq ?? '',
    ] as const,
    queryFn: ({ signal }) => getRunHistoryContext(record.runId, { projectId: record.projectId, signal }),
    enabled,
    staleTime: 0,
    gcTime: 0,
    refetchOnMount: 'always',
  })
  const rawAsk = enabled && query.data ? toThreadAsk(run, query.data.contextEvents as RunEvent[]) : undefined
  const ask = rawAsk && runStillAwaitsAsk(run, rawAsk) ? rawAsk : undefined
  return { isPending: enabled && query.isPending && query.fetchStatus !== 'paused', ask }
}

function AskDrawerBody({
  record,
  run,
  onResolved,
}: {
  record: DecisionRecord
  run: ApiRun
  onResolved: () => void
}) {
  const openHumanWait = openHumanWaitOf(run)
  const cardsOpen = hasOpenCard(run)
  const uncoveredHumanWait = openHumanWait !== undefined && !openHumanWaitCoveredByCard(run, openHumanWait)
  const needsLegacyAsk = uncoveredHumanWait || (run.waits === undefined && !cardsOpen)
  const { isPending, ask } = useTriageAskContext(record, run, needsLegacyAsk)

  if (isPending) {
    return <DrawerScroller><p data-slot="triage-loading" className="text-xs text-muted-foreground">Loading question…</p></DrawerScroller>
  }
  if (cardsOpen && !uncoveredHumanWait) {
    return (
      <DrawerScroller>
        <SupervisorCardStack
          run={run}
          projectId={record.projectId}
          surface="drawer"
          onAllResolved={onResolved}
        />
      </DrawerScroller>
    )
  }
  if (ask && hasCardCoveringHostAsk(run.cards, ask)) {
    return (
      <DrawerScroller>
        <SupervisorCardStack
          run={run}
          projectId={record.projectId}
          surface="drawer"
          host={{ ask }}
          onAllResolved={onResolved}
        />
      </DrawerScroller>
    )
  }
  if (ask) {
    // Legacy pending ask without a matching question card: the Question view fills the drawer's
    // body (context scrolls, card stays pinned) with no `Write a reply`.
    return (
      <div data-slot="activity-triage-question" className="flex min-h-0 flex-1 flex-col">
        <div className="max-h-[40%] shrink-0 overflow-y-auto border-b border-border px-4 py-3 empty:hidden">
          <SupervisorCardStack run={run} projectId={record.projectId} surface="drawer" />
        </div>
        <div className="min-h-0 flex-1">
          <QuestionView ask={ask} run={run} projectId={record.projectId} allowReply={false} onAnswered={onResolved} />
        </div>
      </div>
    )
  }
  if (cardsOpen && openHumanWait === undefined) {
    return (
      <DrawerScroller>
        <SupervisorCardStack run={run} projectId={record.projectId} surface="drawer" onAllResolved={onResolved} />
      </DrawerScroller>
    )
  }
  return (
    <DrawerScroller>
      <div className="flex flex-col gap-4">
        <SupervisorCardStack run={run} projectId={record.projectId} surface="drawer" onAllResolved={onResolved} />
        <QuickReplyFallback
          run={run}
          projectId={record.projectId}
          prompt={record.blockingReason}
          onResolved={onResolved}
        />
      </div>
    </DrawerScroller>
  )
}

function CardDrawerBody({
  record,
  run,
  onResolved,
}: {
  record: DecisionRecord
  run: ApiRun
  onResolved: () => void
}) {
  return (
    <DrawerScroller>
      <SupervisorCardStack
        run={run}
        projectId={record.projectId}
        surface="drawer"
        onAllResolved={onResolved}
      />
    </DrawerScroller>
  )
}

function FailedDrawerBody({
  record,
  run,
  onResolved,
}: {
  record: DecisionRecord
  run: ApiRun
  onResolved: () => void
}) {
  const queryClient = useQueryClient()
  const delivery = useAskAnswer(run, record.projectId)
  const [retryNote, setRetryNote] = useState('')
  const archive = useMutation({
    mutationFn: () => archiveRun(runAddress(record.runId, { projectId: record.projectId }), true),
    onSuccess: () => {
      toast('Failed task archived.')
      void queryClient.invalidateQueries({ queryKey: queryKeys.runs.all })
      onResolved()
    },
    onError: (error: Error) => toast(error.message, { tone: 'danger' }),
  })
  const retry = async () => {
    const prompt = retryNote.trim() || 'Continue and resolve the failure.'
    const error = await delivery.send(prompt)
    if (error === undefined) {
      toast('Task resumed.')
      onResolved()
    }
  }
  const errorMessage = run.error ?? record.blockingReason
  return (
    <div data-slot="activity-failed-triage" className="flex flex-col gap-3">
      <div className="rounded-lg border border-danger/40 bg-card-2 p-3.5">
        <p className="text-xs font-semibold text-signal-word-red">Failure details</p>
        <pre className="mt-2 overflow-x-auto font-mono text-xs whitespace-pre-wrap text-foreground">
          {errorMessage}
        </pre>
      </div>
      {delivery.mode !== 'unavailable' ? (
        <div className="flex flex-col gap-2">
          <label htmlFor="activity-retry-note" className="text-xs font-medium text-foreground">
            Retry instruction (optional)
          </label>
          <Textarea
            id="activity-retry-note"
            rows={2}
            placeholder="Leave blank to continue and resolve the failure…"
            value={retryNote}
            disabled={delivery.isPending || delivery.blockedBy !== undefined}
            onChange={(event) => setRetryNote(event.target.value)}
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

function taskLiveFingerprint(record: DecisionRecord): string {
  const { task } = record
  const workers = task.workers.map((w) => `${w.runId}:${w.status}`).join(',')
  const cards = (task.openCards ?? []).map((card) => `${card.id}:${card.phase}`).join(',')
  return `${task.status}|${task.rung}|${task.finishedAt ?? ''}|${task.error ?? ''}|${record.ageSince ?? ''}|${workers}|${cards}`
}

function DrawerContentBody({
  record,
  onResolved,
}: {
  record: DecisionRecord
  onResolved: () => void
}) {
  const queryClient = useQueryClient()
  const runQuery = useProjectRun(record.projectId, record.runId, true, { staleTime: 0, refetchOnMount: 'always' })
  const fingerprint = taskLiveFingerprint(record)
  const seenFingerprint = useRef(fingerprint)

  // Refresh the explicit-project run detail (dropping any stale Finish verdict and cancelling any
  // pre-transition in-flight GET, including a cold initial load) whenever the live Activity
  // snapshot reports a status, wait, or worker transition for this task.
  useEffect(() => {
    if (seenFingerprint.current === fingerprint) return
    seenFingerprint.current = fingerprint
    let cancelled = false
    const detailKey = [record.projectId, 'runs', 'detail', record.runId] as const
    dropFinishVerdict(queryClient, detailKey)
    void queryClient.cancelQueries({ queryKey: detailKey, exact: true }).then(() => {
      if (!cancelled) void queryClient.refetchQueries({ queryKey: detailKey, exact: true, type: 'active' })
    })
    if (record.kind === 'review') {
      void queryClient.invalidateQueries({ queryKey: [record.projectId, 'runs', 'diff', record.runId], exact: true })
    }
    return () => { cancelled = true }
  }, [fingerprint, queryClient, record.kind, record.projectId, record.runId])

  // Also refresh this open explicit-project detail when the live coordinator reconciles after an
  // SSE reconnect or during periodic HTTP fallback, without invalidating inactive project caches.
  useEffect(() => {
    const detailKey = [record.projectId, 'runs', 'detail', record.runId] as const
    return onLiveReconcile(() => {
      dropFinishVerdict(queryClient, detailKey)
      return queryClient.cancelQueries({ queryKey: detailKey, exact: true }).then(() =>
        queryClient.refetchQueries({ queryKey: detailKey, exact: true, type: 'active' }),
      )
    })
  }, [queryClient, record.projectId, record.runId])

  if (runQuery.isPending) {
    return <DrawerScroller><p data-slot="triage-loading" className="text-xs text-muted-foreground">Loading task details…</p></DrawerScroller>
  }
  if (runQuery.isError || !runQuery.data) {
    return (
      <DrawerScroller>
        <div role="alert" className="flex flex-col gap-2 text-xs text-semantic-red">
          <p>Could not load task details: {runQuery.error?.message ?? 'task unavailable'}.</p>
          <Button type="button" size="sm" variant="outline" className="self-start" onClick={() => void runQuery.refetch()}>
            Retry
          </Button>
        </div>
      </DrawerScroller>
    )
  }
  // Never expose a cached pre-reconcile finishBlocked verdict while a mount or live refetch is
  // still in flight; an undefined verdict hides Finish and Accept until the fresh record arrives.
  const run = runQuery.isFetching && runQuery.data.finishBlocked !== undefined
    ? { ...runQuery.data, finishBlocked: undefined }
    : runQuery.data
  if (record.kind === 'answer') return <AskDrawerBody record={record} run={run} onResolved={onResolved} />
  if (record.kind === 'card') return <CardDrawerBody record={record} run={run} onResolved={onResolved} />
  return (
    <DrawerScroller>
      <div className="flex flex-col gap-4">
        <SupervisorCardStack run={run} projectId={record.projectId} surface="drawer" />
        {record.kind === 'review' ? (
          <ReviewPanel run={run} projectId={record.projectId} onResolved={onResolved} />
        ) : record.kind === 'failed' ? (
          <FailedDrawerBody record={record} run={run} onResolved={onResolved} />
        ) : (
          <QuickReplyFallback
            run={run}
            projectId={record.projectId}
            prompt={record.blockingReason}
            onResolved={onResolved}
          />
        )}
      </div>
    </DrawerScroller>
  )
}

export function ActivityTriageDrawer({
  record,
  selectionToken,
  resolved = false,
  now,
  onClose,
  onResolved,
  onRestoreFocus,
}: ActivityTriageDrawerProps) {
  const queryClient = useQueryClient()
  const makeOnResolved = (target: DecisionRecord, token: number | undefined) => () => {
    void queryClient.invalidateQueries({ queryKey: ['workspace', 'activity'] })
    void queryClient.invalidateQueries({ queryKey: ['activity-triage', 'history-context', target.projectId, target.runId] })
    void queryClient.invalidateQueries({ queryKey: [target.projectId, 'runs', 'detail', target.runId], exact: true })
    onResolved(target.runId, token)
  }

  return (
    <Sheet open={record !== null} onOpenChange={(open) => { if (!open) onClose() }}>
      <SheetContent
        side="right"
        showCloseButton={false}
        data-slot="activity-triage-drawer"
        onCloseAutoFocus={(event) => {
          if (onRestoreFocus) {
            event.preventDefault()
            onRestoreFocus()
          }
        }}
        className="flex h-full w-full flex-col gap-0 p-0 data-[state=closed]:duration-150 data-[state=open]:duration-200 sm:max-w-xl"
      >
        {record ? (
          <>
            <SheetHeader className="flex-row items-start justify-between gap-3 border-b border-border bg-card px-4 py-3.5">
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2">
                  <span className={cn('text-xs font-semibold', TONE_INK[record.tone])}>{record.stateLabel}</span>
                  <span className="inline-flex items-center rounded-md border border-border bg-muted px-1.5 py-0.5 text-xs font-medium text-muted-foreground">
                    {record.projectName}
                  </span>
                  {record.ageSince ? (
                    <span title={fullTimeOf(record.ageSince)} className="text-xs text-muted-foreground tabular-nums">
                      {span(since(record.ageSince, now))}
                    </span>
                  ) : null}
                </div>
                <SheetTitle className="mt-1 truncate text-[16px] leading-snug">{record.task.title}</SheetTitle>
                <SheetDescription className="sr-only">
                  Resolve {record.stateLabel.toLowerCase()} for {record.task.title} without leaving Live Activity.
                </SheetDescription>
              </div>
              <div className="flex shrink-0 items-center gap-1">
                <OpenTaskLink record={record} />
                <Button
                  type="button"
                  size="icon"
                  variant="ghost"
                  aria-label="Close triage drawer"
                  onClick={onClose}
                >
                  <XIcon aria-hidden="true" className="size-4" />
                </Button>
              </div>
            </SheetHeader>
            {/* No scroller here: each body brings its own, so the Question view's card stays pinned. */}
            <div data-slot="activity-triage-body" className="flex min-h-0 flex-1 flex-col">
              {resolved ? (
                <DrawerScroller>
                  <div data-slot="activity-triage-resolved" role="status" className="flex flex-col gap-3 rounded-lg border border-border bg-card p-4 text-[13px] text-muted-foreground">
                    <p className="text-foreground">This task no longer needs your decision.</p>
                    <Button type="button" size="sm" variant="outline" className="self-start" onClick={onClose}>
                      Close
                    </Button>
                  </div>
                </DrawerScroller>
              ) : (
                <DrawerContentBody
                  key={`${record.projectId}:${record.runId}:${record.kind}:${selectionToken ?? 0}`}
                  record={record}
                  onResolved={makeOnResolved(record, selectionToken)}
                />
              )}
            </div>
          </>
        ) : null}
      </SheetContent>
    </Sheet>
  )
}
