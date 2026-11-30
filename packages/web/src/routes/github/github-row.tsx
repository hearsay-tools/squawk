import { useQueryClient } from '@tanstack/react-query'
import { PlayIcon } from 'lucide-react'
import type { CSSProperties, DragEvent } from 'react'
import { ArrowRightIcon, CheckIcon, ChevronDownIcon } from '@/components/design-icons'
import { getGithubComments } from '@/api/client'
import { queryKeys, useGithubComments } from '@/api/queries'
import type { GithubItem, ReferenceStatus } from '@open-mercato/cezar-api-client'
import { RelativeTime } from '@/components/data-primitives'
import { Avatar, ChecksBadge, ChecksGlyph, CommentCount, LabelChip } from '@/components/github-item-detail'
import { Pill } from '@/components/pill'
import { ReferenceChip } from '@/components/reference-chip'
import { useReferenceStatus } from '@/components/reference-status'
import { Button } from '@/components/ui/button'
import { Skeleton } from '@/components/ui/skeleton'
import { githubTaskPrompt } from '@/lib/github-task'
import { Link } from '@/lib/project-router'
import { REFERENCE_CONFLICT, referenceStatusPresentation } from '@/lib/reference-status'
import { cn } from '@/lib/utils'
import { Markdown } from '@/routes/task-thread/markdown'
import type { GithubView } from './github'
import { splitTitlePrefix } from './github-row-model'
import { githubFilterPath, type GithubFilter } from './github-sidebar-model'
import type { GithubRowTask } from './use-github-row-tasks'

/** Router state that asks the detail page to focus the hand-to-agent prompt once it mounts. */
export type GithubDetailLinkState = { focusHandoff?: boolean }

/** How many assignee avatars a row draws before it counts the rest. */
const ASSIGNEES_SHOWN = 2

/**
 * One list row. The row itself is a toggle: it opens a compact summary in place (like a Skills
 * row) with the description, the author, checks and the quick actions. The full detail lives on
 * its own page, reached through the summary's links.
 *
 * The row speaks the task lists' grammar with the shared primitives: the number is the reference
 * chip, toned by the item's state; the newest task's state is the neutral pill with a status dot;
 * labels are the label pill; the age is `RelativeTime`. In a wide list the facts keep fixed
 * columns at the right, so each one is scanned down one column. In a narrow list they wrap under
 * the labels.
 */
