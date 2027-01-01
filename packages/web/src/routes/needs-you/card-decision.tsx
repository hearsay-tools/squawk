import { useQuery } from '@tanstack/react-query'
import { useEffect, useRef, useState } from 'react'
import type { ApiRun, CardField, RunEvent, SupervisorCard, UiAskQuestion } from '@open-mercato/cezar-api-client'
import { cardBriefDecisionCount, cardPullRequestFromRecord, isOpenCardPhase, toSupervisorCardSummary } from '@open-mercato/cezar-api-client/contract/cards'
import { askCardOf, pendingAskOf } from '@open-mercato/cezar-api-client/contract/pending-ask'
import { isLiveStatus } from '@open-mercato/cezar-api-client/contract/run-predicates'
import { toRunSummary } from '@open-mercato/cezar-api-client/contract/runs'
import { questionWaits } from '@open-mercato/cezar-api-client/contract/waits'
import { ApiError, getRunHistoryContext } from '@/api/client'
import { useHostScope } from '@/api/project-scope-context'
import { useProjectRun } from '@/api/queries'
import { hostScopedKey } from '@/api/query-keys'
import { cardViewFor, resolveCardFields, StandaloneAskView } from '@/components/card-views'
import { CardChangedNotice, useCardContentChange } from '@/components/card-views/card-changed-notice'
import { CardEngineDraftContext } from '@/components/supervisor-card-fields'
import { DecisionSkeleton } from '@/components/decision-skeleton'
import { SingleCardPanel, useCardControls } from '@/components/supervisor-card-stack'
import { Button } from '@/components/ui/button'
import { useDecisionDraft } from '@/lib/decision-drafts'
import { buildDockModel, type DockStandaloneAskTab } from '@/lib/card-dock-state'
import { runTitle } from '@/lib/task-groups'
import { initialCardValues, submitButtonLabel, submittingButtonLabel } from '@/lib/supervisor-cards'
import { useIsDesktop } from '@/lib/use-desktop'
import { ActionView } from '@/routes/task-thread/action-view'
import { DecisionWrite } from '@/lib/decision-write'
import { useDecisionDelivery } from './decision-delivery'
import { REMOTE_TASK_REFRESH_MS } from './remote-refresh'
import type { ThreadAsk } from '@/routes/task-thread/thread-state'

export interface CardDecisionProps {
  projectId: string
  runId: string
  cardId: string | undefined
  /** What the list row shows: `updatedAt` of its card, or `humanWaitSince` of a question without a
   *  card. A saved copy of another version is not shown. */
  rowVersion?: string | undefined
  onResolved: () => void
  onStale: () => void
}

type QuickProps = {
  /** `updatedAt` of the card as the list row shows it; a saved row from before that field has none. */
  readUpdatedAt?: string | undefined
  /** Opens the row's card, for a card the operator must read before they act. */
  onReview: () => void
}
type RowProps = CardDecisionProps & { quick?: QuickProps | undefined }

export function CardDecision(props: CardDecisionProps) {
  return <DecisionRow key={JSON.stringify([props.projectId, props.runId, props.cardId])} {...props} />
}

export function CardQuickAction({ onReview, readUpdatedAt, ...props }: CardDecisionProps & QuickProps) {
  if (props.cardId === undefined) return null
  return <DecisionRow key={JSON.stringify([props.projectId, props.runId, props.cardId])} {...props} quick={{ onReview, readUpdatedAt }} />
}

function Stale({ onStale }: Pick<RowProps, 'onStale'>) {
  const reported = useRef(false)
  useEffect(() => {
    if (!reported.current) {
      reported.current = true
      onStale()
    }
  }, [onStale])
  return null
}

function ReadError({ retry }: { retry: () => void }) {
  return <span role="alert">Could not read this item. <Button type="button" size="sm" variant="outline" onClick={retry}>Retry</Button></span>
}

/** May the cached task stand in while it is read again? The live row must show the same version of the
 *  card or question, so what is on screen is what a submit names. The one-click button always waits. */
function showsSavedCopy(run: ApiRun, { runId, cardId, rowVersion, quick }: RowProps) {
  if (quick || rowVersion === undefined || run.id !== runId || run.archived || run.delegation?.role === 'worker') return false
  if (cardId === undefined) return toRunSummary(run).humanWaitSince === rowVersion
  const card = run.cards?.find(item => item.id === cardId)
  return card !== undefined && isOpenCardPhase(card.phase) && card.updatedAt === rowVersion
}

