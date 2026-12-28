import { useQueryClient } from '@tanstack/react-query'
import type { CSSProperties, DragEvent } from 'react'
import { getGithubComments } from '@/api/client'
import { queryKeys } from '@/api/queries'
import type { GithubItem, ReferenceStatus } from '@open-mercato/cezar-api-client'
import { Avatar, RelativeTime } from '@/components/data-primitives'
import { ChecksGlyph, CommentCount, LabelChip } from '@/components/github-item-detail'
import { Pill } from '@/components/pill'
import { ReferenceChip } from '@/components/reference-chip'
import { useReferenceStatus } from '@/components/reference-status'
import { githubTaskPrompt } from '@/lib/github-task'
import { Link } from '@/lib/project-router'
import { REFERENCE_CONFLICT, referenceStatusPresentation } from '@/lib/reference-status'
import type { GithubView } from './github'
import { RowActions } from './item-start-action'
import { prNeedsTask, splitTitlePrefix } from './github-row-model'
import type { GithubFilter } from './github-filter-names'
import { githubFilterPath } from './github-sidebar-model'
import { useItemTask, type GithubTasks, type ItemTaskState } from './use-github-row-tasks'

/** How many assignee avatars a row draws before it counts the rest. */
const ASSIGNEES_SHOWN = 2

/** The item link and its task action are siblings: following one can never fire the other. */
export function GithubRow({
  item,
  view,
  filter,
  narrows,
  colors,
  returning,
  onOpen,
  checks,
  comments,
  status,
  tasks,
  referenceWidth,
  preview,
}: {
  item: GithubItem
  view: GithubView
  /** The list's `?filter=`, carried into the detail URL so Back returns to the same list. */
  filter: GithubFilter | null
  /** The list's narrows (`githubListNarrows`), carried with `filter`. */
  narrows: string
  colors: Record<string, string>
  returning: boolean
  onOpen: () => void
  /** Resolved checks glyph — the lazily-hydrated value overrides the list's `null` (open-mercato/cezar#664). */
  checks?: GithubItem['checks']
  /** Resolved comment count; `undefined` while a deferred count has not landed (hearsay-tools/squawk#1183). */
  comments: number | undefined
  /** The state the list knows for the number chip (`rowReferenceStatus`). Absent: the chip reads
   *  the batched reference status, and paints nothing it does not know. */
  status?: ReferenceStatus | undefined
  tasks: GithubTasks
  /** Width of the number-chip column in px (`referenceColumnWidth`), shared by the whole list. */
  referenceWidth: number
  preview: boolean
}) {
  const queryClient = useQueryClient()
  const task = useItemTask(item, tasks)
  const detailPath = githubFilterPath(view, filter, item.number, '', narrows)
  const chipKind = item.kind === 'pr' ? 'PR' : 'Issue'
  const batched = useReferenceStatus(chipKind, item.number)
  const conflicting = chipKind === 'PR' && batched.conflicting === true
  const observed = chipKind === 'Issue' ? status ?? batched.status : batched.status ?? status
  const state = referenceStatusPresentation(observed)
  const stateLabel = (conflicting ? REFERENCE_CONFLICT : state)?.label
  const title = splitTitlePrefix(item.title)

  // Warm the thread on hover/focus (open-mercato/cezar#664) so the detail page is usually
  // instant — best-effort, deduped by React Query, with the detail's exact query key/staleTime.
  const prefetchThread = () => {
    void queryClient.prefetchQuery({
      queryKey: queryKeys.githubComments(item.kind, item.number),
      queryFn: ({ signal }) => getGithubComments(item.kind, item.number, {}, { signal }),
      staleTime: 60_000,
    })
  }

  // Drag an issue/PR row into the composer — it prefills the reference and the description of
  // the item; a textarea accepts the text/plain payload natively.
  const onDragStart = (event: DragEvent) => {
    try {
      event.dataTransfer.clearData()
      event.dataTransfer.setData('text/plain', githubTaskPrompt(item))
      event.dataTransfer.effectAllowed = 'copy'
    } catch {
      // older engines — the drag just won't carry the prompt
    }
  }

  return (
    <div
      data-slot="gh-row-shell"
      style={{ '--gh-ref-width': `${referenceWidth}px` } as CSSProperties}
      className="@container flex min-w-0 items-center gap-1 pointer-hover:bg-muted"
    >
      <Link
        to={detailPath}
        onClick={onOpen}
        data-returning={returning || undefined}
        draggable
        onDragStart={onDragStart}
        onMouseEnter={prefetchThread}
        onFocus={prefetchThread}
        data-slot="gh-row"
        data-number={item.number}
        data-kind={item.kind}
        title="Drag into the composer to prefill a task"
        className="grid min-h-tap min-w-0 flex-1 grid-cols-[var(--gh-ref-width)_minmax(0,1fr)] items-start gap-x-4 gap-y-1 rounded-sm py-2.5 active:bg-muted focus-visible:outline-2 focus-visible:-outline-offset-2"
      >
        {/* 18px tall like the title's first line; the 22px chip centres on it. */}
        <span data-slot="gh-row-ref" title={stateLabel} className="flex h-[18px] items-center">
          <ReferenceChip reference={{ kind: chipKind, number: item.number }} taskTitle={item.title} status={observed} inert />
          {stateLabel ? <span className="sr-only">{stateLabel}</span> : null}
        </span>
        <span
          data-slot="gh-row-title"
          className="line-clamp-2 min-w-0 text-[13px] leading-[18px] font-medium text-foreground [overflow-wrap:anywhere] @md:line-clamp-none"
        >
          {title.prefix ? <span data-slot="gh-row-title-prefix" className="font-normal text-soft-foreground">{title.prefix} </span> : null}
          {title.rest}
        </span>
        <GithubRowFacts item={item} view={view} task={task} checks={checks} comments={comments} colors={preview ? null : colors}>
          {item.kind === 'pr' ? (
            <>
              <span data-slot="gh-row-author" className="max-w-full truncate" title={item.author}>{item.author}</span>
              {item.isDraft && observed !== 'draft' ? 'Draft' : null}
              {state ? <span data-slot="gh-row-status">{state.label}</span> : null}
              {conflicting ? <span className="text-conflict">{REFERENCE_CONFLICT.label}</span> : null}
            </>
          ) : null}
        </GithubRowFacts>
      </Link>
      <RowActions onOpen={onOpen} item={item} task={task} detailPath={detailPath} blocked={prNeedsTask(observed, checks, conflicting)} />
    </div>
  )
}