export function GithubRow({
  item,
  view,
  filter,
  narrows,
  colors,
  expanded,
  onToggle,
  queuedRunId,
  checks,
  comments,
  status,
  task,
  referenceWidth,
}: {
  item: GithubItem
  view: GithubView
  /** The list's `?filter=`, carried into the detail URL so Back returns to the same list. */
  filter: GithubFilter | null
  /** The list's narrows (`githubListNarrows`), carried with `filter`. */
  narrows: string
  colors: Record<string, string>
  expanded: boolean
  onToggle: () => void
  /** The task a hand-off from this page queued for the item, if any. */
  queuedRunId: string | null
  /** Resolved checks glyph — the lazily-hydrated value overrides the list's `null` (#664). */
  checks?: GithubItem['checks']
  /** Resolved comment count; `undefined` while a deferred count has not landed (#1183). */
  comments: number | undefined
  /** The state the list knows for the number chip (`rowReferenceStatus`). Absent: the chip reads
   *  the batched reference status, and paints nothing it does not know. */
  status?: ReferenceStatus | undefined
  /** The newest live task that names this issue, if any. */
  task: GithubRowTask | null
  /** Width of the number-chip column in px (`referenceColumnWidth`), shared by the whole list. */
  referenceWidth: number
}) {
  const queryClient = useQueryClient()
  const summaryId = `gh-row-summary-${item.kind}-${item.number}`
  const chipKind = item.kind === 'pr' ? 'PR' : 'Issue'
  // The chip is inert inside the row's button, so it has no hover panel. The row says the state in
  // words itself: a native tooltip on the chip and hidden text in the button's name. It reads the
  // entry the chip reads and, like the chip, lets a merge conflict take the words over.
  const batched = useReferenceStatus(chipKind, item.number)
  const conflicting = chipKind === 'PR' && batched.conflicting === true
  const stateLabel = (conflicting ? REFERENCE_CONFLICT : referenceStatusPresentation(status ?? batched.status))?.label
  const title = splitTitlePrefix(item.title)

  // Warm the thread on hover/focus (#664) so the summary and the detail page are usually
  // instant — best-effort, deduped by React Query, with the detail's exact query key/staleTime.
  const prefetchThread = () => {
    void queryClient.prefetchQuery({
      queryKey: queryKeys.githubComments(item.kind, item.number),
      queryFn: ({ signal }) => getGithubComments(item.kind, item.number, {}, { signal }),
      staleTime: 60_000,
    })
  }

  // Drag an issue/PR row into the composer — it prefills the same prompt "Run agent on this
  // issue" uses (legacy parity); a textarea accepts the text/plain payload natively.
  const onDragStart = (event: DragEvent) => {
    try {
      event.dataTransfer.setData('text/plain', githubTaskPrompt(item))
      event.dataTransfer.effectAllowed = 'copy'
    } catch {
      // older engines — the drag just won't carry the prompt
    }
  }

  return (
    <div
      data-slot="gh-row-shell"
      data-expanded={expanded || undefined}
      style={{ '--gh-ref-width': `${referenceWidth}px` } as CSSProperties}
      className={cn('@container rounded-md', expanded && 'bg-sidebar-row-selected')}
    >
      <button
        type="button"
        draggable
        onDragStart={onDragStart}
        onMouseEnter={prefetchThread}
        onFocus={prefetchThread}
        onClick={onToggle}
        data-slot="gh-row"
        data-number={item.number}
        data-kind={item.kind}
        aria-expanded={expanded}
        aria-controls={expanded ? summaryId : undefined}
        title="Drag into the composer to prefill a task"
        className="grid w-full grid-cols-[var(--gh-ref-width)_minmax(0,1fr)_auto] items-start gap-x-3 gap-y-1.5 rounded-md px-3 py-2 text-left transition-colors hover:bg-muted focus-visible:outline-2 focus-visible:-outline-offset-2 @4xl:grid-cols-[var(--gh-ref-width)_minmax(0,1fr)_auto_auto]"
      >
        {/* 18px tall like the title's first line; the 22px chip centres on it. */}
        <span data-slot="gh-row-ref" title={stateLabel} className="flex h-[18px] items-center">
          <ReferenceChip reference={{ kind: chipKind, number: item.number }} taskTitle={item.title} status={status} compact inert />
          {stateLabel ? <span className="sr-only">{stateLabel}</span> : null}
        </span>
        <span
          data-slot="gh-row-title"
          className={cn('line-clamp-2 min-w-0 text-[13px] leading-[18px] font-medium text-foreground [overflow-wrap:anywhere] @4xl:line-clamp-none', expanded && 'font-semibold')}
        >
          {title.prefix ? <span data-slot="gh-row-title-prefix" className="font-normal text-soft-foreground">{title.prefix} </span> : null}
          {title.rest}
        </span>
        <ChevronDownIcon
          data-slot="gh-row-cue"
          aria-hidden="true"
          className={cn('col-start-3 row-start-1 mt-px size-4 shrink-0 text-muted-foreground transition-transform motion-reduce:transition-none @4xl:col-start-4', expanded && 'rotate-180')}
        />
        {item.labels.length > 0 ? (
          <span data-slot="gh-row-labels" className="col-start-2 col-end-4 flex min-w-0 flex-wrap gap-1 @4xl:col-end-3">
            {item.labels.map((label) => (
              // A label longer than the row is cut with an ellipsis; its `title` keeps the name.
              <LabelChip key={label} label={label} color={colors[label]} className="max-w-full truncate" />
            ))}
          </span>
        ) : null}
        <GithubRowFacts item={item} view={view} task={task} queuedRunId={queuedRunId} checks={checks} comments={comments} />
      </button>
      {expanded ? (
        <GithubRowSummary
          id={summaryId}
          item={item}
          checks={checks}
          detailPath={githubFilterPath(view, filter, item.number, '', narrows)}
          queuedRunId={queuedRunId}
        />
      ) : null}
    </div>
  )
}

