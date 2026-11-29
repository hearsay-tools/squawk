import { useQueryClient } from '@tanstack/react-query'
import { PlayIcon } from 'lucide-react'
import type { DragEvent } from 'react'
import { ArrowRightIcon, CheckIcon, ChevronDownIcon, CircleDotIcon, GitPullRequestIcon } from '@/components/design-icons'
import { getGithubComments } from '@/api/client'
import { queryKeys, useGithubComments } from '@/api/queries'
import type { GithubItem } from '@open-mercato/cezar-api-client'
import { RelativeTime } from '@/components/data-primitives'
import { ChecksBadge, ChecksGlyph, CommentCount, LabelChip } from '@/components/github-item-detail'
import { Button } from '@/components/ui/button'
import { Skeleton } from '@/components/ui/skeleton'
import { githubTaskPrompt } from '@/lib/github-task'
import { Link } from '@/lib/project-router'
import { cn } from '@/lib/utils'
import { Markdown } from '@/routes/task-thread/markdown'
import type { GithubView } from './github'
import { githubFilterPath, type GithubFilter } from './github-sidebar-model'

/** Router state that asks the detail page to focus the hand-to-agent prompt once it mounts. */
export type GithubDetailLinkState = { focusHandoff?: boolean }

/**
 * One list row. The row itself is a toggle: it opens a compact summary in place (like a Skills
 * row) with the description, labels, checks and the quick actions. The full detail lives on its
 * own page, reached through the summary's links.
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
}) {
  const Icon = item.kind === 'issue' ? CircleDotIcon : GitPullRequestIcon
  const queryClient = useQueryClient()
  const summaryId = `gh-row-summary-${item.kind}-${item.number}`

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
    <div data-slot="gh-row-shell" data-expanded={expanded || undefined} className={cn('rounded-md', expanded && 'bg-sidebar-row-selected')}>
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
        className="flex w-full flex-col gap-2 rounded-md px-3 py-4 text-left transition-colors hover:bg-muted focus-visible:outline-2 focus-visible:-outline-offset-2"
      >
        <span className="flex w-full min-w-0 items-start gap-2 md:items-center">
          <Icon
            aria-hidden="true" data-slot="gh-row-icon"
            className={cn('mt-0.5 size-3.5 shrink-0 md:mt-0', item.kind === 'issue' ? 'text-success' : 'text-accent-icon')}
          />
          <span data-slot="gh-row-title" className={cn('line-clamp-2 min-w-0 flex-1 text-[13px] font-medium md:block md:truncate', expanded && 'font-semibold')}>
            {item.title}
          </span>
          <ChevronDownIcon
            data-slot="gh-row-cue"
            aria-hidden="true"
            className={cn('mt-0.5 size-4 shrink-0 text-muted-foreground transition-transform motion-reduce:transition-none md:mt-0', expanded && 'rotate-180')}
          />
        </span>
        {/* Middle dots between the facts, the same grammar as the detail header. */}
        <span data-slot="gh-row-meta" className="flex flex-wrap items-center gap-x-1.5 gap-y-1 pl-[22px] text-xs text-muted-foreground md:flex-nowrap md:gap-y-0">
          <span className="shrink-0 tabular-nums">#{item.number}</span>
          <MetaDot />
          <span data-slot="gh-row-author" className="max-w-full shrink-0 truncate md:min-w-0 md:shrink">{item.author}</span>
          <MetaDot />
          <RelativeTime iso={item.createdAt} className="shrink-0" />
          {comments ? (
            <>
              <MetaDot />
              <CommentCount count={comments} />
            </>
          ) : null}
          {checks ? (
            <>
              <MetaDot />
              <ChecksGlyph checks={checks} />
            </>
          ) : null}
          {queuedRunId ? (
            <>
              <MetaDot />
              <span data-slot="gh-queued-flag" className="shrink-0 font-sans font-medium text-accent-text">
                ↗ run queued
              </span>
            </>
          ) : null}
        </span>
        {item.labels.length > 0 && !expanded ? (
          <span data-slot="gh-row-labels" className="flex flex-wrap gap-1 pl-[22px]">
            {item.labels.map((label) => (
              <LabelChip key={label} label={label} color={colors[label]} plain />
            ))}
          </span>
        ) : null}
      </button>
      {expanded ? (
        <GithubRowSummary
          id={summaryId}
          item={item}
          colors={colors}
          checks={checks}
          detailPath={githubFilterPath(view, filter, item.number, '', narrows)}
          queuedRunId={queuedRunId}
        />
      ) : null}
    </div>
  )
}

/** The expanded row: a short description, the labels and checks, and the quick actions. */
function GithubRowSummary({ id, item, colors, checks, detailPath, queuedRunId }: {
  id: string
  item: GithubItem
  colors: Record<string, string>
  checks: GithubItem['checks'] | undefined
  detailPath: string
  queuedRunId: string | null
}) {
  // The detail tier carries the body (hearsay-tools/cezarion#1183); the list row does not.
  const thread = useGithubComments(item.kind, item.number)
  const body = (thread.data?.detail?.body ?? item.body)?.trim()
  const noun = item.kind === 'pr' ? 'PR' : 'issue'
  return (
    <div id={id} data-slot="gh-row-summary" className="flex flex-col gap-3 px-3 pb-4 md:pl-[34px]">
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
      {item.labels.length > 0 || checks ? (
        <div data-slot="gh-row-facts" className="flex flex-wrap items-center gap-1.5">
          {item.labels.map((label) => (
            <LabelChip key={label} label={label} color={colors[label]} />
          ))}
          {checks ? <ChecksBadge checks={checks} url={item.url} /> : null}
        </div>
      ) : null}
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

/** The separator between a list row's meta facts; decorative, so screen readers skip it. */
function MetaDot() {
  return (
    <span data-slot="gh-row-dot" aria-hidden="true" className="shrink-0">
      ·
    </span>
  )
}
