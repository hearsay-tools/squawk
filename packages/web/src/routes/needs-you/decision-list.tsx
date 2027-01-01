import type { ReactNode } from 'react'
import { BesideProjectScope } from '@/api/project-scope-context'
import { hostScopedKey } from '@/api/query-keys'
import { stateVersion } from '@/lib/decision-drafts'
import { DecisionFrame } from '@/components/decision-frame'
import { Button } from '@/components/ui/button'
import type { NeedsYouGroup } from '@/lib/needs-you-model'
import { cardKindLabel } from '@/lib/supervisor-cards'
import { runTitle } from '@/lib/task-groups'
import type { TowerHost } from '@/lib/tower-hosts'
import { ClosedDecision } from './closed-decision'
import { CardDecision } from './card-decision'
import type { useSelection } from './use-selection'
import { PermissionDecisionRow } from './session'
import { StateDecision } from './state-decision'
import { isCounted, type Decision } from './tower-decisions'
import { AwayDecision } from './tower-host-parts'

type Selection = ReturnType<typeof useSelection<Decision>>
type Controls = { selection: Selection; refresh: () => void }

function ExpandedBody({ item, cardProps, selection }: {
  selection: Selection
  item: Decision
  cardProps: { projectId: string; runId: string; onResolved: () => void; onStale: () => void }
}) {
  const { row } = item
  // No form: the host cannot take an answer, and a read of it would fail.
  if (item.host?.phase === 'away') return <AwayDecision host={item.host} preview={row.card?.preview} />
  return (
    <div className="min-w-0">
      {row.card || row.kind === 'question' ? <CardDecision {...cardProps} cardId={row.card?.id} rowVersion={row.card ? row.card.updatedAt : item.group.run.humanWaitSince} />
        : row.kind === 'permission' ? <PermissionDecisionRow {...cardProps} />
        : <StateDecision {...cardProps} setDetailStale={selection.setDetailStale} dismiss={() => selection.select('')} projectName={item.projectName} row={row} version={stateVersion(item.group.run, row.kind)} />}
    </div>
  )
}

/**
 * Everything drawn in here reads from, writes to and links to the host of the decision. A decision of
 * the active host stands in the page's own scope, as always.
 */
function DecisionHost({ host, projectId, children }: Pick<Decision, 'host' | 'projectId'> & { children: ReactNode }) {
  return host === undefined ? children : <BesideProjectScope hostId={host.id} projectId={projectId}>{children}</BesideProjectScope>
}

function DecisionRow({ item, selection, refresh, workspace }: Controls & { item: Decision; workspace: boolean }) {
  const { projectId, group, row } = item
  const active = selection.open?.key === item.key
  // A permission row can represent a new request without ever leaving the summary.
  const counted = selection.visible.filter(isCounted)
  const recurring = !row.card && row.kind === 'permission'
  const cardProps = {
    projectId, runId: group.run.id,
    onResolved: () => { selection.resolve(item.key, recurring); refresh() },
    onStale: () => { if (active) selection.expire(item, recurring); refresh() },
  }
  return (
    <div data-slot="needs-you-row" data-kind={row.kind} data-active={active || undefined} data-required={row.required || undefined}>
      <DecisionHost host={item.host} projectId={projectId}>{active ? (
      <DecisionFrame task={runTitle(group.run)} title={row.kind === 'permission' ? undefined : row.title} kind={cardKindLabel(row.kind)} since={item.since}
        runId={group.run.id} blocking={row.required} position={counted.indexOf(item) + 1} count={counted.length}
        tower={{ projectId, code: group.run.squawkCode, focus: selection.focus !== undefined, failed: row.kind === 'failed', project: workspace ? item.projectName : undefined, host: item.host }}>
        {row.kind === 'review_threads' ? <p className="text-sm text-muted-foreground">{row.card?.preview}</p> : null}
        <ExpandedBody selection={selection} item={item} cardProps={cardProps} />
      </DecisionFrame>
      ) : <ClosedDecision item={item} workspace={workspace} open={() => selection.select(item.key)} cardProps={cardProps} />}</DecisionHost>
    </div>
  )
}

/** Only a live host can say that its decision ended. The rows of another one can just be gone. */
function staleReason({ host }: Decision, hosts: readonly TowerHost[]): string {
  const now = host && hosts.find(({ id }) => id === host.id)
  return host && now && now.phase !== 'live' ? `${host.label} has not confirmed this decision` : 'This no longer needs you'
}

export function DecisionList({ selection, workspace, hosts = [], refresh }: Controls & { workspace: boolean; hosts?: readonly TowerHost[] }) {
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
          <span>{selection.stale.row.title} · {staleReason(selection.stale, hosts)}</span>
          <Button size="sm" variant="outline" onClick={() => selection.select('')}>Dismiss</Button>
        </div>
      ) : null}
      {entries.map((items) => {
        const first = items[0]!
        return (
          <section key={JSON.stringify(hostScopedKey(first.host?.id, [first.projectId, first.group.run.id]))} className="min-w-0 space-y-3">
            <div data-slot="needs-you-group" data-run-id={first.group.run.id} className="min-w-0 space-y-3">
              {items.map(item => <DecisionRow key={item.key} item={item} selection={selection} refresh={refresh} workspace={workspace} />)}
            </div>
          </section>
        )
      })}
      {selection.visible.length ? <p className="hidden text-xs text-muted-foreground md:block">
        J / K next or previous decision · ↑ / ↓ move in an answer list · Enter choose
      </p> : null}
    </>
  )
}
