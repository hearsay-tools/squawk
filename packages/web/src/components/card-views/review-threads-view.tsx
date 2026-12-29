import { useTaskDiff } from '@/routes/task-git/task-diff'
import { useDecisionRun, useEvidence } from '@/routes/task-thread/decision-links'
import { worktreeRemoved } from '@/routes/task-thread/preview/preview-state'
import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { ExternalLinkIcon } from 'lucide-react'
import type { CardField, SupervisorCard } from '@open-mercato/cezar-api-client/contract/cards'
import { DEFAULT_PULL_REQUEST_HOST } from '@open-mercato/cezar-api-client/contract/pull-request-urls'
import {
  isReviewThreadGone,
  reviewThreadChange,
  reviewThreadFieldId,
  reviewThreadsCardInputSchema,
  reviewThreadsOutcomeDataSchema,
  type PullRequestReviewThreads,
  type ReviewThreadChoice,
  type ReviewThreadComment,
  type ReviewThreadProposal,
  type ReviewThreadRead,
  type ReviewThreadsCardInput,
} from '@open-mercato/cezar-api-client/contract/review-threads'
import { queryKeys, useCardThreads, useFileLink } from '@/api/queries'
import { Avatar, Path, RelativeTime, Sha } from '@/components/data-primitives'
import { BotIcon, PlusIcon, RefreshCwIcon } from '@/components/design-icons'
import { SegmentedControl } from '@/components/facet-filter'
import { GithubSync } from '@/components/github-sync'
import { Pill } from '@/components/pill'
import { CardFieldControl } from '@/components/supervisor-card-fields'
import { Button } from '@/components/ui/button'
import { DisclosureButton } from '@/components/ui/disclosure'
import { useOverflowing } from '@/lib/use-overflowing'
import { cn } from '@/lib/utils'
import { TaskFileContext } from '@/routes/task-thread/file-links'
import { Markdown } from '@/routes/task-thread/markdown'
import { CardNotice } from './card-notice'
import { chooseForThread, followThread, REVIEW_THREAD_CHANGE_TEXT, reviewThreadValue } from './review-thread-answer'
import type { CardViewDefinition, CardViewProps } from './types'

type ReadThread = Extract<ReviewThreadRead, { state: 'read' }>
type ViewProps = CardViewProps<ReviewThreadsCardInput>