/** The facts of a row, one slot per fact. In a wide list every slot keeps its width, filled or
 *  not, so the facts line up in columns; in a narrow list an empty slot takes no room. */
function GithubRowFacts({ item, view, task, queuedRunId, checks, comments }: {
  item: GithubItem
  view: GithubView
  task: GithubRowTask | null
  queuedRunId: string | null
  checks: GithubItem['checks'] | undefined
  comments: number | undefined
}) {
  const assignees = item.assignees ?? []
  return (
    <span
      data-slot="gh-row-meta"
      className="col-start-2 col-end-4 flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground @4xl:col-start-3 @4xl:col-end-4 @4xl:row-start-1 @4xl:h-[18px] @4xl:flex-nowrap"
    >
      <span data-slot="gh-row-task" className={SLOT_CLASS.task}>
        {task ? (
          <Pill dot={task.status.tone} shape={task.status.shape} pulse={task.status.pulse} title={`Newest task: ${task.status.label}`} className="max-w-full py-0.5">
            <span className="truncate">{task.status.label}</span>
          </Pill>
        ) : queuedRunId ? (
          <span data-slot="gh-queued-flag" className="shrink-0 font-sans font-medium text-accent-text">
            ↗ run queued
          </span>
        ) : null}
      </span>
      <span data-slot="gh-row-assignees" className={SLOT_CLASS.assignees}>
        {assignees.length > 0 ? <RowAssignees logins={assignees} /> : null}
      </span>
      {view === 'prs' ? (
        <span data-slot="gh-row-checks-slot" className={SLOT_CLASS.checks}>
          {checks ? <ChecksGlyph checks={checks} /> : null}
        </span>
      ) : null}
      <span data-slot="gh-row-comments" className={SLOT_CLASS.comments}>
        {comments ? <CommentCount count={comments} /> : null}
      </span>
      <RelativeTime iso={item.createdAt} className="shrink-0 @4xl:w-9 @4xl:text-right" />
    </span>
  )
}

/** The fact slots of a row. `empty:hidden` drops an unfilled slot from a narrow, wrapping row;
 *  `@4xl:empty:block` keeps its column in a wide one. */
const SLOT_CLASS = {
  task: 'flex min-w-0 max-w-full empty:hidden @4xl:w-44 @4xl:empty:block',
  assignees: 'flex shrink-0 items-center empty:hidden @4xl:w-12 @4xl:justify-center @4xl:empty:block',
  checks: 'flex shrink-0 empty:hidden @4xl:w-4 @4xl:justify-center @4xl:empty:block',
  comments: 'flex shrink-0 empty:hidden @4xl:w-10 @4xl:empty:block',
} as const

/** The issue's assignees: letter avatars, with the logins as a tooltip and as hidden text. */
function RowAssignees({ logins }: { logins: readonly string[] }) {
  const names = logins.join(', ')
  return (
    <span title={`Assigned to ${names}`} className="flex items-center -space-x-1">
      {logins.slice(0, ASSIGNEES_SHOWN).map((login) => (
        <Avatar key={login} login={login} />
      ))}
      {logins.length > ASSIGNEES_SHOWN ? <span aria-hidden="true" className="pl-2 tabular-nums">+{logins.length - ASSIGNEES_SHOWN}</span> : null}
      <span className="sr-only">Assigned to {names}</span>
    </span>
  )
}

