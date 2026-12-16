import { productCommand } from '@/lib/product-name'
import { runTitle } from '@/lib/task-groups'
import type { ApiRun, RelatedRunTitle, Runner, RunSummary } from '@open-mercato/cezar-api-client'

import type { StatusDotShape, StatusDotTone } from '@/components/status-dot'

import type { ThreadConversationMessage } from './thread-state'
import { clockLabel, turnDuration } from './thread-time'

type TaskTitle = string | { title: string; squawkCode: string }
export type TaskTitleMap = Readonly<Record<string, TaskTitle>>

export function taskTitleEntry(run: RelatedRunTitle): TaskTitle {
  const title = runTitle(run)
  return run.squawkCode ? { title, squawkCode: run.squawkCode } : title
}

export type RecipientBackendMap = Readonly<Record<string, Runner | undefined>>

/** The current session's backend can override the run's original runner. List rows are
 *  summaries (#817) that carry it pre-derived; the open run is a full record. */
export function recipientBackendsFromRuns(current: ApiRun, runs: readonly RunSummary[] | undefined): RecipientBackendMap {
  const backends: Record<string, Runner | undefined> = {}
  for (const run of runs ?? []) backends[run.id] = run.currentStepBackend ?? run.runner
  backends[current.id] = current.steps.find(step => step.id === current.currentStepId)?.backend ?? current.runner
  return backends
}

/** `related` is the relationships answer's titles (#864): the parent and workers the run list no
 *  longer carries once they are archived. A run list row wins, as the fresher of the two. */
export function titlesFromRuns(current: ApiRun, runs: readonly RunSummary[] | undefined, related: readonly RelatedRunTitle[] = []): TaskTitleMap {
  const titles: Record<string, TaskTitle> = {}
  for (const run of related) titles[run.id] = taskTitleEntry(run)
  for (const run of runs ?? []) titles[run.id] = taskTitleEntry(run)
  titles[current.id] = taskTitleEntry(current)
  return titles
}

export function taskTitleFor(runId: string, titles: TaskTitleMap | undefined): string {
  const entry = titles?.[runId]
  return typeof entry === 'string' ? entry : entry?.title ?? 'Task'
}

/** The title text a card can know without a server read: a peer the run list lacks stays unnamed. */
export function counterpartTitle(runId: string, peer: boolean, titles: TaskTitleMap | undefined): string {
  return peer && titles?.[runId] === undefined ? 'peer task' : taskTitleFor(runId, titles)
}

export function conversationDirection(
  message: Pick<ThreadConversationMessage, 'senderRunId'>,
  viewerRunId: string,
): 'outbound' | 'inbound' {
  return message.senderRunId === viewerRunId ? 'outbound' : 'inbound'
}

/** A message between two root tasks of one project. An absent field reads as `family`. */
export function isPeerMessage(message: Pick<ThreadConversationMessage, 'relationship'> | undefined): boolean {
  return message?.relationship === 'peer'
}

export function conversationKindLabel(kind: ThreadConversationMessage['messageKind']): string {
  switch (kind) {
    case 'request':
      return 'Request'
    case 'progress':
      return 'Progress'
    case 'follow-up':
      return 'Follow-up'
    case 'reply':
      return 'Reply'
  }
}

export function conversationOutcomeLabel(status: NonNullable<ThreadConversationMessage['outcome']>['status']): string {
  switch (status) {
    case 'pending':
      return 'Pending'
    case 'replied':
      return 'Replied'
    case 'replied-late':
      return 'Replied late'
    case 'timed-out':
      return 'Timed out'
    case 'cancelled':
      return 'Cancelled'
    case 'completed-without-reply':
      return 'Completed without reply'
    case 'failed':
      return 'Failed'
    case 'destroyed':
      return 'Destroyed'
    case 'sender-closed':
      return 'Sender closed'
    case 'human-fallback':
      return 'Sent to a human'
    case 'deleted':
      return 'Recipient deleted'
  }
}

/** What the card says happened to a request: its recorded (or synthesized pending) outcome,
 *  or — for a request the engine never enqueued — the delivery that ended it. Anything else
 *  carries no status of its own. */
export function conversationStatusLabel(
  message: Pick<ThreadConversationMessage, 'messageKind' | 'delivery' | 'outcome'>,
): string | undefined {
  if (message.outcome) return conversationOutcomeLabel(message.outcome.status)
  if (message.delivery === 'not-delivered') {
    return conversationDeliveryLabel('not-delivered')
  }
  return undefined
}