function DecisionRow(props: RowProps) {
  const { projectId, runId, cardId, onResolved, onStale } = props
  const query = useProjectRun(projectId, runId, true, {
    staleTime: 0, refetchOnMount: 'always', ...(props.quick ? {} : { remoteRefreshMs: REMOTE_TASK_REFRESH_MS }),
  })
  // The card mutation writes through to run detail before the list refresh removes this row.
  const [closed, setClosed] = useState(false)
  const settle = () => {
    setClosed(true)
    onResolved()
  }
  const stale = () => {
    setClosed(true)
    onStale()
  }
  if (closed) return null
  if (query.error instanceof ApiError && query.error.status === 404) return <Stale onStale={onStale} />
  if (query.isError) return props.quick ? null : <ReadError retry={() => void query.refetch()} />
  const run = query.data
  // A saved copy shows at once, but only a read of this visit may say that the item is gone.
  const synced = query.isFetchedAfterMount
  const waiting = props.quick ? null : <DecisionSkeleton label="Loading…" />
  if (!run || (!synced && !showsSavedCopy(run, props))) return waiting
  if (run.id !== runId || run.archived || run.delegation?.role === 'worker') return <Stale onStale={onStale} />
  if (cardId === undefined) return <StandaloneDecision {...props} run={run} synced={synced} onResolved={settle} />
  const card = run.cards?.find(item => item.id === cardId && isOpenCardPhase(item.phase))
  if (!card) return <Stale onStale={onStale} />
  const item = { ...props, run, card, onResolved: settle, onStale: stale }
  return <DecisionWrite title={runTitle(run)} identity={[projectId, runId, card.id]}>
    {props.quick ? <QuickAction {...item} {...props.quick} /> : <OpenCard {...item} />}
  </DecisionWrite>
}

type CardProps = CardDecisionProps & { run: ApiRun; card: SupervisorCard }

function useRowControls({ run, projectId, onResolved, onStale }: CardProps, replyDelivery?: ReturnType<typeof useDecisionDelivery>, tower?: ReturnType<typeof useDecisionDraft>) {
  return useCardControls({
    run, projectId, tower, compact: !useIsDesktop(), settleCard: onResolved,
    host: { inlineDecision: true, replyDelivery },
    onActionError: error => {
      if (error instanceof ApiError && (error.status === 404 || error.code === 'card_already_submitted')) onStale()
    },
  })
}

// Merge descriptors require a target even when it is already filled in. Never use
// a default that would change the PR shown on the card or its original target.
function unchangedTarget(card: SupervisorCard, field: CardField) {
  if (field.type !== 'text' || !field.defaultValue) return false
  const { pr } = toSupervisorCardSummary(card)
  const original = cardPullRequestFromRecord(card.payload) ?? pr
  const number = card.payload.prNumber ?? card.payload.number ?? original?.number
  if (field.id === 'prNumber' || field.id === 'number') {
    return !pr && Number.isSafeInteger(number) && Number(number) > 0 && field.defaultValue === String(number)
  }
  const target = cardPullRequestFromRecord({ prUrl: field.defaultValue })
  if (!pr || !target || !original || number !== target.number) return false
  return [pr, original].every(item => item.host === target.host && item.owner === target.owner &&
    item.repo === target.repo && item.number === target.number)
}

function canQuickSubmit(card: SupervisorCard, fields: CardField[]) {
  if (card.kind !== 'manual' && card.kind !== 'merge_pr') return false
  return fields.every(field => {
    if (field.type === 'engine') return false
    if (card.kind === 'merge_pr' && ['prUrl', 'prNumber', 'url', 'number'].includes(field.id)) return unchangedTarget(card, field)
    return !('required' in field && field.required)
  })
}

/**
 * The person read the row and the button. When one of them is older, a submit names the older one,
 * which the server refuses, so the row says so first. The mark stays after they agree again.
 */
function useReadVersion(card: SupervisorCard, row = card.updatedAt, { changed, noteChanged }: Pick<ReturnType<typeof useCardControls>, 'changed' | 'noteChanged'>) {
  const differs = row !== card.updatedAt
  useCardContentChange(card.updatedAt, () => noteChanged(card.id))
  useEffect(() => {
    if (differs) noteChanged(card.id)
  }, [differs, noteChanged, card.id])
  return { read: row < card.updatedAt ? row : card.updatedAt, isChanged: differs || changed[card.id] === true }
}

/**
 * The button of a closed row. A merge is one click only when the agent's brief says that nothing
 * needs the operator's judgement and the card is still the one first shown here; else the button is
 * Review. It stays one element, so a change of the card does not take the focus away.
 */
