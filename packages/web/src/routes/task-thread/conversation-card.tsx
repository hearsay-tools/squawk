import { ArrowDownLeftIcon, ArrowUpRightIcon } from 'lucide-react'
import { useContext, useId, useState } from 'react'

import { Disclosure, DisclosureContent, DisclosureTrigger } from '@/components/ui/disclosure'
import { cn } from '@/lib/utils'

import { ConversationCardBody, ConversationStatus, CounterpartLink, SentTime, conversationLinkClass } from './conversation-card-body'
import {
  conversationBatchStatusView,
  conversationCounterpartRole,
  conversationDeliveryExplanation,
  conversationDirection,
  conversationFirstLine,
  conversationHeading,
  conversationRecipientCount,
  conversationStatusView,
  counterpartTitle,
  isPeerMessage,
  type ConversationStatusView,
  type RecipientBackendMap,
  type TaskTitleMap,
} from './conversation-presentation'
import { ConversationNavigation, ConversationViewerParent } from './conversation-navigation'
import { Counterpart } from './counterpart-task'
import { Markdown } from './markdown'
import { clockLabel } from './thread-time'
import type { WorkerConversationBatch, WorkerConversationBlock } from './thread-groups'
import type { ThreadConversationMessage } from './thread-state'
import { useThreadCardCache } from './thread-open-cards'

/**
 * Agent messages in the task thread: parent/worker and peer messages, one row per batch.
 *
 * The one way to draw an agent message, for every kind (hearsay-tools/squawk#5093): it folds to a
 * short row.
 * - Folded, the first line says the kind and direction, the other task and the send time. The
 *   second line holds the first line of the text, up to two lines, and a status only when it is
 *   news, at every width, so the text keeps room beside a long task name
 *   (hearsay-tools/squawk#5106). The status and its cue (`Re: 12:38`, `due 14:56`) stay one group;
 *   `Re: 12:38` goes to its request. On a phone the other task's name takes a line of its own
 *   (hearsay-tools/squawk#5130), and the status group a line under the text
 *   (hearsay-tools/squawk#5142). A message that was not delivered keeps a line
 *   with the reason.
 * - Unfolded (`conversation-card-body.tsx`), it adds the full text, the history line, the link to
 *   its request or reply, and the technical details.
 * - The colour says who: one accent per direction for the family, one for a peer, as a 3px rail
 *   and a tint in both themes. The heading words say it too: "peer", "worker" or "parent".
 */

const CONVERSATION_SURFACE = {
  outbound: {
    classes: 'border-message-outbound-border bg-message-outbound-bg border-s-[3px] border-s-message-outbound-accent',
    accent: 'text-message-outbound-accent',
  },
  inbound: {
    classes: 'border-message-inbound-border bg-message-inbound-bg border-s-[3px] border-s-message-inbound-accent',
    accent: 'text-message-inbound-accent',
  },
  // A message between two root tasks. One surface for both directions: the heading and
  // `data-direction` still say who sent it, and the word "peer" says it is not a worker.
  peer: {
    classes: 'border-message-peer-border bg-message-peer-bg border-s-[3px] border-s-message-peer-accent',
    accent: 'text-message-peer-accent',
  },
} as const

export function WorkerConversationGroup({
  block,
  runId,
  taskTitles,
  recipientBackends,
}: {
  block: WorkerConversationBlock
  runId: string
  taskTitles?: TaskTitleMap | undefined
  recipientBackends?: RecipientBackendMap | undefined
}) {
  return (
    <div data-slot="worker-conversation" className="flex min-w-0 flex-col gap-2">
      {block.batches.map((batch) => (
        // Fold state belongs to the message, so receipt updates, batching and virtual row
        // remounts keep the reader's choice.
        <WorkerConversationBatchCard key={`${runId}:${batch.messages[0]?.messageId ?? batch.id}`} batch={batch} runId={runId} taskTitles={taskTitles} recipientBackends={recipientBackends} />
      ))}
    </div>
  )
}

/** The delivery explanations of a batch, split by where they show: a failure on the folded row, the rest unfolded. */
function deliveryExplanations(batch: WorkerConversationBatch, recipientBackends: RecipientBackendMap | undefined) {
  const failed = new Set<string>()
  const other = new Set<string>()
  for (const message of batch.messages) {
    const explanation = conversationDeliveryExplanation(message, recipientBackends?.[message.recipientRunId])
    if (explanation) (message.delivery === 'not-delivered' ? failed : other).add(explanation)
  }
  return { failed: [...failed], other: [...other].filter(explanation => !failed.has(explanation)) }
}

