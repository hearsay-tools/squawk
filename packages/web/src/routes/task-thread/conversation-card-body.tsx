import { useContext } from 'react'

import { Disclosure, DisclosureContent, DisclosureTrigger } from '@/components/ui/disclosure'
import { CodedTitle } from '@/components/squawk-code'
import { StatusDot } from '@/components/status-dot'
import { Link } from '@/lib/project-router'
import { cn } from '@/lib/utils'

import { ConversationNavigation } from './conversation-navigation'
import {
  conversationDeliveryLabel,
  conversationDirection,
  conversationHistory,
  conversationStatusView,
  isPeerMessage,
  type ConversationStatusView,
  type TaskTitleMap,
} from './conversation-presentation'
import { Counterpart, type CounterpartView } from './counterpart-task'
import { Markdown } from './markdown'
import type { WorkerConversationBatch } from './thread-groups'
import { clockLabel, MessageTime } from './thread-time'
import type { ThreadConversationMessage } from './thread-state'

/** The unfolded part of an agent message row (`conversation-card.tsx`): everything a folded row leaves out. */

/** A link or button inside a message row: 28 px with a mouse on a wide screen, the 44 px floor on touch. */
export const conversationLinkClass =
  'relative z-10 inline-flex min-h-[28px] max-w-full min-w-0 items-center underline underline-offset-4 touch:min-h-tap focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring'

/** The counterpart's name, a link to its thread when that thread can be opened. */
export function CounterpartLink({ view, to }: { view: CounterpartView; to: string }) {
  // A row can cut a long name, so the full name stays on hover.
  if (!view.linkable) return <span data-slot="conversation-counterpart" className="min-w-0 truncate" title={view.title}>{view.title}</span>
  // The padding keeps the underline inside the box that cuts a long name.
  return <Link className={conversationLinkClass} to={to} title={view.title}><span className="truncate py-1"><CodedTitle code={view.squawkCode} title={view.title} /></span></Link>
}

/** A status on a row: the dot carries the colour, the word stays neutral. */
export function ConversationStatus({ status, className }: { status: ConversationStatusView | undefined; className?: string | undefined }) {
  if (!status) return null
  return (
    <span data-slot="conversation-outcome" className={cn('flex shrink-0 items-center gap-1.5 text-xs whitespace-nowrap text-muted-foreground', className)}>
      <StatusDot tone={status.tone} shape={status.shape} pulse={status.pulse} />
      {status.label}
    </span>
  )
}

/** The send time, when the message carries one the clock can show. */
export function SentTime({ at, className, labeled }: { labeled?: boolean; at: string | undefined; className?: string | undefined }) {
  if (at === undefined || clockLabel(at) === undefined) return null
  return <span className={cn('shrink-0 whitespace-nowrap', className)}>{labeled ? <span className="text-xs text-soft-foreground">Sent </span> : null}<MessageTime ts={at} /></span>
}

export function ConversationCardBody({ batch, runId, heading, explanations, taskTitles }: {
  batch: WorkerConversationBatch
  runId: string
  /** The row's heading in words, for the reader of the technical details. */
  heading: string
  /** Delivery explanations the folded row does not show. */
  explanations: readonly string[]
  taskTitles?: TaskTitleMap | undefined
}) {
  const sole = batch.messages.length === 1 ? batch.messages[0] : undefined
  const sentAt = batch.messages.reduce<string | undefined>((earliest, message) => {
    const ts = message.createdAt ?? message.recordedAt
    if (!ts || !Number.isFinite(Date.parse(ts))) return earliest
    return !earliest || Date.parse(ts) < Date.parse(earliest) ? ts : earliest
  }, undefined)
  return (
    <div className="border-t border-inherit">
      <div data-slot="conversation-text" className="min-w-0 px-4 pt-3 pb-1.5 break-words text-[14px] leading-[1.6] text-foreground select-text [overflow-wrap:anywhere]">
        <Markdown breaks sentAt={sentAt}>{batch.text}</Markdown>
      </div>
      {explanations.map(explanation => (
        <p key={explanation} data-slot="conversation-delivery-explanation" className="min-w-0 px-4 pb-1.5 text-xs leading-relaxed text-muted-foreground [overflow-wrap:anywhere]">{explanation}</p>
      ))}
      {batch.kind === 'request' && batch.messages.length > 1 ? (
        <BatchRecipients messages={batch.messages} peer={isPeerMessage(batch.messages[0])} runId={runId} taskTitles={taskTitles} />
      ) : null}
      <Disclosure data-slot="conversation-details" className="px-4 pb-1.5">
        <div className="flex min-w-0 flex-wrap items-center gap-x-4 text-xs text-muted-foreground">
          {sole ? <ConversationHistoryLine message={sole} runId={runId} /> : null}
          {sole ? <ConversationReference message={sole} runId={runId} taskTitles={taskTitles} /> : null}
          <DisclosureTrigger className="ml-auto min-h-[28px] gap-1.5 rounded-md font-medium hover:text-foreground touch:min-h-tap focus-visible:ring-[3px] focus-visible:ring-ring/50 focus-visible:outline-none">
            Technical details
          </DisclosureTrigger>
        </div>
        <DisclosureContent>
          <dl className="grid min-w-0 gap-1 break-all pt-1 pb-1.5 font-mono text-xs text-muted-foreground">
            <div className="sr-only">{heading}</div>
            {batch.messages.flatMap((message) => inspectRows(message)).map((row, index) => (
              <div key={`${row.label}:${row.value}:${index}`}>
                <dt className="inline font-sans font-medium text-soft-foreground">{row.label}: </dt>
                <dd className="inline">{row.value}</dd>
              </div>
            ))}
          </dl>
        </DisclosureContent>
      </Disclosure>
    </div>
  )
}

