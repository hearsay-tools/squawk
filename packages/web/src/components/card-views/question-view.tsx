import { useState } from 'react'
import { cardFieldSchema, emptyCardViewPropsSchema, isOpenCardPhase, type CardField, type SupervisorCard } from '@open-mercato/cezar-api-client/contract/cards'
import type { ApiRun, UiAskQuestion } from '@open-mercato/cezar-api-client'
import { useSubmitRunCard } from '@/api/queries'
import { Button } from '@/components/ui/button'
import { toast } from '@/components/ui/toaster'
import { describeCardActionError, describeResumeRefusal } from '@/lib/supervisor-cards'
import type { AskAnswerDelivery } from '@/routes/task-thread/ask-answer'
import { AskCard, type AskOptionsAnswers, type AskOptionsDelivery } from '@/routes/task-thread/ask-card'
import { QuestionViewLayout } from '@/routes/task-thread/question-view'
import type { ThreadAsk } from '@/routes/task-thread/thread-state'
import type { CardViewDefinition, CardViewHost, CardViewProps } from './types'

/**
 * The built-in `question` card view (`.ai/specs/2026-12-09-supervisor-card-views.md` §2,
 * `.ai/specs/2026-12-10-questions-as-cards.md` Slice 2).
 * Builds `AskCard` directly from each open `question` card in `run.cards` (no parallel
 * `pendingAsks` state), routes Options through the Supervisor Card submit endpoint, and submits
 * inline `Write a reply` directly for that card (`askSeq`).
 */

/** The card records its ask by `askRequestId` and by `askSeq`. The store redacts a payload string
 *  that looks like a secret, so an `askRequestId` can differ from the transcript's; `askSeq`, the
 *  `seq` of the ask's `ask.requested` event, cannot. */
export function matchesQuestionCardAsk(card: SupervisorCard, ask: ThreadAsk): boolean {
  if (card.kind !== 'question') return false
  if (typeof card.payload.askRequestId === 'string' && card.payload.askRequestId === ask.id) return true
  return typeof card.payload.askSeq === 'number' && ask.askSeq !== undefined && card.payload.askSeq === ask.askSeq
}

const coversQuestionCardAsk = matchesQuestionCardAsk

function extractQuestionOptions(raw: unknown): Array<{ label: string; description?: string }> | undefined {
  if (!Array.isArray(raw)) return undefined
  return raw
    .filter((opt): opt is { label: string; description?: string } =>
      Boolean(opt && typeof opt === 'object' && typeof (opt as { label?: unknown }).label === 'string'))
    .map((opt) => ({
      label: opt.label,
      ...(typeof opt.description === 'string' ? { description: opt.description } : {}),
    }))
}

function toUiAskQuestion(entry: unknown): UiAskQuestion | undefined {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return undefined
  const q = entry as {
    id?: unknown
    header?: unknown
    question?: unknown
    options?: unknown
    multiSelect?: unknown
    allowFreeText?: unknown
  }
  if (typeof q.header !== 'string' || typeof q.question !== 'string') return undefined
  if (q.options !== undefined && !Array.isArray(q.options)) return undefined
  const options = extractQuestionOptions(q.options)
  return {
    ...(typeof q.id === 'string' ? { id: q.id } : {}),
    header: q.header,
    question: q.question,
    ...(options !== undefined ? { options } : {}),
    ...(q.multiSelect === true ? { multiSelect: true } : {}),
    ...(typeof q.allowFreeText === 'boolean' ? { allowFreeText: q.allowFreeText } : {}),
  }
}

/** Build a `ThreadAsk` directly from a `question` card's own record (`run.cards`). */
export function threadAskFromQuestionCard(
  card: SupervisorCard,
  run?: Pick<ApiRun, 'delegation'> | undefined,
): ThreadAsk | undefined {
  if (card.kind !== 'question') return undefined
  if (!Array.isArray(card.payload.questions)) return undefined
  const questions = card.payload.questions
    .map(toUiAskQuestion)
    .filter((item): item is UiAskQuestion => item !== undefined)
  if (questions.length === 0) return undefined
  const askSeq = typeof card.payload.askSeq === 'number' && Number.isInteger(card.payload.askSeq) && card.payload.askSeq > 0
    ? card.payload.askSeq
    : undefined
  const askRequestId = typeof card.payload.askRequestId === 'string' && card.payload.askRequestId !== ''
    ? card.payload.askRequestId
    : undefined
  const context = typeof card.context === 'string' && card.context !== '' ? card.context : undefined
  return {
    kind: 'ask',
    id: askRequestId ?? card.id,
    questions,
    ...(context !== undefined ? { context } : {}),
    ...(askSeq !== undefined ? { askSeq } : {}),
    ...(card.createdAt ? { ts: card.createdAt } : {}),
    resolved: !isOpenCardPhase(card.phase),
    ...(run?.delegation?.role === 'worker' ? { parentRunId: run.delegation.parentRunId } : {}),
  }
}

