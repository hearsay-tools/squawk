import { CodedTitle } from '@/components/squawk-code'
import { Link } from 'react-router'
import { DEFAULT_PULL_REQUEST_HOST } from '@open-mercato/cezar-api-client/contract/pull-request-urls'
import { RelativeTime } from '@/components/data-primitives'
import { ChevronDownIcon, ChevronRightIcon } from '@/components/design-icons'
import { Pill } from '@/components/pill'
import { ReferenceChip } from '@/components/reference-chip'
import { StatusDot } from '@/components/status-dot'
import { Button } from '@/components/ui/button'
import { deriveAttention } from '@/lib/attention'
import type { NeedsYouGroup, NeedsYouRow } from '@/lib/needs-you-model'
import { scopeTo } from '@/lib/project-router'
import { runTitle } from '@/lib/task-groups'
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

function TaskHeading({ item }: { item: Decision }) {
  const { projectId, group: { run, since } } = item
  const state = deriveAttention(run)
  return (
    <header className="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2 text-xs text-muted-foreground md:px-4">
      <span className="inline-flex items-center gap-1.5 first-letter:uppercase">
        <StatusDot tone={state.tone} shape={state.shape} pulse={state.pulse} />{state.label}
      </span>
      <h3 className="order-last w-full text-sm font-semibold wrap-anywhere text-foreground md:order-none md:w-auto md:flex-1"><CodedTitle code={run.squawkCode} title={runTitle(run)} /></h3>
      <RelativeTime iso={since} ago className="ml-auto" />
      <Button asChild size="sm" variant="ghost"><Link to={scopeTo(projectId, `/tasks/${encodeURIComponent(run.id)}`)}>Open task</Link></Button>
    </header>
  )
}

function DecisionRow({ item, selection, refresh }: Controls & { item: Decision }) {
  const { projectId, group, row } = item
  const active = selection.open?.key === item.key
  const Chevron = active ? ChevronDownIcon : ChevronRightIcon
  // A permission row can represent a new request without ever leaving the summary.
  const recurring = !row.card && row.kind === 'permission'
  const props = {
    projectId, runId: group.run.id,
    onResolved: () => { selection.resolve(item.key, recurring); refresh() },
    onStale: () => { if (active) selection.expire(item, recurring); refresh() },
  }
  const pr = row.card?.pr
  const open = () => selection.select(item.key)
  return (
    <div data-slot="needs-you-row" data-kind={row.kind} className="min-w-0 border-t border-border">
      <div className="flex flex-wrap items-center gap-2 px-3 py-1 md:px-4">
        <Button size="block" variant="ghost" aria-expanded={active} onClick={active ? () => selection.select('') : open}
          className="min-w-0 flex-1 basis-36 px-0 text-foreground">
          <Chevron aria-hidden="true" className="shrink-0 text-muted-foreground" />
          <span className="text-left wrap-anywhere">{row.title}</span>
        </Button>
        <Pill>{kindLabel(row.kind)}</Pill>
        {pr ? <ReferenceChip projectId={projectId} taskTitle={runTitle(group.run)} reference={{ kind: 'PR', number: pr.number,
          url: `https://${pr.host ?? DEFAULT_PULL_REQUEST_HOST}/${pr.owner}/${pr.repo}/pull/${pr.number}` }} /> : null}
        {row.card ? <RelativeTime iso={row.card.createdAt} ago className="text-xs text-muted-foreground" /> : null}
        {!active && row.card ? <CardQuickAction {...props} cardId={row.card.id} onOpen={open} /> : null}
      </div>
      {active ? (
        <div className="min-w-0 px-3 pb-4 md:px-4">
          {row.card || row.kind === 'question' ? <CardDecision {...props} cardId={row.card?.id} />
            : row.kind === 'permission' ? <PermissionDecisionRow {...props} />
            : <StateDecision {...props} row={row} />}
          <div className="mt-3"><PeekSession projectId={projectId} runId={group.run.id} /></div>
        </div>
      ) : null}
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
            <div data-slot="needs-you-group" className="min-w-0 rounded-xl border border-border bg-card">
              <TaskHeading item={first} />
              {items.map(item => <DecisionRow key={item.key} item={item} selection={selection} refresh={refresh} />)}
            </div>
          </section>
        )
      })}
    </>
  )
}