/**
 * What happened to the message, in plain words and in order: sent, delivery, outcome. Under a
 * recipient of a request to several tasks it starts at the delivery, because the send time
 * stands beside the recipient's name, and it takes a line of its own.
 */
function ConversationHistoryLine({ message, runId, recipient = false }: { message: ThreadConversationMessage; runId: string; recipient?: boolean }) {
  const { targets } = useContext(ConversationNavigation)
  const request = message.requestId ? targets.get(message.requestId)?.message : undefined
  const history = conversationHistory(message, conversationDirection(message, runId), request?.createdAt ?? request?.recordedAt)
  const parts = recipient || message.moved ? history.slice(1) : history
  return (
    <p data-slot="conversation-history" className={cn('min-w-0 leading-relaxed [overflow-wrap:anywhere]', recipient ? 'basis-full pb-1 @max-[560px]:order-2' : 'flex-auto py-1')}>
      {parts.map((part, index) => (
        <span key={index}>
          {index > 0 ? ' · ' : null}
          {part.strong ? <b className="font-medium text-foreground">{part.strong}</b> : null}
          {part.text}
        </span>
      ))}
    </p>
  )
}

/** The recipients of one request sent to several tasks, each with its own outcome, send time and history. */
function BatchRecipients({ messages, peer, runId, taskTitles }: {
  messages: readonly ThreadConversationMessage[]
  peer: boolean
  runId: string
  taskTitles?: TaskTitleMap | undefined
}) {
  return (
    <ul data-slot="conversation-recipients" className="grid min-w-0 gap-0.5 px-4 pb-1.5 text-xs text-muted-foreground">
      {messages.map((message) => (
        // On a narrow row the name, the status and the time keep one line; the link to the reply
        // and the history each take the next line.
        <li key={message.id} className="flex min-w-0 flex-wrap items-center gap-x-3">
          <span className="flex min-w-0 @max-[560px]:flex-1">
            <Counterpart id={message.recipientRunId} peer={peer} taskTitles={taskTitles}>
              {view => <CounterpartLink view={view} to={`/tasks/${message.recipientRunId}`} />}
            </Counterpart>
          </span>
          <ConversationStatus status={conversationStatusView(message)} />
          <span className="flex min-w-0 empty:hidden @max-[560px]:order-1 @max-[560px]:basis-full">
            <ConversationReference message={message} runId={runId} taskTitles={taskTitles} />
          </span>
          <SentTime at={message.createdAt ?? message.recordedAt} className="ml-auto" />
          <ConversationHistoryLine message={message} runId={runId} recipient />
        </li>
      ))}
    </ul>
  )
}

function ConversationReference({ message, runId, taskTitles }: {
  message: ThreadConversationMessage
  runId: string
  taskTitles?: TaskTitleMap | undefined
}) {
  const { targets, replies, navigate } = useContext(ConversationNavigation)
  const request = message.requestId ? targets.get(message.requestId) : undefined
  // A late reply can retain a cancelled or other settled outcome, so correlation
  // comes from the reply envelope, not exclusively from outcome.replyId.
  const linked = message.requestId ? (request ? [request] : []) : replies.get(message.messageId) ?? []
  const kind = message.requestId ? 'request' : 'reply'
  if (linked.length === 0) return message.requestId || message.outcome?.replyId ? (
    <p data-slot="conversation-connector" className="text-xs text-muted-foreground">
      Linked {kind} is outside loaded history.
    </p>
  ) : null
  return linked.map(target => {
    const outbound = conversationDirection(target.message, runId) === 'outbound'
    const counterpart = outbound ? target.message.recipientRunId : target.message.senderRunId
    return (
      <button key={target.message.messageId} type="button" data-slot="conversation-connector"
        className={cn(conversationLinkClass, 'w-fit gap-1.5 text-xs text-muted-foreground hover:text-foreground')}
        onClick={() => navigate(target)}>
        <span aria-hidden>↗</span>
        <Counterpart id={counterpart} peer={isPeerMessage(target.message)} taskTitles={taskTitles}>
          {view => <>View {kind} {outbound ? 'to' : 'from'} <CodedTitle code={view.squawkCode} title={view.title} /></>}
        </Counterpart>
      </button>
    )
  })
}

function inspectRows(message: ThreadConversationMessage): Array<{ label: string; value: string }> {
  const rows = [
    { label: 'Message', value: message.messageId },
    { label: 'Sender', value: message.senderRunId },
    { label: 'Recipient', value: message.recipientRunId },
    ...(isPeerMessage(message) ? [{ label: 'Relationship', value: 'peer' }] : []),
    { label: 'Delivery', value: conversationDeliveryLabel(message.delivery) },
  ]
  if (message.requestId) rows.push({ label: 'Request', value: message.requestId })
  if (message.outcome?.replyId) rows.push({ label: 'Reply', value: message.outcome.replyId })
  if (message.state) rows.push({ label: 'State', value: message.state })
  if (message.createdAt) rows.push({ label: 'Created', value: message.createdAt })
  if (message.deliveredAt) rows.push({ label: message.resumed ? 'Opening turn completed' : 'Delivery acknowledged', value: message.deliveredAt })
  if (message.recordedAt) rows.push({ label: 'Event recorded', value: message.recordedAt })
  if (message.resumed) rows.push({ label: 'Continuation', value: 'Requested by parent with this instruction' })
  if (message.deadline) rows.push({ label: 'Deadline', value: message.deadline })
  if (message.requestHash) rows.push({ label: 'Hash', value: message.requestHash })
  return rows
}