function WorkerConversationBatchCard({
  batch,
  runId,
  taskTitles,
  recipientBackends,
}: {
  batch: WorkerConversationBatch
  runId: string
  taskTitles?: TaskTitleMap | undefined
  recipientBackends?: RecipientBackendMap | undefined
}) {
  const cache = useThreadCardCache()
  const first = batch.messages[0]
  // One fold choice per message: a batch that gains an earlier recipient from older history gets a
  // new first message, and it must keep the fold the reader chose.
  const cacheKeys = first ? batch.messages.map((message) => `conversation-body:${message.messageId}`) : [`conversation-body:${batch.id}`]
  const [open, setOpen] = useState(() => cacheKeys.some((key) => cache?.get(key) === true))
  const direction = conversationDirection(first ?? { senderRunId: batch.senderRunId }, runId)
  // `groupWorkerConversation` never mixes relationships in one batch, so the first decides.
  const peer = isPeerMessage(first)
  const surface = CONVERSATION_SURFACE[peer ? 'peer' : direction]
  const counterpartIds = [...new Set(batch.messages.map((message) => (direction === 'outbound' ? message.recipientRunId : message.senderRunId)))]
  const viewerParent = useContext(ConversationViewerParent)
  const role = counterpartIds.length > 1 ? undefined : conversationCounterpartRole(peer, counterpartIds[0], viewerParent)
  const words = conversationHeading(batch.kind, direction, role)
  const explanations = deliveryExplanations(batch, recipientBackends)
  return (
    <article
      data-slot="worker-conversation-card"
      data-direction={direction}
      data-relationship={peer ? 'peer' : 'family'}
      data-kind={batch.kind}
      className={cn('@container w-full min-w-0 overflow-hidden rounded-md border', surface.classes)}
    >
      <Disclosure open={open} onOpenChange={next => {
        for (const key of cacheKeys) cache?.set(key, next)
        setOpen(next)
      }} className="min-w-0 border-inherit">
        <ConversationRow batch={batch} open={open} words={words} outbound={direction === 'outbound'} peer={peer} counterpartIds={counterpartIds} accent={surface.accent} taskTitles={taskTitles} />
        {explanations.failed.map(explanation => (
          <p key={explanation} data-slot="conversation-delivery-explanation" className="min-w-0 px-2.5 pb-1.5 pl-[30px] text-xs leading-relaxed text-muted-foreground [overflow-wrap:anywhere]">{explanation}</p>
        ))}
        <DisclosureContent data-slot="conversation-body" className="border-inherit">
          <ConversationCardBody
            batch={batch}
            runId={runId}
            heading={`${words.kind} ${words.relation} ${counterpartIds.map((id) => counterpartTitle(id, peer, taskTitles)).join(', ')}`}
            explanations={explanations.other}
            taskTitles={taskTitles}
          />
        </DisclosureContent>
      </Disclosure>
    </article>
  )
}

/**
 * The folded row's cue for one message: the time of the request a reply answers, or the deadline
 * of a request still waiting. `text` is drawn; `label` is read aloud and shown on hover. Nothing
 * when that time is unknown or unreadable.
 */
function foldCue(
  message: Pick<ThreadConversationMessage, 'messageKind' | 'outcome' | 'deadline'>,
  answersRequestSentAt: string | undefined,
): FoldCueView | undefined {
  if (message.messageKind === 'reply') {
    const asked = clockLabel(answersRequestSentAt)
    return asked === undefined ? undefined : { text: `Re: ${asked}`, label: `answers the request from ${asked}` }
  }
  if (message.outcome?.status !== 'pending') return undefined
  const due = clockLabel(message.deadline)
  return due === undefined ? undefined : { text: `due ${due}`, label: `deadline ${due}` }
}

/**
 * A reply's `Re: 12:38` is a button to the request it answers when that request is loaded
 * (hearsay-tools/squawk#5142). It sits above the row's fold target, with the row's link box: 28px
 * with a mouse, 44px on a touch screen. On a phone its words sit at the top of that box, level with
 * the status, so the box leaves no empty space above the line; the box reaches down into the row's
 * bottom padding instead (hearsay-tools/squawk#5158). Wider screens keep the box centred.
 */
function FoldCue({ cue, onJump }: { cue: FoldCueView | undefined; onJump?: (() => void) | undefined }) {
  if (!cue) return null
  const words = (
    <>
      <span aria-hidden>{cue.text}</span>
      <span className="sr-only">{cue.label}</span>
    </>
  )
  return onJump ? (
    <button
      type="button"
      data-slot="conversation-fold-cue"
      title={`Go to the request from ${cue.text.replace(/^Re: /, '')}`}
      onClick={onJump}
      className={cn(conversationLinkClass, 'w-fit rounded-sm tabular-nums decoration-dotted underline-offset-2 hover:text-foreground max-md:items-start max-md:-mb-1.5')}
    >
      {words}
    </button>
  ) : (
    <span data-slot="conversation-fold-cue" title={cue.label} className="tabular-nums">{words}</span>
  )
}

type FoldCueView = { text: string; label: string }

/**
 * The folded row's status and cue, as one group that never wraps: `○ Pending · due 14:56`. The
 * group shrinks the first line of the text, so the cue never falls to a line of its own. On a
 * phone the group takes its own line under the text, so the text keeps the full width, and its
 * parts align at the top of that line.
 */
function FoldStatus({ status, cue, onJump }: { status: ConversationStatusView | undefined; cue: FoldCueView | undefined; onJump?: (() => void) | undefined }) {
  if (!status && !cue) return null
  return (
    <span data-slot="conversation-fold-status" className="ms-auto flex shrink-0 items-center gap-1.5 px-1 text-xs whitespace-nowrap text-muted-foreground max-md:ms-0 max-md:basis-full max-md:items-start max-md:px-0">
      <ConversationStatus status={status} />
      {status && cue ? <span aria-hidden>·</span> : null}
      <FoldCue cue={cue} onJump={onJump} />
    </span>
  )
}