const CHOICES: Record<ReviewThreadChoice, string> = { resolve: 'Resolve', return: 'Return to agent', leave: 'Leave open' }
/** What the pressed choice makes the agent do. Resolve with a reply says it with the reply. */
const EFFECTS: Record<ReviewThreadChoice, string> = {
  resolve: 'The agent resolves the thread. If you write a note, it first posts a reply that follows the note.',
  return: 'The agent works on this thread again. Your note tells it what to change.',
  leave: 'The agent does nothing on this thread.',
}
const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? '' : 's'}`

/** An address that the forge gave, or that names a commit of this repository. One tap opens it. */
function ForgeLink({ href, about, quiet = false, children }: { href: string; about?: string; quiet?: boolean; children: ReactNode }) {
  return (
    <a
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      className={cn(
        'inline-flex min-w-0 items-center max-md:min-h-tap max-md:min-w-tap touch:min-h-tap touch:min-w-tap focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-link-foreground active:opacity-75',
        quiet ? 'justify-end gap-1.5 text-muted-foreground pointer-hover:text-foreground' : 'text-link-foreground underline underline-offset-2',
      )}
    >
      {children}
      {about ? <span className="sr-only">: {about}</span> : null}
    </a>
  )
}

/** Text of another person, or of the agent: HTML stays text, no image loads, and a link asks first. */
function ForeignText({ children }: { children: string }) {
  return <TaskFileContext.Provider value={null}><Markdown document breaks literalHtml>{children}</Markdown></TaskFileContext.Provider>
}

/** A long comment shows its start until the person asks for the rest. */
function CommentText({ text }: { text: string }) {
  const ref = useRef<HTMLDivElement>(null)
  const [open, setOpen] = useState(false)
  const overflowing = useOverflowing(ref, !open, text)
  return (
    <div data-slot="review-thread-text" className="flex min-w-0 flex-col text-[13px] wrap-anywhere">
      <div ref={ref} className={cn(!open && 'max-h-48 overflow-hidden', !open && overflowing && 'mask-b-from-70%')}>
        <ForeignText>{text}</ForeignText>
      </div>
      {open || overflowing ? (
        <DisclosureButton
          open={open}
          onClick={() => setOpen(!open)}
          className="min-h-tap self-start text-xs font-medium text-muted-foreground focus-visible:outline-2 focus-visible:outline-link-foreground"
        >
          {open ? 'Show less' : 'Show more'}
        </DisclosureButton>
      ) : null}
    </div>
  )
}

function Comment({ comment, forge, about }: { comment: ReviewThreadComment; forge: string; about: string }) {
  const { author, createdAt, editedAt, text, cut, url } = comment
  return (
    <li data-slot="review-thread-comment" className="flex min-w-0 flex-col gap-1">
      <div className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
        <Avatar login={author} />
        <span className="min-w-0 font-medium wrap-anywhere text-foreground">{author}</span>
        <RelativeTime iso={createdAt} ago className="shrink-0" />
        {editedAt ? <span className="shrink-0">edited</span> : null}
        <span className="ms-auto flex shrink-0">
          <ForgeLink quiet href={url} about={`${about}, ${author}`}>
            <span className="sr-only">Open comment on {forge}</span>
            <ExternalLinkIcon aria-hidden="true" className="size-3" />
          </ForgeLink>
        </span>
      </div>
      {/* The indent is the avatar and its gap. */}
      <div className="flex max-w-[var(--measure)] min-w-0 flex-col gap-1 ps-6.5">
        {text ? <CommentText text={text} /> : <p className="text-[13px] text-muted-foreground">This comment has no text to show here.</p>}
        {cut ? <p className="text-xs text-muted-foreground">The comment is longer. <ForgeLink href={url} about={about}>Read all of it on {forge}</ForgeLink></p> : null}
      </div>
    </li>
  )
}

function Comments({ thread, forge, about }: { thread: ReadThread; forge: string; about: string }) {
  const [first, ...latest] = thread.comments
  const hidden = thread.commentCount - thread.comments.length
  return (
    <ul className="flex min-w-0 flex-col gap-3.5">
      <Comment comment={first!} forge={forge} about={about} />
      {hidden > 0 ? <li className="ps-6.5 text-xs text-muted-foreground">{plural(hidden, 'comment')} between these {hidden === 1 ? 'is' : 'are'} not shown.</li> : null}
      {latest.map((comment) => <Comment key={comment.id} comment={comment} forge={forge} about={about} />)}
    </ul>
  )
}

/** What the agent recommends, and its fix. None of it is read from the forge. */
function AgentLine({ proposal: { recommendation, fixCommit }, repository, about }: {
  proposal: ReviewThreadProposal
  repository: string
  about: string
}) {
  return (
    <div data-slot="review-thread-agent" className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5 text-[13px] wrap-anywhere">
      <BotIcon aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
      <span><strong className="font-semibold">The agent</strong> recommends <strong className="font-semibold">{CHOICES[recommendation]}</strong>.</span>
      {fixCommit ? <span className="inline-flex flex-wrap items-center gap-x-1">Its fix: <ForgeLink href={`${repository}/commit/${fixCommit}`} about={about}><Sha sha={fixCommit} variant="inline" /></ForgeLink></span> : null}
    </div>
  )
}

function ChoiceEffect({ choice, proposedReply }: { choice: ReviewThreadChoice; proposedReply: string | undefined }) {
  const reply = choice === 'resolve' ? proposedReply : undefined
  return (
    <div data-slot="review-thread-effect" className="flex min-w-0 flex-col gap-1.5 text-xs text-muted-foreground">
      <p>{reply ? 'The agent posts this reply, then resolves the thread:' : EFFECTS[choice]}</p>
      {reply ? (
        <div className="min-w-0 border-s-2 border-border ps-2.5 text-[13px] text-foreground wrap-anywhere">
          <ForeignText>{reply}</ForeignText>
        </div>
      ) : null}
    </div>
  )
}

/** The note field opens on request, for Return to agent, and whenever it has text. */
function Note({ field, value, choice, disabled, onChange }: {
  field: CardField
  value: string
  choice: string
  disabled: boolean
  onChange: (next: unknown) => void
}) {
  const ref = useRef<HTMLDivElement>(null)
  // Also set by typing, so that the field does not close under the person who empties it.
  const [asked, setAsked] = useState(false)
  useEffect(() => {
    if (asked) ref.current?.querySelector('textarea')?.focus()
  }, [asked])
  if (!asked && !value && choice !== 'return') {
    return (
      <Button type="button" size="sm" variant="ghost" className="-ms-2.5 self-start" disabled={disabled} onClick={() => setAsked(true)}>
        <PlusIcon aria-hidden="true" className="size-3.5" />Add a note
      </Button>
    )
  }
  return (
    <div ref={ref}>
      <CardFieldControl field={field} value={value} disabled={disabled} onChange={(next) => { setAsked(true); onChange(next) }} />
    </div>
  )
}

/** The operator's answer for one thread: the choice, what it does, and the note. */
function Answer({ number, proposal, thread, props }: {
  number: number
  proposal: ReviewThreadProposal
  thread: ReviewThreadRead | undefined
  props: ViewProps
}) {
  const { fields, values, setValue, busy } = props
  const { threadId, proposedReply } = proposal
  const resolved = thread?.state === 'read' && thread.isResolved
  const choice = reviewThreadValue(values, 'choice', threadId)
  const note = fields.find(({ id }) => id === reviewThreadFieldId('note', threadId))
  return (
    <>
      <div className="flex max-w-full overflow-x-auto">
        <SegmentedControl<ReviewThreadChoice>
          slot="review-thread-choice"
          label={`Your choice for thread ${number}`}
          size="touch"
          value={choice}
          options={(['resolve', 'return', 'leave'] as const).map((value) => ({
            value,
            label: value === 'leave' && resolved ? 'Leave as it is' : CHOICES[value],
            disabled: busy || (value === 'resolve' && resolved),
            ...(value === 'resolve' && resolved ? { title: 'This thread is already resolved' } : {}),
          }))}
          onChange={(next) => chooseForThread(proposal, thread, next, { setValue })}
        />
      </div>
      {choice ? <ChoiceEffect choice={choice as ReviewThreadChoice} proposedReply={proposedReply} /> : null}
      {note ? (
        <Note
          field={{ ...note, label: `Your note for thread ${number}` }}
          value={reviewThreadValue(values, 'note', threadId)}
          choice={choice}
          disabled={busy}
          onChange={(next) => setValue(note.id, next)}
        />
      ) : null}
    </>
  )
}

function ThreadFacts({ thread, forge, about }: { thread: ReviewThreadRead; forge: string; about: string }) {
  if (isReviewThreadGone(thread)) return <p className="text-[13px] text-muted-foreground">This thread is not on the pull request any more. You do not need to choose.</p>
  if (thread.state === 'unread') return <CardNotice slot="review-thread-unread">{forge} did not answer about this thread: {thread.reason}</CardNotice>
  return thread.state === 'read' ? <Comments thread={thread} forge={forge} about={about} /> : null
}

const ReviewDiff = createContext<ReturnType<typeof useTaskDiff> | null>(null)

function ReviewPath({ path, thread, children }: { path: string; thread: string; children: ReactNode }) {
  const run = useDecisionRun()!
  const { changes, changesRefused, stored, files } = useContext(ReviewDiff)!
  const known = changes.isSuccess || stored.available
  const changed = known && Boolean(files?.some(file => file.path === path))
  const removed = worktreeRemoved(run) || stored.workspaceDeleted
  const lookup = known && !changed && !removed
  const file = useFileLink(run.id, lookup ? path : null)
  const previous = useRef(files)
  useEffect(() => {
    const updated = previous.current && previous.current !== files
    previous.current = files
    if (lookup && updated) void file.refetch({ cancelRefetch: false })
  }, [lookup, files, file.refetch])
  const noWorktree = removed && !changed && (changes.isSuccess || changesRefused) && !stored.pending && !stored.failed
  const gone = noWorktree || (lookup && file.isSuccess && file.data.type === 'unavailable')
  const { click } = useEvidence({ type: 'review', path, changed: known ? changed : undefined, thread })
  return <a href={thread} title={gone ? 'Open thread on GitHub' : 'Open file in the side pane'} target="_blank" rel="noopener noreferrer" onClick={gone ? undefined : click}
    className="min-w-0 text-link-foreground underline underline-offset-2 max-md:order-1 max-md:basis-full">{children}</a>
}

function ThreadPath({ read }: { read: Extract<ReviewThreadRead, { state: 'read' }> }) {
  const value = read.line ? `${read.path}:${read.line}` : read.path
  return useDecisionRun() ? <ReviewPath path={read.path} thread={read.comments[0]!.url}><Path wrap value={value} /></ReviewPath>
    : <Path wrap value={value} className="min-w-0 text-muted-foreground max-md:order-1 max-md:basis-full" />
}

function ThreadHeading({ thread, forge, about }: { thread: ReviewThreadRead | undefined; forge: string; about: string }) {
  const read = thread?.state === 'read' ? thread : undefined
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 px-3 py-2.5 text-xs max-md:min-h-tap max-md:pt-0.5 max-md:pb-2.5 touch:min-h-tap">
      <h4 className="text-[13px] font-semibold whitespace-nowrap">{about}</h4>
      {read ? (
        <>
          <ThreadPath read={read} />
          {read.isResolved ? <Pill dot="success" className="max-md:order-1">Resolved</Pill> : null}
          {read.isOutdated ? <Pill title="The code of this thread changed after it was written" className="max-md:order-1">Outdated</Pill> : null}
          <span className="ms-auto flex">
            <ForgeLink quiet href={read.comments[0]!.url} about={about}>
              <span className="max-md:sr-only">Open thread on {forge}</span>
              <ExternalLinkIcon aria-hidden="true" className="size-3 shrink-0" />
            </ForgeLink>
          </span>
        </>
      ) : null}
    </div>
  )
}

function Thread({ number, proposal, thread, forge, repository, props }: {
  number: number
  proposal: ReviewThreadProposal
  thread: ReviewThreadRead | undefined
  forge: string
  repository: string
  props: ViewProps
}) {
  const about = `Thread ${number}`
  const seen = reviewThreadValue(props.values, 'seen', proposal.threadId)
  const change = thread && thread.state !== 'unread' && seen ? reviewThreadChange(seen, thread) : undefined
  return (
    <li data-slot="review-thread" data-thread={number} className="flex min-w-0 flex-col divide-y divide-border rounded-lg border border-border bg-background">
      <ThreadHeading thread={thread} forge={forge} about={about} />
      {thread ? (
        <div className="flex min-w-0 flex-col gap-3 p-3">
          {change ? <CardNotice slot="review-thread-changed">This thread {REVIEW_THREAD_CHANGE_TEXT[change]} after you read it.{change === 'resolved' || change === 'deleted' ? '' : ' Choose again.'}</CardNotice> : null}
          <ThreadFacts thread={thread} forge={forge} about={about} />
        </div>
      ) : null}
      <div className="flex min-w-0 flex-col gap-2.5 p-3">
        <AgentLine proposal={proposal} repository={repository} about={about} />
        {thread && isReviewThreadGone(thread) ? null : <Answer number={number} proposal={proposal} thread={thread} props={props} />}
      </div>
    </li>
  )
}

function PullRequestNotices({ pull, expected }: { pull: PullRequestReviewThreads; expected: string }) {
  return (
    <>
      {pull.state === 'open' ? null : <CardNotice slot="review-threads-closed">This pull request is {pull.state}.</CardNotice>}
      {pull.headSha.toLowerCase() === expected ? null : (
        <CardNotice slot="review-threads-older">
          The agent wrote this for an older head, <Sha sha={expected} variant="inline" />. The pull request is now at <Sha sha={pull.headSha} variant="inline" />.
        </CardNotice>
      )}
    </>
  )
}

/** The read of the forge: which pull request, how old, and what to do when it failed. */
function ReadState({ query, name, retry }: { query: ReturnType<typeof useCardThreads>; name: ReactNode; retry: () => void }) {
  const { data } = query
  const pull: PullRequestReviewThreads | undefined = data?.available === true ? data : undefined
  const reason = data && !data.available ? data.reason : query.isError ? 'The cockpit did not answer.' : undefined
  const syncOffersRetry = data?.sync?.status === 'stale' || data?.sync?.status === 'rate-limited'
  return (
    // "Go to the answer" skips this section by its slot.
    <section data-slot="review-threads-now" aria-label="Pull request" className="flex min-w-0 flex-col gap-1.5">
      <div className="flex min-w-0 flex-wrap items-center gap-x-2 text-xs text-muted-foreground">
        {name}
        {pull ? <span>head <Sha sha={pull.headSha} variant="inline" /></span> : null}
        <GithubSync sync={data?.sync} pending={query.isFetching} retry={retry} />
        {(data || reason) && !syncOffersRetry ? (
          <Button type="button" size="sm" variant="ghost" className="ms-auto" disabled={query.isFetching} onClick={retry}>
            <RefreshCwIcon aria-hidden="true" className="size-3.5" />Read again
          </Button>
        ) : null}
      </div>
      {!data && !reason ? <p role="status" className="text-[13px] text-muted-foreground">Reading the review threads…</p> : null}
      {reason ? <CardNotice slot="review-threads-unavailable">Review threads unavailable: {reason}</CardNotice> : null}
    </section>
  )
}

function ReviewThreadsCardView(props: ViewProps) {
  const { viewProps: { pr, threads, expectedHeadSha, follows }, run, projectId, hostId, card, values, setValue, busy } = props
  const client = useQueryClient()
  const address = { projectId, runId: run.id, hostId }
  const query = useCardThreads(address, card)
  const pull = query.data?.available ? query.data : undefined
  const diff = useTaskDiff(run, Boolean(useDecisionRun() && pull))
  const current = pull && !busy && !query.isFetching && pull.sync?.status !== 'refreshing' ? pull : undefined
  useEffect(() => {
    for (const thread of current?.threads ?? []) followThread(thread, { values, setValue })
  })
  const host = pr.host ?? DEFAULT_PULL_REQUEST_HOST
  const forge = host === DEFAULT_PULL_REQUEST_HOST ? 'GitHub' : host
  const repository = `https://${host}/${pr.owner}/${pr.repo}`
  const open = threads.flatMap(({ threadId }, index) => (reviewThreadValue(values, 'choice', threadId) ? [] : [index + 1]))
  return (
    <div data-slot="review-threads-view" className="flex min-w-0 flex-col gap-3">
      <ReadState
        query={query}
        name={<ForgeLink href={pull?.url ?? `${repository}/pull/${pr.number}`}>{`${pr.owner}/${pr.repo}#${pr.number}`}</ForgeLink>}
        retry={() => void client.invalidateQueries({ queryKey: queryKeys.cardThreads(address, card.id, card.updatedAt) })}
      />
      {follows ? <CardNotice slot="review-threads-follows">{threads.length === 1 ? 'This thread' : 'These threads'} changed before you sent your choices, so the agent did nothing on {threads.length === 1 ? 'it' : 'them'}. Look again and choose.</CardNotice> : null}
      {pull ? <PullRequestNotices pull={pull} expected={expectedHeadSha} /> : null}
      <ReviewDiff.Provider value={diff}><ol className="flex min-w-0 flex-col gap-3">
        {threads.map((proposal, index) => (
          <Thread
            key={proposal.threadId}
            number={index + 1}
            proposal={proposal}
            thread={pull?.threads.find(({ threadId }) => threadId === proposal.threadId)}
            forge={forge}
            repository={repository}
            props={props}
          />
        ))}
      </ol></ReviewDiff.Provider>
      {open.length > 0 ? <p data-slot="review-threads-open" role="status" className="text-xs text-muted-foreground">Choose for {open.length === 1 ? 'thread' : 'threads'} {open.join(', ')} before you send.</p> : null}
    </div>
  )
}

/** Said after a submit when a thread changed before it: the choice for that thread did not count. */
function changedThreadsNotice({ outcomeData }: SupervisorCard): string | undefined {
  const outcome = reviewThreadsOutcomeDataSchema.safeParse(outcomeData)
  if (!outcome.success) return undefined
  const { threads, followUpCardId } = outcome.data
  const changed = threads.flatMap((thread) => (thread.outcome === 'changed' ? [REVIEW_THREAD_CHANGE_TEXT[thread.reason]] : []))
  if (changed.length === 0) return undefined
  const what = changed.length === 1
    ? `One thread ${changed[0]} before you sent your choices, so your choice for it does not count.`
    : `${changed.length} threads changed before you sent your choices, so your choices for them do not count.`
  return followUpCardId ? `${what} A new card asks you again.` : what
}

/** Review threads of one pull request to decide on (`.ai/specs/2026-12-22-decision-cards.md` §3). */
export const reviewThreadsView: CardViewDefinition<ReviewThreadsCardInput> = {
  id: 'review-threads',
  propsSchema: reviewThreadsCardInputSchema,
  frame: 'dock',
  submittedNotice: changedThreadsNotice,
  Open: ReviewThreadsCardView,
}