function resolveQuestionCardAsk(
  card: SupervisorCard,
  run: Pick<ApiRun, 'delegation'> | undefined,
  host: CardViewHost | undefined,
): ThreadAsk | undefined {
  if (host?.ask && matchesQuestionCardAsk(card, host.ask)) return host.ask
  return threadAskFromQuestionCard(card, run)
}

function questionPayloadFields(payload: Record<string, unknown>): CardField[] {
  if (!Array.isArray(payload.questions)) return []
  const fields: CardField[] = []
  payload.questions.forEach((entry, index) => {
    if (!entry || typeof entry !== 'object') return
    const q = entry as {
      header?: unknown
      question?: unknown
      options?: unknown
      multiSelect?: unknown
      allowFreeText?: unknown
    }
    if (typeof q.header !== 'string' || typeof q.question !== 'string') return
    const id = `q_${index}`
    const rawOptions = extractQuestionOptions(q.options)?.map((opt) => ({
      value: opt.label,
      label: opt.label,
      ...(opt.description !== undefined ? { description: opt.description } : {}),
    }))
    const candidate = !rawOptions || rawOptions.length === 0
      ? { id, type: 'text', label: q.question, header: q.header, placeholder: 'Write your answer…', multiline: true, required: true }
      : {
          id,
          type: q.multiSelect === true ? 'multi_select' : 'single_select',
          label: q.question,
          header: q.header,
          options: rawOptions,
          allowFreeText: q.allowFreeText !== false,
          required: true,
        }
    const parsed = cardFieldSchema.safeParse(candidate)
    if (parsed.success) fields.push(parsed.data)
  })
  return fields
}

/** Map structured `AskCard` Options answers onto `question` card submit values (`q_0`, `q_1`, …). */
export function answersToQuestionCardValues(
  questions: readonly UiAskQuestion[],
  fields: readonly CardField[],
  answers: AskOptionsAnswers,
): Record<string, unknown> {
  const values: Record<string, unknown> = {}
  questions.forEach((question, index) => {
    const fieldId = fields[index]?.id ?? `q_${index}`
    const other = answers.otherAnswers[index]
    if (!question.options) {
      values[fieldId] = other ?? ''
    } else if (question.multiSelect) {
      const base = answers.selections[index] ?? []
      const custom = other?.trim()
      values[fieldId] = custom ? [...base, custom] : [...base]
    } else {
      values[fieldId] = other !== undefined && other !== '' ? other : (answers.selections[index]?.[0] ?? '')
    }
  })
  if (answers.additionalComment.trim()) {
    values.additionalComment = answers.additionalComment
  }
  return values
}

function renderAskDismissRow(card: SupervisorCard | undefined, dismiss: (() => void) | undefined, busy: boolean | undefined) {
  if (!card || card.blocking || !dismiss) return null
  return (
    <div className="flex justify-end px-1 pt-1.5">
      <Button
        type="button"
        size="sm"
        variant="ghost"
        data-action="card-dismiss"
        disabled={busy}
        aria-label={`Dismiss: ${card.title}`}
        onClick={dismiss}
      >
        Dismiss
      </Button>
    </div>
  )
}

function renderAskSurface({
  run,
  projectId,
  ask,
  card,
  host,
  surface,
  compact,
  drawerSlot,
  delivery,
  optionsDelivery,
  sendLabel,
  onAnswered,
  dismiss,
  busy,
}: {
  run: ApiRun
  projectId: string | undefined
  ask: ThreadAsk
  card?: SupervisorCard | undefined
  host: CardViewHost | undefined
  surface: 'thread' | 'drawer'
  compact: boolean
  drawerSlot: string
  delivery: AskAnswerDelivery | undefined
  optionsDelivery?: AskOptionsDelivery | undefined
  sendLabel?: string | undefined
  onAnswered?: (() => void) | undefined
  dismiss?: (() => void) | undefined
  busy?: boolean | undefined
}) {
  const dismissRow = renderAskDismissRow(card, dismiss, busy)
  const draftKey = card?.id ?? ask.id

  if (surface === 'drawer') {
    // The drawer shows the Question view (spec 2026-12-09-supervisor-card-views §2): the context
    // scrolls and the card stays pinned under it, so a long context never pushes the answer away.
    return (
      <div data-slot={drawerSlot} className="-mx-4 flex min-h-0 flex-1 flex-col">
        <QuestionViewLayout
          runId={run.id}
          context={ask.context}
          contextTs={ask.ts}
          card={
            <>
              <AskCard
                key={draftKey}
                ask={ask}
                draftKey={draftKey}
                run={run}
                projectId={projectId}
                surface="question"
                replyMode={false}
                delivery={delivery}
                optionsDelivery={optionsDelivery}
                sendLabel={sendLabel}
                onAnswered={onAnswered}
                compact={compact}
              />
              {dismissRow}
            </>
          }
        />
      </div>
    )
  }

  const onShowOrigin = host?.onShowOrigin
  const askCard = (
    <AskCard
      key={draftKey}
      ask={{ ...ask, placement: 'pinned' }}
      draftKey={draftKey}
      run={run}
      projectId={projectId}
      surface="decision-zone"
      replyMode={host?.replyDelivery !== undefined && (card === undefined || ask.askSeq !== undefined)}
      delivery={delivery}
      optionsDelivery={optionsDelivery}
      sendLabel={sendLabel}
      onShowOrigin={onShowOrigin ? () => onShowOrigin(ask) : undefined}
      onAnswered={onAnswered}
      onStop={host?.stop?.onStop}
      stopping={host?.stop?.stopping}
      onFinish={host?.finish?.onFinish}
      finishing={host?.finish?.finishing}
      compact={compact}
    />
  )

  return (
    <div
      data-slot="question-card-detached"
      className="min-w-0 [&>[data-slot=ask-card]]:rounded-b-xl [&>[data-slot=ask-card]]:border-b"
    >
      {askCard}
      {dismissRow}
    </div>
  )
}