export function conversationDeliveryLabel(delivery: ThreadConversationMessage['delivery']): string {
  switch (delivery) {
    case 'queued':
      return 'Queued'
    case 'delivered':
      return 'Delivered'
    case 'consumed':
      return 'Read'
    case 'not-delivered':
      return 'Not delivered'
  }
}

/** Why a message is waiting or was not delivered, and what comes next. The server's own
 *  `instruction` wins. Otherwise the text follows the message's state and, for a queued one, the
 *  recipient's backend, since it decides whether delivery waits for a turn to end. */
export function conversationDeliveryExplanation(
  message: Pick<ThreadConversationMessage, 'instruction' | 'delivery' | 'state' | 'relationship' | 'outcome'>,
  recipientBackend: Runner | undefined,
): string | undefined {
  if (message.instruction !== undefined) return message.instruction
  if (message.delivery === 'queued') {
    const timing = recipientBackend
      ? 'Queued for delivery. This agent can receive messages during its current turn.'
      : 'Queued for delivery. Timing depends on the recipient agent.'
    return `${timing} Pending messages are batched within the size limit; human questions and scheduler capacity can delay delivery.`
  }
  if (message.state === 'continuation-required') {
    return isPeerMessage(message)
      ? 'Not delivered. The recipient is not running. Only its human can continue it.'
      : `Not delivered. The recipient needs a new instruction to resume. A parent can resume its owned worker with ${productCommand()} worker resume; workers cannot resume parents.`
  }
  if (message.state === 'destroyed') return 'Not delivered. This worker was destroyed.'
  // The generic reason backs the row's "Not delivered" status. A recorded outcome is the status
  // instead, so the reason would contradict it.
  return message.delivery === 'not-delivered' && message.outcome === undefined ? 'Not delivered. The recipient did not receive this message.' : undefined
}

/** Who the other task is to the viewer: a peer root task, the viewer's own parent, or one of its workers. */
export type ConversationCounterpartRole = 'peer' | 'parent' | 'worker'

/** The viewer's parent task, when the viewer is a worker: the task that started and supervises it.
 *  A nested worker's `parentRunId` is the family root, not its parent. */
export function viewerParentRunId(run: Pick<ApiRun, 'delegation'>): string | undefined {
  return run.delegation?.role === 'worker' ? run.delegation.supervisorRunId ?? run.delegation.parentRunId : undefined
}

export function conversationCounterpartRole(peer: boolean, counterpartRunId: string | undefined, viewerParentRunId: string | undefined): ConversationCounterpartRole {
  if (peer) return 'peer'
  return counterpartRunId !== undefined && counterpartRunId === viewerParentRunId ? 'parent' : 'worker'
}

/** The folded row's heading words: the kind, then the direction and the other task's role. A row to
 *  several recipients has no role here: its recipient count names them ("2 workers"). */
export function conversationHeading(
  kind: ThreadConversationMessage['messageKind'],
  direction: 'outbound' | 'inbound',
  role: ConversationCounterpartRole | undefined,
): { kind: string; relation: string } {
  return { kind: conversationKindLabel(kind), relation: `${direction === 'outbound' ? 'to' : 'from'}${role ? ` ${role}` : ''}` }
}

/** How a row names several recipients of one request: a count, not a list of names. */
export function conversationRecipientCount(count: number, peer: boolean): string {
  return `${count} ${peer ? 'peers' : 'workers'}`
}

