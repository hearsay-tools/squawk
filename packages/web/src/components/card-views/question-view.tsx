import { cardFieldSchema, emptyCardViewPropsSchema, openCardCountOf, type CardField, type SupervisorCard } from '@open-mercato/cezar-api-client/contract/cards'
import type { ApiRun, UiAskQuestion } from '@open-mercato/cezar-api-client'
import { Button } from '@/components/ui/button'
import type { AskAnswerDelivery } from '@/routes/task-thread/ask-answer'
import { AskCard, AskContext, type AskOptionsAnswers, type AskOptionsDelivery } from '@/routes/task-thread/ask-card'
import { TaskFileScope } from '@/routes/task-thread/task-file-scope'
import type { ThreadAsk } from '@/routes/task-thread/thread-state'
import type { CardViewDefinition, CardViewHost, CardViewProps } from './types'

/**
 * The built-in `question` card view (`.ai/specs/2026-12-09-supervisor-card-views.md` §2).
 * Draws ask-linked `question` cards with `AskCard` while routing Options answers through
 * the Supervisor Card submit endpoint and keeping Write a reply on the ask seam.
 */

function matchesQuestionCardAsk(card: SupervisorCard, ask: ThreadAsk): boolean {
  return card.kind === 'question'
    && typeof card.payload.askRequestId === 'string'
    && card.payload.askRequestId === ask.id
}

function coversQuestionCardAsk(card: SupervisorCard, ask: ThreadAsk): boolean {
  if (card.kind !== 'question') return false
  if (typeof card.payload.askRequestId === 'string' && card.payload.askRequestId === ask.id) return true
  if (typeof card.payload.askSeq === 'number' && ask.askSeq !== undefined && card.payload.askSeq === ask.askSeq) return true
  return false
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
    const rawOptions = Array.isArray(q.options)
      ? q.options
        .filter((opt): opt is { label: string; description?: string } =>
          Boolean(opt && typeof opt === 'object' && typeof (opt as { label?: unknown }).label === 'string'))
        .map((opt) => ({
          value: opt.label,
          label: opt.label,
          ...(typeof opt.description === 'string' ? { description: opt.description } : {}),
        }))
      : undefined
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

function isJoinedToThreadComposer(
  run: ApiRun,
  ask: ThreadAsk,
  card: SupervisorCard | undefined,
): boolean {
  if (card && !card.blocking) return false
  const openCount = openCardCountOf(run)
  if (openCount === 0) return card === undefined
  return openCount === 1 && card !== undefined && coversQuestionCardAsk(card, ask)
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
  const dismissRow = card && !card.blocking && dismiss ? (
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
  ) : null

  if (surface === 'drawer') {
    return (
      <div data-slot={drawerSlot} className="flex flex-col gap-3">
        {ask.context ? (
          <TaskFileScope runId={run.id}>
            <AskContext text={ask.context} ts={ask.ts} />
          </TaskFileScope>
        ) : null}
        <AskCard
          key={ask.id}
          ask={ask}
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
      </div>
    )
  }

  const askCard = (
    <AskCard
      key={ask.id}
      ask={{ ...ask, placement: 'pinned' }}
      run={run}
      projectId={projectId}
      surface="decision-zone"
      replyMode={host?.replyDelivery !== undefined}
      hideReplyBody
      delivery={delivery}
      optionsDelivery={optionsDelivery}
      sendLabel={sendLabel}
      onShowOrigin={host?.onShowOrigin}
      onStop={host?.stop?.onStop}
      stopping={host?.stop?.stopping}
      onFinish={host?.finish?.onFinish}
      finishing={host?.finish?.finishing}
      fold={host?.fold}
      compact={compact}
    />
  )

  if (isJoinedToThreadComposer(run, ask, card) && dismissRow === null) return askCard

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
  busy,
  error,
  surface,
  compact,
  host,
}: CardViewProps<Record<string, never>>) {
  const ask = host?.ask
  if (!ask) return null

  const effectiveDelivery: AskAnswerDelivery = host?.replyDelivery
    ? {
        ...host.replyDelivery,
        isPending: busy || host.replyDelivery.isPending,
        error: error ?? host.replyDelivery.error,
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
  canRender: (card, host) => Boolean(host?.ask && matchesQuestionCardAsk(card, host.ask)),
  coversHostAsk: coversQuestionCardAsk,
  fallbackFields: (card) => (card.kind === 'question' ? questionPayloadFields(card.payload) : undefined),
  Open: QuestionCardView,
}