function QuestionCardView({
  run,
  projectId,
  card,
  fields,
  submit,
  submitLabel,
  dismiss,
  onSettled,
  busy,
  error,
  surface,
  compact,
  host,
}: CardViewProps<Record<string, never>>) {
  const ask = resolveQuestionCardAsk(card, run, host)
  if (!ask) return null

  const effectiveDelivery: AskAnswerDelivery = host?.replyDelivery
    ? {
        ...host.replyDelivery,
        isPending: busy || host.replyDelivery.isPending,
        error: error ?? host.replyDelivery.error,
        send: async (text, images, askSeq) => {
          const boundSeq = askSeq ?? ask.askSeq
          if (boundSeq === undefined) return 'Reply delivery requires a question sequence.'
          const result = await host.replyDelivery!.send(text, images, boundSeq)
          if (result === undefined) onSettled?.()
          return result
        },
      }
    : {
        mode: 'live',
        isPending: busy,
        error,
        send: async () => 'Reply delivery is not available here.',
      }

  const optionsDelivery = (answers: AskOptionsAnswers) =>
    submit(answersToQuestionCardValues(ask.questions, fields, answers))

  return renderAskSurface({
    run,
    projectId,
    ask,
    card,
    host,
    surface,
    compact,
    drawerSlot: 'question-card-drawer-view',
    delivery: effectiveDelivery,
    optionsDelivery,
    sendLabel: submitLabel,
    dismiss,
    busy,
  })
}

/** Card-bound Options submission for `QuestionView` surfaces outside `SupervisorCardStack` (side pane, whole-page Question tab). */
export function useQuestionCardOptionsDelivery(
  run: ApiRun,
  card: SupervisorCard | undefined,
  ask: ThreadAsk | undefined,
  projectId?: string | undefined,
): { optionsDelivery: AskOptionsDelivery | undefined; isPending: boolean; error: string | undefined } {
  const submitMutation = useSubmitRunCard(run.id, projectId)
  const [error, setError] = useState<string | undefined>(undefined)
  if (!card || !ask) return { optionsDelivery: undefined, isPending: false, error: undefined }
  const uiFields = run.cardUis?.[card.id]?.fields
  const fields = uiFields && uiFields.length > 0 ? uiFields : questionPayloadFields(card.payload)
  const optionsDelivery: AskOptionsDelivery = async (answers) => {
    setError(undefined)
    try {
      const response = await submitMutation.mutateAsync({
        cardId: card.id,
        values: answersToQuestionCardValues(ask.questions, fields, answers),
      })
      if (!response.resumed && response.resumeRefusal) {
        toast(describeResumeRefusal(response.resumeRefusal, card.title))
      }
      return undefined
    } catch (err) {
      const message = describeCardActionError(err, 'submit')
      setError(message)
      return message
    }
  }
  return {
    optionsDelivery,
    isPending: submitMutation.isPending || card.phase === 'submitting',
    error,
  }
}

/** Pending ask without a matching `question` card (pre-cards run or card-limit run): uses the ask seam for both modes. */
export function StandaloneAskView({
  run,
  projectId,
  ask,
  host,
  surface,
  compact,
  onAnswered,
}: {
  run: ApiRun
  projectId: string | undefined
  ask: ThreadAsk
  host: CardViewHost
  surface: 'thread' | 'drawer'
  compact: boolean
  onAnswered?: (() => void) | undefined
}) {
  return renderAskSurface({
    run,
    projectId,
    ask,
    host,
    surface,
    compact,
    drawerSlot: 'standalone-ask-drawer-view',
    delivery: host.replyDelivery,
    onAnswered,
  })
}

export const questionView: CardViewDefinition<Record<string, never>> = {
  id: 'question',
  propsSchema: emptyCardViewPropsSchema,
  frame: 'own',
  canRender: (card, host) => Boolean(resolveQuestionCardAsk(card, undefined, host)),
  coversHostAsk: coversQuestionCardAsk,
  fallbackFields: (card) => (card.kind === 'question' ? questionPayloadFields(card.payload) : undefined),
  Open: QuestionCardView,
}
