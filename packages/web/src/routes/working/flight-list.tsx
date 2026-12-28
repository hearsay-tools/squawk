import type { MouseEvent } from 'react'
import { Link } from 'react-router'
import { openCardCountOf } from '@open-mercato/cezar-api-client/contract/cards'
import { taskStageSchema, type TaskStage } from '@open-mercato/cezar-api-client/contract/run-status'
import { StatusDot } from '@/components/status-dot'
import { hostTaskHref } from '@/lib/host-context'
import { runningWatchingPrNumber, watchingPrLabel } from '@/lib/pr-watch-display'
import { scopeTo } from '@/lib/project-router'
import { runStatusPresentation } from '@/lib/status-semantics'
import { runTitle } from '@/lib/task-groups'
import { FLIGHT_GROUPS, flightRows, type Flight, type FlightRow } from './flight-model'
import { useServerNow } from './use-server-now'
import './flight-list.css'

const STAGES = taskStageSchema.options
const LABEL: Record<TaskStage, string> = { plan: 'Plan', build: 'Build', verify: 'Verify', deliver: 'Deliver' }

function Stage({ stage, holding }: { stage: TaskStage | undefined; holding: boolean }) {
  const marker = holding ? 'border border-status-running' : 'bg-status-running'
  const current = stage ? STAGES.indexOf(stage) : -1
  return (
    <span data-slot="flight-stage" className="flex items-center gap-2 whitespace-nowrap text-xs text-muted-foreground">
      <span className="flight-bar" aria-hidden="true">
        {STAGES.map((name, index) => <span key={name} className={index === current ? marker : index < current ? 'bg-soft-foreground' : 'bg-border'} />)}
      </span>
      {stage ? LABEL[stage] : 'No stage'}
    </span>
  )
}

/** Leave native link behavior (including middle-click), actions and dragging text alone. */
function openThread(event: MouseEvent<HTMLLIElement>) {
  if (event.defaultPrevented || event.button || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return
  if (event.target instanceof Element && event.target.closest('a,button')) return
  if (window.getSelection()?.isCollapsed === false) return
  event.currentTarget.querySelector<HTMLAnchorElement>('[data-slot="flight-title"]')?.click()
}

function Title({ row }: { row: FlightRow }) {
  const { run, projectId, global } = row
  const title = runTitle(run)
  const props = { 'data-slot': 'flight-title', className: 'min-w-0 truncate font-semibold hover:underline', title }
  if (global?.hostId) return <a {...props} href={hostTaskHref(global.hostId, projectId, run.id)}>{title}</a>
  const actions = openCardCountOf(run)
  const watch = runningWatchingPrNumber(run)
  return (
    <>
      <Link {...props} to={scopeTo(projectId, `/tasks/${encodeURIComponent(run.id)}`)}>{title}</Link>
      {watch !== undefined && <span data-slot="watching-pr-pill" className="max-w-[40%] truncate text-xs text-muted-foreground">{watchingPrLabel(watch)}</span>}
      {actions > 0 && (
        <Link data-slot="flight-actions" to={scopeTo(global ? null : projectId, '/needs-you')} className="shrink-0 text-xs text-accent-text hover:underline">
          {actions} {actions === 1 ? 'action' : 'actions'}
        </Link>
      )}
    </>
  )
}

function stateOf(row: FlightRow) {
  if (row.run.status === 'done' || row.run.status === 'cancelled') return 'Waiting for workers'
  return runStatusPresentation(row.run).label
}

function Row({ row, dense }: { row: FlightRow; dense: boolean }) {
  const { global, live, line, age, bold } = row
  const state = stateOf(row)
  const remote = global?.hostId
  const project = remote ? `${global.hostLabel ?? remote} · ${global.projectName}` : global?.projectName
  const detail = [project, line].filter(Boolean).join(' · ')
  const last = !live || remote ? state : dense && row.group === 'Holding' ? line.replace(/^Waiting for /, '') : age
  return (
    <li data-slot="flight-row" data-run-id={row.run.id} onClick={openThread} className="flight-grid cursor-pointer border-b border-border hover:bg-muted focus-within:bg-muted">
      <StatusDot role="img" aria-label={state} tone="running" shape={row.run.status === 'running' ? 'filled' : 'ring'} />
      <div className="min-w-0">
        <div className="flex items-baseline gap-2 text-sm">
          {dense && project && <span className="max-w-[35%] truncate font-mono text-xs text-muted-foreground" title={project}>{project}</span>}
          <Title row={row} />
        </div>
        {!dense && detail && <div data-slot="flight-detail" className="truncate font-mono text-xs text-muted-foreground" title={detail}>{detail}</div>}
      </div>
      {live && !remote && <Stage stage={live.stage} holding={row.group === 'Holding'} />}
      <span data-slot="flight-last" className="truncate text-right font-mono text-xs tabular-nums text-muted-foreground" title={last}>
        {bold && last === age ? <strong className="text-foreground">{last}</strong> : last}
      </span>
    </li>
  )
}

function Group({ rows, group, dense }: { rows: FlightRow[]; group: FlightRow['group']; dense: boolean }) {
  if (!rows.length) return null
  const hasLive = rows.some(row => row.live)
  const waits = dense && group === 'Holding'
  return (
    <section data-slot="flight-group" data-waits={waits}>
      <div className="flight-grid border-b border-border font-mono text-xs font-semibold uppercase tracking-wider text-muted-foreground">
        <h2 className="col-span-2 flex min-w-0 items-center gap-2 text-foreground">
          {group !== 'On other hosts' && <StatusDot aria-hidden="true" tone="running" shape={group === 'Running' ? 'filled' : 'ring'} />}
          <span className="truncate">{group} · {rows.length}</span>
        </h2>
        {hasLive && <span aria-hidden="true">Stage</span>}
        <span className="col-start-4 whitespace-nowrap text-right" aria-hidden="true">{!hasLive ? 'State' : waits ? 'Waits for' : <><span className="flight-last-prefix">Last </span>output</>}</span>
      </div>
      <ul>{rows.map(row => <Row key={row.key} row={row} dense={dense} />)}</ul>
    </section>
  )
}

interface FlightListProps {
  flights: readonly Flight[]
  total: number
  generatedAt: string | undefined
  receivedAt: number
}

export function FlightList({ flights, total, generatedAt, receivedAt }: FlightListProps) {
  const now = useServerNow(generatedAt, receivedAt, flights)
  const rows = flightRows(flights, now)
  const dense = total > 12
  return (
    <div data-slot="flight-list" data-dense={dense} className="min-w-0 space-y-5">
      {FLIGHT_GROUPS.map(group => <Group key={group} rows={rows.filter(row => row.group === group)} group={group} dense={dense} />)}
    </div>
  )
}
