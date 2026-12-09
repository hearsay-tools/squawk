import {
  cardFieldSchema,
  isOpenCardPhase,
  type CardField,
  type CardResumeRefusal,
  type CardUiDescriptor,
  type SupervisorCard,
} from '@open-mercato/cezar-api-client/contract/cards'
import type { RunStatus } from '@open-mercato/cezar-api-client'
import { ApiError, formatApiError } from '@/api/client'
import { isHttpUrl } from '@/lib/utils'

/**
 * Pure presentation and policy helpers for the shared Supervisor Cards stack
 * (`.ai/specs/2026-12-06-supervisor-cards.md` §5 and Recorded Decision D1).
 */

export interface GroupedSupervisorCards {
  blocking: SupervisorCard[]
  operator: SupervisorCard[]
  supervisor: SupervisorCard[]
}

const SETTLED_CONTINUABLE_STATUSES: ReadonlySet<RunStatus> = new Set(['done', 'review', 'failed'])

/** Open or submitting cards partitioned into the three spec display tiers in creation order. */
export function groupOpenCards(cards: readonly SupervisorCard[] | undefined): GroupedSupervisorCards {
  const grouped: GroupedSupervisorCards = { blocking: [], operator: [], supervisor: [] }
  for (const card of cards ?? []) {
    if (!isOpenCardPhase(card.phase)) continue
    if (card.blocking) grouped.blocking.push(card)
    else if (card.authority === 'operator') grouped.operator.push(card)
    else grouped.supervisor.push(card)
  }
  return grouped
}

/** True when `run` has an open/submitting `question` card matching `ask` (or any open `question` card when `ask` is omitted). */
export function hasOpenQuestionCard(
  run: { cards?: readonly SupervisorCard[] | undefined } | undefined,
  ask?: { id?: string | undefined; askSeq?: number | undefined } | undefined,
): boolean {
  return (run?.cards ?? []).some((card) => {
    if (card.kind !== 'question' || !isOpenCardPhase(card.phase)) return false
    if (!ask) return true
    if (ask.askSeq !== undefined && card.payload.askSeq === ask.askSeq) return true
    if (ask.id !== undefined && card.payload.askRequestId === ask.id) return true
    return false
  })
}

/** Return the `askRequestId` payload of the first open `question` card, if any. */
export function openQuestionAskRequestId(cards: readonly SupervisorCard[] | undefined): string | undefined {
  for (const card of cards ?? []) {
    if (card.kind === 'question' && isOpenCardPhase(card.phase) && typeof card.payload.askRequestId === 'string') {
      return card.payload.askRequestId
    }
  }
  return undefined
}

export interface QuestionAnswerDraftLike {
  selections: Readonly<Record<number, string[]>>
  otherAnswers: Readonly<Record<number, string>>
  additionalComment: string
}

/** Project a shared `AnswerDraft` onto `SupervisorCardStack` form values for a `question` card. */
export function questionDraftToValues(
  fields: readonly CardField[],
  draft: QuestionAnswerDraftLike,
): Record<string, unknown> {
  const values: Record<string, unknown> = {}
  fields.forEach((field, index) => {
    if (field.type === 'text') {
      values[field.id] = draft.otherAnswers[index] ?? ''
    } else if (field.type === 'single_select') {
      const other = draft.otherAnswers[index]
      values[field.id] = other !== undefined && other !== '' ? other : (draft.selections[index]?.[0] ?? '')
    } else if (field.type === 'multi_select') {
      const base = draft.selections[index] ?? []
      const other = draft.otherAnswers[index]
      values[field.id] = other !== undefined && other !== '' ? [...base, other] : [...base]
    }
  })
  if (draft.additionalComment.trim()) {
    values.additionalComment = draft.additionalComment
  }
  return values
}

/** Apply one field update from `SupervisorCardStack` back into the shared `AnswerDraft`. */
export function applyQuestionFieldToDraft<T extends QuestionAnswerDraftLike>(
  fields: readonly CardField[],
  fieldId: string,
  next: unknown,
  previous: T,
): T {
  const index = fields.findIndex((field) => field.id === fieldId)
  if (index < 0) return previous
  const field = fields[index]!
  const selections = { ...previous.selections }
  const otherAnswers = { ...previous.otherAnswers }
  if (field.type === 'text') {
    const text = typeof next === 'string' ? next : ''
    if (text) otherAnswers[index] = text
    else delete otherAnswers[index]
  } else if (field.type === 'single_select') {
    const str = typeof next === 'string' ? next : ''
    const optionValues = new Set(field.options.map((opt) => opt.value))
    if (str && optionValues.has(str)) {
      selections[index] = [str]
      delete otherAnswers[index]
    } else if (str) {
      delete selections[index]
      otherAnswers[index] = str
    } else {
      delete selections[index]
      delete otherAnswers[index]
    }
  } else if (field.type === 'multi_select') {
    const list = Array.isArray(next) ? next.filter((entry): entry is string => typeof entry === 'string') : []
    const optionValues = new Set(field.options.map((opt) => opt.value))
    const chosen = list.filter((entry) => optionValues.has(entry))
    const custom = list.filter((entry) => !optionValues.has(entry)).join(', ')
    if (chosen.length > 0) selections[index] = chosen
    else delete selections[index]
    if (custom) otherAnswers[index] = custom
    else delete otherAnswers[index]
  }
  return { ...previous, selections, otherAnswers }
}

