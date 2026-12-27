import { DecisionFrame } from '@/components/decision-frame'
import { Button } from '@/components/ui/button'
import { stateVersion } from '@/lib/decision-drafts'
import type { NeedsYouGroup, NeedsYouRow } from '@/lib/needs-you-model'
import { cardKindLabel } from '@/lib/supervisor-cards'
import { runTitle } from '@/lib/task-groups'
import { ClosedDecision } from './closed-decision'
import { CardDecision } from './card-decision'
import type { useSelection } from './use-selection'
import { PermissionDecisionRow } from './session'
import { StateDecision } from './state-decision'

export interface Decision {
  /** Section membership, not the appearance of an individual row. */
  failed: boolean
  since: string | undefined
  key: string
  projectId: string
  projectName: string
  group: NeedsYouGroup
  row: NeedsYouRow
}

type Selection = ReturnType<typeof useSelection<Decision>>
type Controls = { selection: Selection; refresh: () => void }

function ExpandedBody({ item, cardProps, selection }: {
  selection: Selection
  item: Decision
  cardProps: { projectId: string; runId: string; onResolved: () => void; onStale: () => void }
}) {
  const { group, row } = item
  return (
    <div className="min-w-0">
      {row.card || row.kind === 'question' ? <CardDecision {...cardProps} cardId={row.card?.id} />
        : row.kind === 'permission' ? <PermissionDecisionRow {...cardProps} />
        : <StateDecision {...cardProps} setDetailStale={selection.setDetailStale} dismiss={() => selection.select('')} row={row} version={stateVersion(group.run, row.kind)} />}
    </div>
  )
}

function DecisionRow({ item, selection, refresh, workspace }: Controls & { item: Decision; workspace: boolean }) {
  const { projectId, group, row } = item
  const active = selection.open?.key === item.key
  // A permission row can represent a new request without ever leaving the summary.
  const recurring = !row.card && row.kind === 'permission'
  const cardProps = {
    projectId, runId: group.run.id,
    onResolved: () => { selection.resolve(item.key, recurring); refresh() },
    onStale: () => { if (active) selection.expire(item, recurring); refresh() },
  }
  return (
    <div data-slot="needs-you-row" data-kind={row.kind} data-active={active || undefined} data-required={row.required || undefined}>
      {active ? (
      <DecisionFrame task={runTitle(group.run)} title={row.kind === 'permission' ? undefined : row.title} kind={cardKindLabel(row.kind)} since={item.since}
        runId={group.run.id} blocking={row.required} position={selection.position + 1} count={selection.decisions.length}
        tower={{ projectId, focus: selection.focus, failed: row.kind === 'failed', project: workspace ? item.projectName : undefined }}>
        {row.kind === 'review_threads' ? <p className="text-sm text-muted-foreground">{row.card?.preview}</p> : null}
        <ExpandedBody selection={selection} item={item} cardProps={cardProps} />
      </DecisionFrame>
      ) : <ClosedDecision item={item} workspace={workspace} open={() => selection.select(item.key)} cardProps={cardProps} />}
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
        return (
          <section key={JSON.stringify([first.projectId, first.group.run.id])} className="min-w-0 space-y-3">
            {first.group.failed && !previous?.group.failed ? <h2 className="text-sm font-semibold">Failed</h2> : null}
            <div data-slot="needs-you-group" data-run-id={first.group.run.id} className="min-w-0 space-y-3">
              {items.map(item => <DecisionRow key={item.key} item={item} selection={selection} refresh={refresh} workspace={workspace} />)}
            </div>
          </section>
        )
      })}
      {selection.decisions.length ? <p className="hidden text-xs text-muted-foreground md:block">
        J / K next or previous decision · ↑ / ↓ move in an answer list · Enter choose
      </p> : null}
    </>
  )
}
