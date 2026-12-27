import { CodedTitle } from '@/components/squawk-code'
import { useLayoutEffect, useRef } from 'react'
import { Link } from 'react-router'
import { DEFAULT_PULL_REQUEST_HOST } from '@open-mercato/cezar-api-client/contract/pull-request-urls'
import { Count, RelativeTime } from '@/components/data-primitives'
import { ArrowUpRightIcon, ChevronDownIcon, ChevronRightIcon } from '@/components/design-icons'
import { ReferenceChip } from '@/components/reference-chip'
import { StatusDot } from '@/components/status-dot'
import { Button } from '@/components/ui/button'
import { stateVersion } from '@/lib/decision-drafts'
import { deriveAttention } from '@/lib/attention'
import type { NeedsYouGroup, NeedsYouRow } from '@/lib/needs-you-model'
import { scopeTo } from '@/lib/project-router'
import { cardKindLabel } from '@/lib/supervisor-cards'
import { runTitle } from '@/lib/task-groups'
import { cn } from '@/lib/utils'
import { CardDecision, CardQuickAction } from './card-decision'
import type { useSelection } from './use-selection'
import { PeekSession, PermissionDecisionRow } from './session'
import { StateDecision } from './state-decision'

export interface Decision {
  failed: boolean
  key: string
  projectId: string
  projectName: string
  group: NeedsYouGroup
  row: NeedsYouRow
}

type Selection = ReturnType<typeof useSelection<Decision>>
type Controls = { selection: Selection; refresh: () => void }

export { cardKindLabel as kindLabel }

function isQuickActionKind(kind: string) {
  return kind === 'manual' || kind === 'merge_pr'
}

function TaskHeading({ item, count }: { item: Decision; count: number }) {
  const { projectId, group: { run, since } } = item
  const state = deriveAttention(run)
  const title = runTitle(run)
  return (
    <header data-slot="needs-you-group-header" className="flex items-center gap-2 px-3 py-1.5 text-xs text-muted-foreground md:px-4 md:py-2">
      <StatusDot tone={state.tone} shape={state.shape} pulse={state.pulse} className="shrink-0" title={state.label} />
      <h3 className="min-w-0 flex-1 truncate text-xs font-semibold text-foreground md:text-sm" title={title}><CodedTitle code={run.squawkCode} title={title} tone={state.tone} /></h3>
      {count > 1 ? <Count value={count} variant="badge" data-group-count="true" className="shrink-0" /> : null}
      <RelativeTime iso={since} ago className="hidden shrink-0 md:inline" />
      <Button asChild size="sm" variant="ghost" className="shrink-0 gap-1 px-2 text-xs text-muted-foreground">
        <Link to={scopeTo(projectId, `/tasks/${encodeURIComponent(run.id)}`)} aria-label="Open task">
          <span className="md:hidden">Task</span>
          <span className="hidden md:inline">Open task</span>
          <ArrowUpRightIcon aria-hidden="true" className="size-3.5" />
        </Link>
      </Button>
    </header>
  )
}

function RowActions({ item, active, onReview, cardProps }: {
  item: Decision
  active: boolean
  onReview: () => void
  cardProps: { projectId: string; runId: string; onResolved: () => void; onStale: () => void }
}) {
  if (active) return null
  const { projectId, group, row } = item
  const pr = row.card?.pr
  const quickCard = row.card && isQuickActionKind(row.card.kind) ? row.card : undefined
  if (!pr && !quickCard) return null
  return (
    <div className="flex shrink-0 flex-wrap items-center justify-end gap-2 px-3 pb-2.5 empty:hidden md:py-2.5 md:ps-0 md:pe-4">
      {pr ? (
        <ReferenceChip
          projectId={projectId}
          taskTitle={runTitle(group.run)}
          reference={{
            kind: 'PR',
            number: pr.number,
            url: `https://${pr.host ?? DEFAULT_PULL_REQUEST_HOST}/${pr.owner}/${pr.repo}/pull/${pr.number}`,
          }}
        />
      ) : null}
      {quickCard ? <CardQuickAction {...cardProps} cardId={quickCard.id} readUpdatedAt={quickCard.updatedAt} onReview={onReview} /> : null}
    </div>
  )
}

function ExpandedBody({ item, cardProps }: {
  item: Decision
  cardProps: { projectId: string; runId: string; onResolved: () => void; onStale: () => void }
}) {
  const { projectId, group, row } = item
  return (
    <div className="min-w-0 px-3 pb-4 md:px-4">
      {row.card || row.kind === 'question' ? <CardDecision {...cardProps} cardId={row.card?.id} />
        : row.kind === 'permission' ? <PermissionDecisionRow {...cardProps} />
        : <StateDecision {...cardProps} row={row} version={stateVersion(group.run, row.kind)} />}
      <div className="mt-3"><PeekSession projectId={projectId} runId={group.run.id} /></div>
    </div>
  )
}

