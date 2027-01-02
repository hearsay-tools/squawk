import {
  CARD_CHANGED_CODE,
  cardFieldSchema,
  cardNeedsAttention,
  type CardField,
  type CardResumeRefusal,
  type CardUiDescriptor,
  type SupervisorCard,
} from '@open-mercato/cezar-api-client/contract/cards'
import type { RunStatus } from '@open-mercato/cezar-api-client'
import { pullRequestUrlParts } from '@open-mercato/cezar-api-client/contract/pull-request-urls'
import { ApiError, formatApiError } from '@/api/client'
import { shortSha } from '@/components/data-primitives'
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

/** Human-readable card or decision kind label shared across the Needs you page and Task tab. */
export function cardKindLabel(kind: string): string {
  if (kind === 'merge_pr') return 'Merge PR'
  return kind.charAt(0).toUpperCase() + kind.slice(1).replaceAll('_', ' ')
}

const SETTLED_CONTINUABLE_STATUSES: ReadonlySet<RunStatus> = new Set(['done', 'review', 'failed'])

/** Open or submitting cards partitioned into the three spec display tiers in creation order. */
export function groupOpenCards(cards: readonly SupervisorCard[] | undefined): GroupedSupervisorCards {
  const grouped: GroupedSupervisorCards = { blocking: [], operator: [], supervisor: [] }
  for (const card of cards ?? []) {
    if (!cardNeedsAttention(card)) continue
    if (card.blocking) grouped.blocking.push(card)
    else if (card.authority === 'operator') grouped.operator.push(card)
    else grouped.supervisor.push(card)
  }
  return grouped
}

/** True when submitting `card` can invoke `Continue` on a settled task (Decision D1). */
export function cardWillContinueOnSubmit(
  card: Pick<SupervisorCard, 'notify'> & { kind?: string },
  runStatus: RunStatus,
  values?: Readonly<Record<string, unknown>>,
): boolean {
  if (card.notify !== 'always' || !SETTLED_CONTINUABLE_STATUSES.has(runStatus)) return false
  return card.kind !== 'review_threads' || Object.entries(values ?? {}).some(([id, value]) => id.startsWith('choice:') && value === 'return')
}

const KIND_SUBMIT_LABEL: Record<string, string> = {
  manual: 'Done',
  start_task: 'Start task',
  merge_pr: 'Merge',
  review_threads: 'Send choices',
  question: 'Answer',
}

/** Submit button label enforcing Decision D1 (`<Verb> & continue` whenever submit can resume). */
export function submitButtonLabel(
  card: Pick<SupervisorCard, 'kind' | 'notify'>,
  runStatus: RunStatus,
  ui?: CardUiDescriptor,
  values?: Readonly<Record<string, unknown>>,
): string {
  const base = ui?.submitLabel?.trim() || KIND_SUBMIT_LABEL[card.kind] || 'Submit'
  if (!cardWillContinueOnSubmit(card, runStatus, values)) return base
  return /\s&\scontinue$/i.test(base) ? base : `${base} & continue`
}

/** In-flight label shown while a card submission is running. */
export function submittingButtonLabel(
  card: Pick<SupervisorCard, 'notify'> & { kind?: string },
  runStatus: RunStatus,
  values?: Readonly<Record<string, unknown>>,
): string {
  return cardWillContinueOnSubmit(card, runStatus, values) ? 'Continuing…' : 'Submitting…'
}

