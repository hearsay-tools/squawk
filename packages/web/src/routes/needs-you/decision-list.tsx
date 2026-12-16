import { Link } from 'react-router'
import { DEFAULT_PULL_REQUEST_HOST } from '@open-mercato/cezar-api-client/contract/pull-request-urls'
import { Count, RelativeTime } from '@/components/data-primitives'
import { ArrowUpRightIcon, ChevronDownIcon, ChevronRightIcon } from '@/components/design-icons'
import { Pill } from '@/components/pill'
import { ReferenceChip } from '@/components/reference-chip'
import { StatusDot } from '@/components/status-dot'
import { Button } from '@/components/ui/button'
import { deriveAttention } from '@/lib/attention'
import type { NeedsYouGroup, NeedsYouRow } from '@/lib/needs-you-model'
import { scopeTo } from '@/lib/project-router'
import { runTitle } from '@/lib/task-groups'
import { cn } from '@/lib/utils'
import { CardDecision, CardQuickAction } from './card-decision'
import type { useSelection } from './use-selection'
import { PeekSession, PermissionDecisionRow } from './session'
import { StateDecision } from './state-decision'

export interface Decision {
  key: string
  projectId: string
  projectName: string
  group: NeedsYouGroup
  row: NeedsYouRow
}

type Selection = ReturnType<typeof useSelection<Decision>>
type Controls = { selection: Selection; refresh: () => void }

export function kindLabel(kind: string) {
  if (kind === 'merge_pr') return 'Merge PR'
  return kind.charAt(0).toUpperCase() + kind.slice(1).replaceAll('_', ' ')
}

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
      <h3 className="min-w-0 flex-1 truncate text-xs font-semibold text-foreground md:text-sm" title={title}>{title}</h3>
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

function RowActions({ item, active, cardProps }: {
  item: Decision
  active: boolean
  cardProps: { projectId: string; runId: string; onResolved: () => void; onStale: () => void }
}) {
  const { projectId, group, row } = item
  const pr = row.card?.pr
  const quickCard = !active && row.card && isQuickActionKind(row.card.kind) ? row.card : undefined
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
      {quickCard ? <CardQuickAction {...cardProps} cardId={quickCard.id} /> : null}
    </div>
  )
}

function ExpandedBody({ item, cardProps }: {
  item: Decision
  cardProps: { projectId: string; runId: string; onResolved: () => void; onStale: () => void }
}) {
  const { projectId, group, row } = item
  return (
    <div className={cn('min-w-0 pe-3 pb-4 md:pe-4', row.required ? 'ps-3.5 md:ps-4' : 'ps-3 md:ps-4')}>
      {row.card || row.kind === 'question' ? <CardDecision {...cardProps} cardId={row.card?.id} />
        : row.kind === 'permission' ? <PermissionDecisionRow {...cardProps} />
        : <StateDecision {...cardProps} row={row} />}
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
      {row.required ? (
        <Pill className="bg-inbox-count px-2 py-0.5 text-inbox-count-foreground">Required</Pill>
      ) : null}
      <Pill className="px-2 py-0.5">{kindLabel(row.kind)}</Pill>
      {isQuestionPreview ? (
        <span data-slot="needs-you-question-tag" className="min-w-0 truncate font-medium text-muted-foreground">{row.title}</span>
      ) : null}
      <span className="ms-auto flex shrink-0 items-center gap-1.5">
        <RelativeTime iso={timestamp} ago className="text-xs text-muted-foreground" />
        <Chevron aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground transition-colors group-hover:text-foreground" />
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
  const toggle = () => selection.select(active ? '' : item.key)
  return (
    <div
      data-slot="needs-you-row"
      data-kind={row.kind}
      data-required={row.required ? 'true' : undefined}
      className={cn(
        'relative min-w-0 border-t border-border',
        row.required && 'before:pointer-events-none before:absolute before:inset-y-0 before:start-0 before:w-[3px] before:bg-pending',
      )}
    >
      <div className="flex min-w-0 flex-col md:flex-row md:items-center">
        <button
          type="button"
          aria-expanded={active}
          onClick={toggle}
          className={cn(
            'group flex min-h-tap min-w-0 flex-1 flex-col justify-center gap-1.5 py-2.5 pe-3 text-start transition-colors pointer-hover:bg-muted/40 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring active:bg-muted/60 md:pe-4',
            row.required ? 'ps-3.5 md:ps-4' : 'ps-3 md:ps-4',
          )}
        >
          <RowMeta row={row} active={active} isQuestionPreview={isQuestionPreview} timestamp={timestamp} />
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
        </button>
        <RowActions item={item} active={active} cardProps={cardProps} />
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
            {first.group.failed && (start || !previous?.group.failed) ? <h2 className="text-sm font-semibold">Failed</h2> : null}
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