/** True when submitting `card` can invoke `Continue` on a settled task (Decision D1). */
export function cardWillContinueOnSubmit(
  card: Pick<SupervisorCard, 'notify'>,
  runStatus: RunStatus,
): boolean {
  return card.notify === 'always' && SETTLED_CONTINUABLE_STATUSES.has(runStatus)
}

const KIND_SUBMIT_LABEL: Record<string, string> = {
  manual: 'Done',
  start_task: 'Start',
  merge_pr: 'Merge',
  question: 'Answer',
}

/** Submit button label enforcing Decision D1 (`<Verb> & continue` whenever submit can resume). */
export function submitButtonLabel(
  card: Pick<SupervisorCard, 'kind' | 'notify'>,
  runStatus: RunStatus,
  ui?: CardUiDescriptor,
): string {
  const base = ui?.submitLabel?.trim() || KIND_SUBMIT_LABEL[card.kind] || 'Submit'
  if (!cardWillContinueOnSubmit(card, runStatus)) return base
  return /\s&\scontinue$/i.test(base) ? base : `${base} & continue`
}

/** In-flight label shown while a card submission is running. */
export function submittingButtonLabel(
  card: Pick<SupervisorCard, 'notify'>,
  runStatus: RunStatus,
): string {
  return cardWillContinueOnSubmit(card, runStatus) ? 'Continuing…' : 'Submitting…'
}

/** Header copy when more than one blocking card is open in the barrier (§5). */
export function barrierCounterLabel(blockingCount: number): string | undefined {
  if (blockingCount <= 1) return undefined
  return `${blockingCount} required items · task resumes when all ${blockingCount} are done`
}

/** Compact label for the static task-list card badge. */
export function cardBadgeLabel(count: number): string {
  return count === 1 ? '1 action' : `${count} actions`
}

/** Safe HTTP(S) link pill extracted from a card payload (`payload.url` + optional `payload.linkLabel`). */
export function cardLinkPill(card: Pick<SupervisorCard, 'payload'>): { href: string; label: string } | undefined {
  const rawUrl = card.payload.url
  if (typeof rawUrl !== 'string' || !isHttpUrl(rawUrl)) return undefined
  const rawLabel = card.payload.linkLabel
  if (typeof rawLabel === 'string' && rawLabel.trim().length > 0) {
    return { href: rawUrl, label: rawLabel.trim() }
  }
  try {
    const parsed = new URL(rawUrl)
    const path = parsed.pathname.replace(/\/+$/, '')
    const shortPath = path.length > 28 ? `${path.slice(0, 27)}…` : path
    return { href: rawUrl, label: shortPath ? `${parsed.host}${shortPath}` : parsed.host }
  } catch {
    return { href: rawUrl, label: 'Open link' }
  }
}