function GithubRowFacts({ item, view, task, checks, comments, colors, children }: {
  children: React.ReactNode
  colors: Record<string, string> | null
  item: GithubItem
  view: GithubView
  task: ItemTaskState
  checks: GithubItem['checks'] | undefined
  comments: number | undefined
}) {
  const assignees = item.assignees ?? []
  const known = task === 'unknown' ? null : task
  return (
    <span
      data-slot="gh-row-meta"
      className="col-start-2 flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground"
    >
      {children}
      {colors && item.labels.length ? (
        <span data-slot="gh-row-labels" className="flex min-w-0 max-w-full flex-wrap gap-1">
          {item.labels.map((label) => (
            <LabelChip key={label} label={label} color={colors[label]} className="max-w-full truncate" />
          ))}
        </span>
      ) : null}
      <span data-slot="gh-row-task" className="flex min-w-0 max-w-full empty:hidden">
        {known?.status ? (
          <Pill dot={known.status.tone} shape={known.status.shape} pulse={known.status.pulse} title={`Newest task: ${known.status.label}`} className="max-w-full py-0.5">
            <span className="truncate">{known.status.label}</span>
          </Pill>
        ) : known ? (
          <span data-slot="gh-queued-flag" className="shrink-0 font-sans font-medium text-accent-text">
            ↗ run queued
          </span>
        ) : null}
      </span>
      <span data-slot="gh-row-assignees" className="flex shrink-0 items-center empty:hidden">
        {assignees.length > 0 ? <RowAssignees logins={assignees} /> : null}
      </span>
      {view === 'prs' ? (
        <span data-slot="gh-row-checks-slot" className="flex shrink-0 empty:hidden">
          {checks ? <ChecksGlyph checks={checks} /> : null}
        </span>
      ) : null}
      <span data-slot="gh-row-comments" className="flex shrink-0 empty:hidden">
        {comments ? <CommentCount count={comments} /> : null}
      </span>
      <RelativeTime iso={item.createdAt} className="shrink-0" />
    </span>
  )
}

/** The issue's assignees: letter avatars, with the logins as a tooltip and as hidden text. */
function RowAssignees({ logins }: { logins: readonly string[] }) {
  const names = logins.join(', ')
  return (
    <span title={`Assigned to ${names}`} className="flex items-center -space-x-1">
      {logins.slice(0, ASSIGNEES_SHOWN).map((login) => (
        <Avatar key={login} login={login} />
      ))}
      {logins.length > ASSIGNEES_SHOWN ? <span aria-hidden="true" className="ps-2 tabular-nums">+{logins.length - ASSIGNEES_SHOWN}</span> : null}
      <span className="sr-only">Assigned to {names}</span>
    </span>
  )
}