/** The line of a message a folded row shows: the first one with text. A bare code fence opener says nothing. */
export function conversationFirstLine(text: string): string {
  return text.split('\n').map(line => line.trim()).find(line => line !== '' && !/^(`{3,}|~{3,})\S*$/.test(line)) ?? ''
}

/** A status a folded row shows. The colour is in the dot (`StatusDot`); the word stays neutral. */
export interface ConversationStatusView {
  label: string
  tone: StatusDotTone
  shape: StatusDotShape
  pulse: boolean
}

const filled = (label: string, tone: StatusDotTone): ConversationStatusView => ({ label, tone, shape: 'filled', pulse: false })

/** A request still waiting for its reply: the amber ring. It does not pulse: a request can wait
 *  for hours, and a pulse dims the thin ring to half its contrast for half of that time. */
const waiting = (label: string): ConversationStatusView => ({ label, tone: 'pending', shape: 'ring', pulse: false })

type OutcomeStatus = NonNullable<ThreadConversationMessage['outcome']>['status']

/** One tone per request outcome: green answered, amber waiting or late, grey withdrawn, blue with a human, red lost. */
const OUTCOME_TONE: Record<OutcomeStatus, StatusDotTone> = {
  pending: 'pending',
  replied: 'success',
  'replied-late': 'pending',
  cancelled: 'neutral',
  'sender-closed': 'neutral',
  'human-fallback': 'info',
  'timed-out': 'danger',
  'completed-without-reply': 'danger',
  failed: 'danger',
  destroyed: 'danger',
  deleted: 'danger',
}

/**
 * The status of one message on its folded row. A request shows its outcome. Any message shows
 * "Queued" or "Not delivered". "Delivered" and "Read" are the normal case and show nothing here:
 * the unfolded history line carries them.
 */
export function conversationStatusView(
  message: Pick<ThreadConversationMessage, 'delivery' | 'outcome'>,
): ConversationStatusView | undefined {
  if (message.outcome) {
    const { status } = message.outcome
    const label = conversationOutcomeLabel(status)
    return status === 'pending' ? waiting(label) : filled(label, OUTCOME_TONE[status])
  }
  if (message.delivery === 'not-delivered') return filled(conversationDeliveryLabel('not-delivered'), 'danger')
  if (message.delivery === 'queued') return { label: conversationDeliveryLabel('queued'), tone: 'neutral', shape: 'ring', pulse: false }
  return undefined
}

const isReplied = (status: OutcomeStatus | undefined): boolean => status === 'replied' || status === 'replied-late'

/**
 * The status of one request sent to several recipients: how many replied. Waiting while one is
 * pending, green when all replied, red when none is pending and one did not reply. Requests
 * without a recorded outcome have no summary.
 */
export function conversationBatchStatusView(
  messages: readonly Pick<ThreadConversationMessage, 'outcome'>[],
): ConversationStatusView | undefined {
  const statuses = messages.map(message => message.outcome?.status)
  if (statuses.every(status => status === undefined)) return undefined
  const replied = statuses.filter(isReplied).length
  const label = `${replied} of ${statuses.length} replied`
  if (statuses.includes('pending')) return waiting(label)
  return filled(label, replied === statuses.length ? 'success' : 'danger')
}

/** One part of the history line: an emphasised word, then plain text. */
export interface ConversationHistoryPart {
  strong?: string
  text: string
}

const withClock = (word: string, at: string | undefined): string => {
  const clock = clockLabel(at)
  return clock === undefined ? word : `${word} ${clock}`
}

function deliveryHistory(message: Pick<ThreadConversationMessage, 'delivery' | 'deliveredAt' | 'consumedAt'>): ConversationHistoryPart[] {
  if (message.delivery === 'queued') return [{ strong: 'queued', text: '' }]
  if (message.delivery === 'not-delivered') return [{ strong: 'not delivered', text: '' }]
  const delivered = { text: withClock('delivered', message.deliveredAt) }
  return message.delivery === 'consumed' ? [delivered, { text: withClock('read', message.consumedAt) }] : [delivered]
}

function outcomeHistory(
  message: Pick<ThreadConversationMessage, 'outcome' | 'createdAt' | 'recordedAt' | 'deadline'>,
  direction: 'outbound' | 'inbound',
): ConversationHistoryPart[] {
  if (!message.outcome) return []
  const { status, observedAt } = message.outcome
  if (status === 'pending') {
    const deadline = clockLabel(message.deadline)
    return [{ strong: direction === 'outbound' ? 'waiting for a reply' : 'no reply sent yet', text: deadline === undefined ? '' : `, deadline ${deadline}` }]
  }
  const word = conversationOutcomeLabel(status).toLowerCase()
  const took = isReplied(status) ? turnDuration(message.createdAt ?? message.recordedAt, observedAt) : undefined
  return [{ strong: word, text: `${withClock('', observedAt)}${took === undefined ? '' : `, after ${took}`}` }]
}

/**
 * The history line of an unfolded message, in order: sent, delivery, then the request's outcome
 * or the request a reply answers. A missing or unreadable time drops the time, never the part.
 */
export function conversationHistory(
  message: Pick<ThreadConversationMessage, 'delivery' | 'deliveredAt' | 'consumedAt' | 'outcome' | 'createdAt' | 'recordedAt' | 'deadline'>,
  direction: 'outbound' | 'inbound',
  answersRequestSentAt?: string | undefined,
): ConversationHistoryPart[] {
  const answered = clockLabel(answersRequestSentAt)
  return [
    { text: withClock('Sent', message.createdAt ?? message.recordedAt) },
    ...deliveryHistory(message),
    ...outcomeHistory(message, direction),
    ...(answered === undefined ? [] : [{ text: `answers the request from ${answered}` }]),
  ]
}