function questionPayloadFields(payload: Record<string, unknown>): CardField[] {
  if (!Array.isArray(payload.questions)) return []
  const fields: CardField[] = []
  payload.questions.forEach((entry, index) => {
    if (!entry || typeof entry !== 'object') return
    const q = entry as {
      id?: unknown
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

/** Declarative `CardField[]` from server-supplied `cardUis` descriptor, falling back to `payload.fields` or `question` payload (§5). */
export function cardFieldsOf(
  card: Pick<SupervisorCard, 'payload'> & { kind?: string | undefined },
  ui?: CardUiDescriptor,
): CardField[] {
  const raw = ui ? ui.fields : card.payload.fields
  if (Array.isArray(raw)) {
    const fields: CardField[] = []
    for (const entry of raw) {
      const parsed = cardFieldSchema.safeParse(entry)
      if (parsed.success) fields.push(parsed.data)
    }
    return fields
  }
  if (card.kind === 'question') return questionPayloadFields(card.payload)
  return []
}

type TextCardField = Extract<CardField, { type: 'text' }>
type ToggleCardField = Extract<CardField, { type: 'toggle' }>

/** One drawn unit of a card's field grid. */
export type CardFieldItem =
  | { kind: 'field'; field: CardField }
  | { kind: 'toggles'; fields: ToggleCardField[] }
  | { kind: 'detail'; fields: TextCardField[] }

/** A text field the server marked as detail: edited behind a preview row on a phone. */
export function isDetailField(field: CardField): field is TextCardField {
  return field.type === 'text' && field.detail === true
}

/**
 * The grid items of a card. With `collapseDetail` every detail field folds into one `detail`
 * item at the position of the first; consecutive toggle fields read as one list.
 */
export function layoutCardFields(fields: readonly CardField[], collapseDetail: boolean): CardFieldItem[] {
  const items: CardFieldItem[] = []
  for (const field of fields) {
    if (collapseDetail && isDetailField(field)) {
      const existing = items.find((item): item is Extract<CardFieldItem, { kind: 'detail' }> => item.kind === 'detail')
      if (existing) existing.fields.push(field)
      else items.push({ kind: 'detail', fields: [field] })
      continue
    }
    const last = items[items.length - 1]
    if (field.type === 'toggle' && last?.kind === 'toggles') last.fields.push(field)
    else if (field.type === 'toggle') items.push({ kind: 'toggles', fields: [field] })
    else items.push({ kind: 'field', field })
  }
  return items
}

/** The submitted value of an `engine` field; a missing key means "use the default". */
export interface CardEngineValue {
  runner?: string
  model?: string
  effort?: string
}

type EngineCardField = Extract<CardField, { type: 'engine' }>

/** The proposed defaults of an `engine` field as a form value (absent keys stay absent). */
export function engineFieldDefaults(field: Pick<EngineCardField, 'runner' | 'model' | 'effort'>): CardEngineValue {
  return {
    ...(field.runner ? { runner: field.runner } : {}),
    ...(field.model ? { model: field.model } : {}),
    ...(field.effort ? { effort: field.effort } : {}),
  }
}

/** Project a resolved run body (`engineRunBody`) onto an `engine` field value, dropping empty keys. */
export function engineValueOf(body: { runner?: string | undefined; model?: string | undefined; effort?: string | undefined }): CardEngineValue {
  return engineFieldDefaults(body)
}

/** True when two `engine` field values name the same runner, model and effort. */
export function sameEngineValue(a: unknown, b: unknown): boolean {
  const left = (a && typeof a === 'object' ? a : {}) as CardEngineValue
  const right = (b && typeof b === 'object' ? b : {}) as CardEngineValue
  return left.runner === right.runner && left.model === right.model && left.effort === right.effort
}

/** Seed initial form state from declarative `CardField[]` defaults. */
export function initialCardValues(fields: readonly CardField[]): Record<string, unknown> {
  const values: Record<string, unknown> = {}
  for (const field of fields) {
    if (field.type === 'text') values[field.id] = field.defaultValue ?? ''
    else if (field.type === 'single_select') values[field.id] = field.defaultValue ?? ''
    else if (field.type === 'multi_select') values[field.id] = [...(field.defaultValues ?? [])]
    else if (field.type === 'toggle') values[field.id] = field.defaultValue ?? false
    else if (field.type === 'engine') values[field.id] = engineFieldDefaults(field)
  }
  return values
}

/** True when any required text or choice field is missing a non-empty value. */
export function hasMissingRequiredField(
  fields: readonly CardField[],
  values: Readonly<Record<string, unknown>>,
): boolean {
  return fields.some((field) => {
    if (field.type === 'text' && field.required) {
      const value = values[field.id]
      return typeof value !== 'string' || value.trim().length === 0
    }
    if (field.type === 'single_select' && field.required) {
      const value = values[field.id]
      return typeof value !== 'string' || value.trim().length === 0
    }
    if (field.type === 'multi_select' && field.required) {
      const value = values[field.id]
      return !Array.isArray(value) || value.every((entry) => typeof entry !== 'string' || entry.trim().length === 0)
    }
    return false
  })
}

/** Human-readable explanation when a card submit succeeds without resuming a settled task. */
export function describeResumeRefusal(refusal: CardResumeRefusal, cardTitle: string): string {
  switch (refusal) {
    case 'no_session':
      return `"${cardTitle}" was recorded, but the task could not resume because it has no resumable agent session. Continue manually or start a new task.`
    case 'cancelled':
      return `"${cardTitle}" was recorded. Cancelled tasks are not resumed automatically; continue the task manually if you want it to run again.`
    case 'unavailable':
      return `"${cardTitle}" was recorded, but resuming the task is currently unavailable. Check the task status and continue manually when ready.`
  }
}

/** Actionable error text for failed card submit/dismiss requests (never discards operator input). */
export function describeCardActionError(error: unknown, action: 'submit' | 'dismiss'): string {
  if (error instanceof ApiError) {
    if (error.status === 0) {
      return 'Cannot reach the Squawk server. Your input is kept; check your connection and try again.'
    }
    if (error.status === 409) {
      if (error.code === 'card_already_submitting') {
        return 'This item is already being submitted. Wait for it to finish or refresh the task.'
      }
      if (error.code === 'card_already_submitted') {
        return 'This item was already completed elsewhere. Refreshing the list now.'
      }
      if (error.code === 'blocking_card') {
        return 'Required items cannot be dismissed. Complete the action to unblock the task.'
      }
      if (error.code === 'incompatible_state') {
        return `${formatApiError(error)} Refreshing the task state now.`
      }
      return `${formatApiError(error)} Check the task status and try again.`
    }
    if (error.status === 403) {
      return `${formatApiError(error)} Only an operator can complete this action.`
    }
    return `${formatApiError(error)} Your input is kept; try again.`
  }
  const verb = action === 'dismiss' ? 'dismiss' : 'submit'
  return `Could not ${verb} this item: ${formatApiError(error)}. Your input is kept; try again.`
}