/** The expanded row: a short description, the author and checks, and the quick actions. The
 *  labels stay in the row above, where they were before it opened. */
function GithubRowSummary({ id, item, checks, detailPath, queuedRunId }: {
  id: string
  item: GithubItem
  checks: GithubItem['checks'] | undefined
  detailPath: string
  queuedRunId: string | null
}) {
  // The detail tier carries the body (hearsay-tools/cezarion#1183); the list row does not.
  const thread = useGithubComments(item.kind, item.number)
  const body = (thread.data?.detail?.body ?? item.body)?.trim()
  const noun = item.kind === 'pr' ? 'PR' : 'issue'
  return (
    <div id={id} data-slot="gh-row-summary" className="flex flex-col gap-3 px-3 pb-4 @4xl:pl-[calc(var(--gh-ref-width)+1.5rem)]">
      <div data-slot="gh-row-body" className="text-[13px] leading-relaxed text-soft-foreground">
        {body ? (
          // The real Markdown parser in block mode, so paragraphs keep their breaks and fences
          // and reference links parse as Markdown does. About three lines show; headings, code,
          // images and tables are left to the detail page. Document mode fetches no image: opening
          // a row must not load remote content. Inert: links past the crop would otherwise sit in
          // the tab order before the row's actions; the detail page has them.
          <div data-slot="gh-row-excerpt" inert className={ROW_EXCERPT_CLASS}><Markdown document>{body}</Markdown></div>
        ) : thread.isPending ? (
          <Skeleton className="h-4 w-2/3" />
        ) : thread.isError || thread.data?.available === false ? (
          // A failed read says so; only an answered, empty body is "no description".
          <p data-slot="gh-row-body-unavailable" className="text-muted-foreground">Description unavailable. Use Refresh to try again.</p>
        ) : (
          <p className="text-muted-foreground">(no description)</p>
        )}
      </div>
      <div data-slot="gh-row-facts" className="flex flex-wrap items-center gap-x-2 gap-y-1.5 text-xs text-muted-foreground">
        <span className="min-w-0 [overflow-wrap:anywhere]">
          Opened by <span data-slot="gh-row-author" className="font-medium">{item.author}</span>
        </span>
        {checks ? <ChecksBadge checks={checks} url={item.url} /> : null}
      </div>
      <div data-slot="gh-row-actions" className="flex flex-wrap items-center gap-2">
        {queuedRunId ? (
          <Button asChild variant="outline" size="sm" className="max-md:h-11">
            <Link to={`/tasks/${queuedRunId}`} data-action="gh-row-view-task">
              <CheckIcon size={16} aria-hidden="true" className="size-3.5 text-success" />
              Open queued task
            </Link>
          </Button>
        ) : (
          <Button asChild variant="primary" size="sm" className="max-md:h-11">
            <Link
              to={detailPath}
              state={{ focusHandoff: true } satisfies GithubDetailLinkState}
              data-action="gh-row-handoff"
              title={`Open this ${noun} and write the prompt for an agent`}
            >
              <PlayIcon aria-hidden="true" className="size-3.5" />
              Hand to agent
            </Link>
          </Button>
        )}
        <Button asChild variant="outline" size="sm" className="max-md:h-11">
          <Link to={detailPath} data-action="gh-row-open">
            Open {noun}
            <ArrowRightIcon size={16} aria-hidden="true" className="size-3.5" />
          </Link>
        </Button>
      </div>
    </div>
  )
}

const ROW_EXCERPT_CLASS = cn(
  'max-h-[calc(3lh)] overflow-hidden [overflow-wrap:anywhere]',
  '[&_*]:!my-0 [&_p+*]:!mt-1 [&_ul]:list-inside [&_ol]:list-inside',
  '[&_:is(h1,h2,h3,h4,h5,h6,pre,img,table,hr,[data-streamdown="code-block"],[data-streamdown="table-wrapper"],[data-streamdown="image-wrapper"],[data-streamdown="mermaid-block"])]:hidden',
)