function RowMeta({ row, active, isQuestionPreview, timestamp }: {
  row: NeedsYouRow
  active: boolean
  isQuestionPreview: boolean
  timestamp: string
}) {
  const Chevron = active ? ChevronDownIcon : ChevronRightIcon
  return (
    <span className="flex w-full min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
      <span className="shrink-0">{cardKindLabel(row.kind)}</span>
      {isQuestionPreview ? (
        <>
          <span aria-hidden="true" className="shrink-0 opacity-50">·</span>
          <span data-slot="needs-you-question-tag" className="min-w-0 truncate">{row.title}</span>
        </>
      ) : null}
      {row.required ? (
        <span data-slot="needs-you-required" className="inline-flex shrink-0 items-center gap-1 font-semibold text-semantic-amber">
          <span aria-hidden="true" className="size-1.5 rounded-full bg-pending" />
          Required
        </span>
      ) : null}
      <span className="ms-auto flex shrink-0 items-center gap-1.5">
        <RelativeTime iso={timestamp} ago className="text-xs text-muted-foreground" />
        <Chevron
          aria-hidden="true"
          className={cn(
            'size-3.5 shrink-0 transition-colors',
            active ? 'text-accent-text' : 'text-muted-foreground group-hover:text-foreground',
          )}
        />
      </span>
    </span>
  )
}

function DecisionRow({ item, selection, refresh }: Controls & { item: Decision }) {
  const { projectId, group, row } = item
  const active = selection.open?.key === item.key
  // A permission row can represent a new request without ever leaving the summary.
  const recurring = !row.card && row.kind === 'permission'
  const cardProps = {
    projectId, runId: group.run.id,
    onResolved: () => { selection.resolve(item.key, recurring); refresh() },
    onStale: () => { if (active) selection.expire(item, recurring); refresh() },
  }
  const isQuestionPreview = row.kind === 'question' && Boolean(row.card?.preview)
  const headline = isQuestionPreview ? row.card!.preview! : row.title
  const subPreview = !isQuestionPreview && !active ? row.card?.preview : undefined
  const timestamp = row.card?.createdAt ?? group.since
  const frame = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    if (active && selection.focus) frame.current?.focus({ preventScroll: true })
  }, [active, selection.focus])
  const toggle = () => selection.select(active ? '' : item.key)
  const review = () => selection.select(item.key)
  return (
    <div
      ref={frame}
      tabIndex={active ? -1 : undefined}
      data-slot="needs-you-row"
      data-kind={row.kind}
      data-required={row.required ? 'true' : undefined}
      data-active={active ? 'true' : undefined}
      className="min-w-0 border-t border-border"
    >
      <div
        className={cn(
          'flex min-w-0 flex-col md:flex-row md:items-center',
          active && 'mx-2 mt-2 rounded-lg border border-accent-strong bg-accent-strong/10 md:mx-3 md:mt-2.5',
        )}
      >
        <button
          type="button"
          aria-expanded={active}
          onClick={toggle}
          className={cn(
            'group flex min-h-tap min-w-0 flex-1 flex-col justify-center gap-1 text-start transition-colors focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring',
            active
              ? 'rounded-lg px-3 py-2.5 active:opacity-85'
              : 'px-3 py-2.5 pointer-hover:bg-muted/40 active:bg-muted/60 md:px-4',
          )}
        >
          <span
            data-slot="needs-you-headline"
            className={cn(
              'block w-full min-w-0 text-sm leading-snug font-semibold wrap-anywhere text-foreground',
              !active && 'line-clamp-2',
            )}
          >
            {headline}
          </span>
          {subPreview ? (
            <span data-slot="needs-you-preview" className="block w-full min-w-0 truncate text-xs text-muted-foreground">
              {subPreview}
            </span>
          ) : null}
          <RowMeta row={row} active={active} isQuestionPreview={isQuestionPreview} timestamp={timestamp} />
        </button>
        <RowActions item={item} active={active} onReview={review} cardProps={cardProps} />
      </div>
      {active ? <ExpandedBody item={item} cardProps={cardProps} /> : null}
    </div>
  )
}

export function DecisionList({ selection, workspace, refresh }: Controls & { workspace: boolean }) {
  const groups = new Map<NeedsYouGroup, Decision[]>()
  for (const item of selection.visible) {
    const group = groups.get(item.group)
    if (group) group.push(item)
    else groups.set(item.group, [item])
  }
  const entries = Array.from(groups.values())
  return (
    <>
      {selection.stale ? (
        <div role="status" className="flex items-center justify-between gap-2 rounded-xl border border-border p-3 text-sm">
          <span>{selection.stale.row.title} · This no longer needs you</span>
          <Button size="sm" variant="outline" onClick={() => selection.select('')}>Dismiss</Button>
        </div>
      ) : null}
      {entries.map((items, i) => {
        const first = items[0]!
        const previous = entries[i - 1]?.[0]
        const start = first.projectId !== previous?.projectId
        return (
          <section key={JSON.stringify([first.projectId, first.group.run.id])} className="min-w-0 space-y-3">
            {workspace && start ? <h2 className="text-base font-semibold wrap-anywhere">{first.projectName}</h2> : null}
            {first.group.failed && !previous?.group.failed ? <h2 className="text-sm font-semibold">Failed</h2> : null}
            <div data-slot="needs-you-group" className="min-w-0 overflow-clip rounded-xl border border-border bg-card">
              <TaskHeading item={first} count={items.length} />
              {items.map(item => <DecisionRow key={item.key} item={item} selection={selection} refresh={refresh} />)}
            </div>
          </section>
        )
      })}
    </>
  )
}