/** Desktop strip barrier copy when 2 or more blocking cards are open across all kinds (D4). */
export function barrierCounterLabel(blockingCount: number): string | undefined {
  if (blockingCount <= 1) return undefined
  return `${blockingCount} required before the task resumes`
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

/** Declarative `CardField[]` from server-supplied `cardUis` descriptor, falling back to `payload.fields` (§5). */
export function cardFieldsOf(
  card: Pick<SupervisorCard, 'payload'>,
  ui?: CardUiDescriptor,
): CardField[] {
  const raw = ui ? ui.fields : card.payload.fields
  if (!Array.isArray(raw)) return []
  const fields: CardField[] = []
  for (const entry of raw) {
    const parsed = cardFieldSchema.safeParse(entry)
    if (parsed.success) fields.push(parsed.data)
  }
  return fields
}

type ToggleCardField = Extract<CardField, { type: 'toggle' }>

/** One drawn unit of a card's field grid. */
export type CardFieldItem =
  | { kind: 'field'; field: CardField }
  | { kind: 'toggles'; fields: ToggleCardField[] }

/** The grid items of a card: consecutive toggle fields read as one list. */
export function layoutCardFields(fields: readonly CardField[]): CardFieldItem[] {
  const items: CardFieldItem[] = []
  for (const field of fields) {
    const last = items[items.length - 1]
    if (field.type === 'toggle' && last?.kind === 'toggles') last.fields.push(field)
    else if (field.type === 'toggle') items.push({ kind: 'toggles', fields: [field] })
    else items.push({ kind: 'field', field })
  }
  return items
}

type SingleSelectCardField = Extract<CardField, { type: 'single_select' }>

/**
 * True when a `single_select` is drawn as the shared select: no option carries a `description`
 * and the field takes no free text. Every other select field draws option buttons.
 */
export function drawsAsSelect(field: CardField): field is SingleSelectCardField {
  return field.type === 'single_select' && field.allowFreeText !== true && field.options.every((option) => !option.description)
}

const GIT_SHA = /^[0-9a-f]{40}$/i

/** A text value for a summary line: a 40-hex git SHA is cut to the shared short SHA, a pull request URL to `owner/repo#n`. */
function shortCardText(text: string): string {
  if (GIT_SHA.test(text)) return shortSha(text)
  const pr = pullRequestUrlParts(text)
  return pr ? `${pr.owner}/${pr.repo}#${pr.number}` : text
}

/** A chosen value as its button or select item names it; a free-text value stands for itself. */
function optionText(field: Extract<CardField, { type: 'single_select' | 'multi_select' }>, value: string): string {
  return field.options.find((option) => option.value === value)?.label ?? value.trim()
}

function foldedFieldText(field: CardField, value: unknown): string {
  switch (field.type) {
    case 'text':
      return typeof value === 'string' ? shortCardText(value.trim()) : ''
    case 'single_select':
      return typeof value === 'string' ? optionText(field, value) : ''
    case 'multi_select':
      return Array.isArray(value) ? value.map((entry) => optionText(field, String(entry))).filter((text) => text !== '').join(', ') : ''
    case 'toggle':
      return value === true ? field.label : ''
    case 'display':
      return field.value
    case 'engine':
      return ''
  }
}

/** The current non-empty values of the folded fields, joined for the disclosure's summary line. */
export function advancedFieldsSummary(
  fields: readonly CardField[],
  values: Readonly<Record<string, unknown>>,
): string {
  return fields.map((field) => foldedFieldText(field, values[field.id])).filter((text) => text !== '').join(' · ')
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

/** A person's edit of one field, with the field as it was drawn at the edit. */
export interface CardFieldEdit {
  field: CardField
  value: unknown
}

type ChoiceCardField = Extract<CardField, { type: 'single_select' | 'multi_select' }>

const sameJson = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)

/** An engine field also reports the default that its pills resolved to, which is no edit. */
function isEngineDefault({ field, value }: CardFieldEdit): boolean {
  return field.type === 'engine' && sameEngineValue(value, engineFieldDefaults(field))
}

/** True when a toggle or an engine field still asks the same. */
function sameQuestion(was: CardField, now: CardField): boolean {
  const words = (field: CardField) => [field.label, 'description' in field ? field.description : undefined]
  return sameJson(words(was), words(now))
}

function sameChoice(was: ChoiceCardField, now: ChoiceCardField): boolean {
  return was.label === now.label && sameJson(was.options, now.options)
}

/** Chosen options stay only while label and options are the same; typed text stays while the field takes it. */
function keptChoice(was: ChoiceCardField, now: ChoiceCardField, value: unknown): unknown {
  if (was.type !== now.type) return undefined
  if (sameChoice(was, now)) return value
  const options = new Set(was.options.map((option) => option.value))
  const typed = [value].flat().map(String).filter((entry) => entry !== '' && !options.has(entry))
  if (!now.allowFreeText || typed.length === 0) return undefined
  return now.type === 'multi_select' ? [...new Set([...(now.defaultValues ?? []), ...typed])] : typed[0]
}

/**
 * The value an edit still gives `now`, which can differ from the field that the person edited: the
 * agent can replace an open card. Undefined takes the new default. Typed text stays while its field
 * exists. A choice, toggle or engine pick answers its own label and options only.
 */
function keptEdit(edit: CardFieldEdit, now: CardField): unknown {
  const { field: was, value } = edit
  if (isEngineDefault(edit)) return undefined
  if (was.type === 'single_select' || was.type === 'multi_select') {
    return now.type === 'single_select' || now.type === 'multi_select' ? keptChoice(was, now, value) : undefined
  }
  if (was.type !== now.type) return undefined
  return now.type === 'text' || sameQuestion(was, now) ? value : undefined
}

/** The form values of a card: the field defaults, and over them the edits that still answer their field. */
export function cardFormValues(
  fields: readonly CardField[],
  edits: Readonly<Record<string, CardFieldEdit>> | undefined,
): Record<string, unknown> {
  const values = initialCardValues(fields)
  for (const field of fields) {
    const edit = edits?.[field.id]
    const kept = edit ? keptEdit(edit, field) : undefined
    if (kept !== undefined) values[field.id] = kept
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

/** Said once when an agent replaced the content of a card that is on the screen, or a submit was refused for it. */
export const CARD_CHANGED_NOTICE = 'This card changed. Check it before you submit.'

/** True for the refusal of a submit of content that is not the card's any more. */
export function isCardChangedError(error: unknown): boolean {
  return error instanceof ApiError && error.code === CARD_CHANGED_CODE
}

/** Actionable error text for failed card submit/dismiss requests (never discards operator input). */
export function describeCardActionError(error: unknown, action: 'submit' | 'dismiss'): string {
  if (isCardChangedError(error)) return CARD_CHANGED_NOTICE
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
      if (error.code === 'threads_unavailable') return formatApiError(error)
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