/** The folded row's status, its cue, and the jump from a reply to the loaded request it answers. */
function useFoldStatus(batch: WorkerConversationBatch) {
  const { targets, navigate } = useContext(ConversationNavigation)
  const sole = batch.messages.length === 1 ? batch.messages[0] : undefined
  const status = sole ? conversationStatusView(sole) : conversationBatchStatusView(batch.messages)
  const target = sole?.requestId ? targets.get(sole.requestId) : undefined
  const request = target?.message
  const cue = sole ? foldCue(sole, request?.createdAt ?? request?.recordedAt) : undefined
  const jump = target && sole?.messageKind === 'reply' ? () => navigate(target) : undefined
  return { status, cue, jump }
}

/**
 * The folded row. The fold trigger holds the direction icon and the heading words, and its
 * `::after` stretches over the whole row, so the row is one target. The link to the other task
 * sits above that target, and the rendered first line stays outside the button. The row, not the
 * button, shows keyboard focus (`styles/accessibility.css`).
 */
function ConversationRow({ batch, open, words, outbound, peer, counterpartIds, accent, taskTitles }: {
  batch: WorkerConversationBatch
  open: boolean
  words: { kind: string; relation: string }
  outbound: boolean
  peer: boolean
  counterpartIds: readonly string[]
  accent: string
  taskTitles?: TaskTitleMap | undefined
}) {
  const wordsId = useId()
  const namesId = useId()
  const first = batch.messages[0]
  const DirectionIcon = outbound ? ArrowUpRightIcon : ArrowDownLeftIcon
  const firstLine = conversationFirstLine(batch.text)
  const { status, cue, jump } = useFoldStatus(batch)
  return (
    <div data-slot="conversation-row" className="relative flex min-h-[28px] w-full min-w-0 flex-wrap items-center gap-1.5 gap-y-0 rounded-md px-2.5 pb-1.5 text-[13px] has-[[data-slot=conversation-body-toggle]:hover]:bg-foreground/5 max-md:min-h-tap touch:min-h-tap">
      <DisclosureTrigger
        data-slot="conversation-body-toggle"
        aria-labelledby={`${wordsId} ${namesId}`}
        className="shrink-0 gap-1.5 after:absolute after:inset-0 active:filter-none!"
      >
        <DirectionIcon aria-hidden className={cn('size-3.5 shrink-0', accent)} />
        {/* The space is for the accessible name: a flex row draws its own gap. */}
        <span id={wordsId} className="flex items-center gap-1.5">
          <span className="font-semibold">{words.kind}</span>
          {' '}
          <span data-slot="conversation-relation" className="text-soft-foreground">{words.relation}</span>
        </span>
      </DisclosureTrigger>
      {/* A phone gives the other task's name a line of its own, under the heading and send time.
          The link keeps its 44px touch target. Its top edge moves up into the empty lower part of
          the heading's 44px box, under the heading words, so the two boxes leave no gap between
          the lines; the preview below keeps clear of the link (hearsay-tools/squawk#5142). */}
      <span id={namesId} data-slot="conversation-counterpart-names" className="flex min-w-12 flex-1 shrink items-center font-medium max-md:order-1 max-md:basis-full max-md:pl-5 max-md:[&_a]:mt-[-12px]">
        {counterpartIds.length > 1 ? conversationRecipientCount(counterpartIds.length, peer) : counterpartIds.map((id) => (
          <Counterpart key={id} id={id} peer={peer} taskTitles={taskTitles}>
            {view => <CounterpartLink view={view} to={`/tasks/${id}`} />}
          </Counterpart>
        ))}
      </span>
      {/* Unfolded, the status sits on the first line, beside the send time. */}
      {open ? <ConversationStatus status={status} className="px-1" /> : null}
      <SentTime labeled={batch.messages.some(message => message.moved)} at={first?.createdAt ?? first?.recordedAt} className="ms-auto" />
      {/* Folded, the second line holds the first line of the text and the status group. Markdown's
          block root resets white-space, so every descendant is forced inline: at most two lines at
          every width. A phone puts the status group on a line of its own under the text. */}
      <div data-slot="conversation-second-line" className={cn('order-last flex min-w-0 basis-full items-center gap-1.5 pl-5 max-md:flex-wrap max-md:gap-y-0.5', open && 'hidden')}>
        <div data-slot="conversation-first-line" className="flex min-w-0 flex-1 text-muted-foreground max-md:basis-full">
          {firstLine !== '' ? (
            <div className="line-clamp-2 min-w-0 whitespace-normal [overflow-wrap:anywhere] [&_*]:inline [&_*]:whitespace-normal"><Markdown inline>{firstLine}</Markdown></div>
          ) : null}
        </div>
        {open ? null : <FoldStatus status={status} cue={cue} onJump={jump} />}
      </div>
    </div>
  )
}