function QuickAction({ onReview, readUpdatedAt, ...props }: CardProps & QuickProps) {
  const { card, run } = props
  const controls = useRowControls(props)
  const { errors, inFlight, handleSubmit } = controls
  const { read, isChanged } = useReadVersion(card, readUpdatedAt, controls)
  const ui = run.cardUis?.[card.id]
  const fields = resolveCardFields(card, ui)
  const target = JSON.stringify([toSupervisorCardSummary(card).pr, card.payload, initialCardValues(fields)])
  const [firstTarget] = useState(target)
  const review = card.kind === 'merge_pr' && (isChanged || firstTarget !== target || cardBriefDecisionCount(card) !== 0)
  const offered = review || canQuickSubmit(card, fields)
  if (!offered && !isChanged) return null
  const busy = card.phase === 'submitting' || !!inFlight[card.id]
  const submitLabel = busy ? submittingButtonLabel(card, run.status) : submitButtonLabel(card, run.status, ui)
  const label = review ? 'Review' : submitLabel
  return (
    <div className="flex min-w-0 flex-col items-end gap-1">
      {offered ? (
        <Button type="button" size="sm" variant="outline" data-action={review ? 'card-review' : 'card-submit'}
          aria-label={`${label}: ${card.title}`} disabled={!review && busy}
          onClick={review ? onReview : () => void handleSubmit(card, fields, undefined, read)}>{label}</Button>
      ) : null}
      <CardChangedNotice shown={isChanged} />
      {errors[card.id] ? <p role="alert" className="text-xs text-semantic-red">{errors[card.id]}</p> : null}
    </div>
  )
}

function OpenCard(props: CardProps) {
  const { run, projectId, card } = props
  const delivery = useDecisionDelivery(run, projectId)
  const tower = useDecisionDraft(projectId, run.id, card.id)
  const { renderCard, engineDraftStore } = useRowControls(props, delivery, tower)
  const ui = run.cardUis?.[card.id]
  // A checklist entry is its own decision here, not a tab containing every manual item.
  const resolved = cardViewFor(card, ui)
  const tab = {
    kind: 'card' as const, id: card.id, card, ui, ...resolved, label: card.title,
    blocking: card.blocking, isQuestion: resolved.view.id === 'question',
  }
  return (
    <CardEngineDraftContext.Provider value={engineDraftStore}>
      <ActionView tab={tab} runId={run.id} projectId={projectId} linkedCardId={null}>
        <SingleCardPanel framed tab={tab} renderCard={renderCard} />
      </ActionView>
    </CardEngineDraftContext.Provider>
  )
}

function standaloneAsk(events: RunEvent[]): ThreadAsk | undefined {
  const pending = pendingAskOf(events)
  const ask = pending && askCardOf(pending)
  if (!ask) return undefined
  const ts = events.find(event => event.seq === ask.askSeq)?.ts
  return { kind: 'ask', ...ask, questions: ask.questions as UiAskQuestion[], resolved: false, ...(ts ? { ts } : {}) }
}

function StandaloneDecision({ run, synced, projectId, onResolved, onStale }: CardDecisionProps & { run: ApiRun; synced: boolean }) {
  const sequences = run.waits?.flatMap(wait => wait.kind === 'human' && questionWaits({ waits: [wait] }) ? [wait.askSeq] : [])
  const hostId = useHostScope()
  const history = useQuery({
    queryKey: hostScopedKey(hostId, [projectId, 'runs', 'standalone-ask', run.id, sequences]),
    // Keep the question only: a saved history can be large. `null` says that none is open.
    queryFn: async ({ signal }) => standaloneAsk((await getRunHistoryContext(run.id, { projectId, hostId, signal })).contextEvents as RunEvent[]) ?? null,
    staleTime: 0, refetchOnMount: 'always',
  })
  const loading = <DecisionSkeleton label="Loading question…" />
  const gone = synced && history.isFetchedAfterMount ? <Stale onStale={onStale} /> : loading
  if (!sequences?.length && !isLiveStatus(run.status)) return synced ? <Stale onStale={onStale} /> : loading
  if (history.isError) return <ReadError retry={() => void history.refetch()} />
  // The text of a question never changes, so a saved one shows while the task still waits for its number.
  const ask = history.data ?? undefined
  if (!history.isFetchedAfterMount && !(ask && sequences?.includes(ask.askSeq))) return loading
  const host = { ask, inlineDecision: true }
  const tab = buildDockModel(run, host).tabs.find(item => item.kind === 'standalone-ask')
  if (!tab || (sequences && !sequences.includes(tab.ask.askSeq))) return gone
  return <DecisionWrite title={runTitle(run)} identity={[projectId, run.id, 'question', tab.ask.id]}>
    <StandaloneBody run={run} projectId={projectId} tab={tab} onResolved={onResolved} />
  </DecisionWrite>
}

function StandaloneBody({ run, projectId, tab, onResolved }: {
  run: ApiRun; projectId: string; tab: DockStandaloneAskTab; onResolved: () => void
}) {
  const compact = !useIsDesktop()
  const host = { ask: tab.ask, inlineDecision: true, replyDelivery: useDecisionDelivery(run, projectId) }
  return (
    <ActionView tab={tab} runId={run.id} projectId={projectId} linkedCardId={null}>
      <StandaloneAskView run={run} projectId={projectId} ask={tab.ask} host={host} compact={compact} onAnswered={onResolved} />
    </ActionView>
  )
}
