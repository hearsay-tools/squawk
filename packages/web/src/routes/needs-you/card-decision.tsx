import { useQuery } from '@tanstack/react-query'
import { useEffect, useRef, useState } from 'react'
import type { ApiRun, CardField, RunEvent, SupervisorCard, UiAskQuestion } from '@open-mercato/cezar-api-client'
import { cardBriefDecisionCount, cardPullRequestFromRecord, isOpenCardPhase, toSupervisorCardSummary } from '@open-mercato/cezar-api-client/contract/cards'
import { askCardOf, pendingAskOf } from '@open-mercato/cezar-api-client/contract/pending-ask'
import { questionWaits } from '@open-mercato/cezar-api-client/contract/waits'
import { ApiError, getRunHistoryContext } from '@/api/client'
import { useProjectRun } from '@/api/queries'
import { cardViewFor, resolveCardFields, StandaloneAskView } from '@/components/card-views'
import { CardEngineDraftContext } from '@/components/supervisor-card-fields'
import { SingleCardPanel, useCardControls } from '@/components/supervisor-card-stack'
import { Button } from '@/components/ui/button'
import { buildDockModel } from '@/lib/card-dock-state'
import { initialCardValues, submitButtonLabel, submittingButtonLabel } from '@/lib/supervisor-cards'
import { useIsDesktop } from '@/lib/use-desktop'
import { ActionView } from '@/routes/task-thread/action-view'
import { useAskAnswer } from '@/routes/task-thread/ask-answer'
import type { ThreadAsk } from '@/routes/task-thread/thread-state'

export interface CardDecisionProps {
  projectId: string
  runId: string
  cardId: string | undefined
  onResolved: () => void
  onStale: () => void
}

type QuickProps = {
  /** Opens the row's card, for a card the operator must read before they act. */
  onReview: () => void
}
type RowProps = CardDecisionProps & { quick?: QuickProps | undefined }

export function CardDecision(props: CardDecisionProps) {
  return <DecisionRow key={JSON.stringify([props.projectId, props.runId, props.cardId])} {...props} />
}

export function CardQuickAction({ onReview, ...props }: CardDecisionProps & QuickProps) {
  if (props.cardId === undefined) return null
  return <DecisionRow key={JSON.stringify([props.projectId, props.runId, props.cardId])} {...props} quick={{ onReview }} />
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

function DecisionRow(props: RowProps) {
  const { projectId, runId, cardId, onResolved, onStale } = props
  const query = useProjectRun(projectId, runId, true, { staleTime: 0, refetchOnMount: 'always' })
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
  if (!run || !query.isFetchedAfterMount) return props.quick ? null : <span role="status">Loading…</span>
  if (run.id !== runId || run.archived || run.delegation?.role === 'worker') return <Stale onStale={onStale} />
  if (cardId === undefined) return <StandaloneDecision {...props} run={run} onResolved={settle} />
  const card = run.cards?.find(item => item.id === cardId && isOpenCardPhase(item.phase))
  if (!card) return <Stale onStale={onStale} />
  const item = { ...props, run, card, onResolved: settle, onStale: stale }
  return props.quick ? <QuickAction {...item} {...props.quick} /> : <OpenCard {...item} />
}

type CardProps = CardDecisionProps & { run: ApiRun; card: SupervisorCard }

function useRowControls({ run, projectId, onResolved, onStale }: CardProps, replyDelivery?: ReturnType<typeof useAskAnswer>) {
  return useCardControls({
    run, projectId, compact: !useIsDesktop(), settleCard: onResolved,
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

/** A merge is one click only when the agent's brief says that nothing needs the operator's judgement. */
function needsReview(card: SupervisorCard) {
  return card.kind === 'merge_pr' && cardBriefDecisionCount(card) !== 0
}

function QuickAction({ onReview, ...props }: CardProps & QuickProps) {
  const { card } = props
  if (!needsReview(card)) return <QuickSubmit {...props} />
  return (
    <Button type="button" size="sm" variant="outline" data-action="card-review" aria-label={`Review: ${card.title}`} onClick={onReview}>Review</Button>
  )
}

function QuickSubmit(props: CardProps) {
  const { card, run } = props
  const { errors, inFlight, handleSubmit } = useRowControls(props)
  const ui = run.cardUis?.[card.id]
  const fields = resolveCardFields(card, ui)
  // A live refresh may change even a valid default. Require inspection instead of
  // letting a click intended for the previous target submit the new one.
  const target = card.kind === 'merge_pr'
    ? JSON.stringify([toSupervisorCardSummary(card).pr, card.payload, initialCardValues(fields)])
    : undefined
  const [initialTarget] = useState(target)
  if (!canQuickSubmit(card, fields) || initialTarget !== target) {
    return null
  }
  const busy = card.phase === 'submitting' || !!inFlight[card.id]
  const label = busy ? submittingButtonLabel(card, run.status) : submitButtonLabel(card, run.status, ui)
  return (
    <div className="flex min-w-0 flex-col items-end gap-1">
      <Button type="button" size="sm" variant="primary" data-action="card-submit" aria-label={`${label}: ${card.title}`}
        disabled={busy} onClick={() => void handleSubmit(card, fields)}>{label}</Button>
      {errors[card.id] ? <p role="alert" className="text-xs text-semantic-red">{errors[card.id]}</p> : null}
    </div>
  )
}

function OpenCard(props: CardProps) {
  const { run, projectId, card } = props
  const delivery = useAskAnswer(run, projectId)
  const { renderCard, engineDraftStore } = useRowControls(props, delivery)
  const ui = run.cardUis?.[card.id]
  // A checklist entry is its own decision here, not a tab containing every manual item.
  const resolved = cardViewFor(card, ui)
  const tab = {
    kind: 'card' as const, id: card.id, card, ui, ...resolved, label: card.title,
    blocking: card.blocking, isQuestion: resolved.view.id === 'question',
  }
  return (
    <CardEngineDraftContext.Provider value={engineDraftStore}>
      <ActionView tab={tab} runId={run.id} projectId={projectId} linkedCardId={null} hideHeader>
        <SingleCardPanel tab={tab} renderCard={renderCard} />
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

function StandaloneDecision({ run, projectId, onResolved, onStale }: CardDecisionProps & { run: ApiRun }) {
  const compact = !useIsDesktop()
  const replyDelivery = useAskAnswer(run, projectId)
  const sequences = run.waits?.flatMap(wait => wait.kind === 'human' && questionWaits({ waits: [wait] }) ? [wait.askSeq] : [])
  const history = useQuery({
    queryKey: [projectId, 'runs', 'standalone-ask', run.id, sequences],
    queryFn: ({ signal }) => getRunHistoryContext(run.id, { projectId, signal }),
    staleTime: 0, gcTime: 0, refetchOnMount: 'always',
  })
  if (history.isError) return <ReadError retry={() => void history.refetch()} />
  if (!history.data || !history.isFetchedAfterMount) return <span role="status">Loading question…</span>
  const ask = standaloneAsk(history.data.contextEvents as RunEvent[])
  const host = { ask, inlineDecision: true, replyDelivery }
  const tab = buildDockModel(run, host).tabs.find(item => item.kind === 'standalone-ask')
  if (!tab || (sequences && !sequences.includes(tab.ask.askSeq))) return <Stale onStale={onStale} />
  return (
    <ActionView tab={tab} runId={run.id} projectId={projectId} linkedCardId={null} hideHeader>
      <StandaloneAskView run={run} projectId={projectId} ask={tab.ask} host={host} surface="thread" compact={compact} onAnswered={onResolved} />
    </ActionView>
  )
}
