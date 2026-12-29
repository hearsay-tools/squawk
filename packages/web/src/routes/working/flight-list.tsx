import type { MouseEvent } from 'react'
import { Link } from 'react-router'
import { openCardCountOf } from '@open-mercato/cezar-api-client/contract/cards'
import { taskStageSchema, type TaskStage } from '@open-mercato/cezar-api-client/contract/run-status'
import { StatusDot } from '@/components/status-dot'
import { hostTaskHref } from '@/lib/host-context'
import { runningWatchingPrNumber, watchingPrLabel } from '@/lib/pr-watch-display'
import { scopeTo } from '@/lib/project-router'
import { runTitle } from '@/lib/task-groups'
import { FLIGHT_GROUPS, type FlightRow } from './flight-model'
import type { FlightSelection } from './use-flight-selection'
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
function activateRow(event: MouseEvent<HTMLLIElement>, row: FlightRow, selection?: FlightSelection) {
  if (event.defaultPrevented || event.button || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return
  if (event.target instanceof Element && event.target.closest('a,button')) return
  if (window.getSelection()?.isCollapsed === false) return
  if (!row.global?.hostId && selection?.select) {
    event.currentTarget.focus({ preventScroll: true })
    selection.select(row)
    return
  }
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

interface Interactive { selection?: FlightSelection | undefined }

function rowEvents(row: FlightRow, selection?: FlightSelection) {
  const local = !row.global?.hostId
  return {
    'data-flight-key': local ? row.key : undefined,
    tabIndex: local ? -1 : undefined,
    'aria-current': selection?.selectedKey === row.key ? true : undefined,
    'data-highlighted': selection?.hover === row.key,
    onClick: (event: MouseEvent<HTMLLIElement>) => activateRow(event, row, selection),
    onMouseEnter: () => selection?.setHover(local ? row.key : null),
    onMouseLeave: () => selection?.setHover(null),
  }
}

function Row({ row, dense, selection }: Interactive & { row: FlightRow; dense: boolean }) {
  const { global, live, line, age, bold, state } = row
  const remote = global?.hostId
  const project = remote ? `${global.hostLabel ?? remote} · ${global.projectName}` : global?.projectName
  const detail = [project, line].filter(Boolean).join(' · ')
  const last = dense && row.group === 'Holding' ? state.replace(/^Waiting for /, '') : !live || remote ? state : age
  return (
    <li data-slot="flight-row" data-run-id={row.run.id} {...rowEvents(row, selection)}
      className="flight-grid cursor-pointer border-b border-border hover:bg-muted focus-within:bg-muted data-[highlighted=true]:bg-muted aria-[current=true]:bg-accent/15 aria-[current=true]:inset-ring-1 aria-[current=true]:inset-ring-accent-strong focus-visible:outline-2 focus-visible:outline-ring">
      <StatusDot role="img" aria-label={state} tone="running" shape={row.run.status === 'running' ? 'filled' : 'ring'} />
      <div className="min-w-0">
        <div className="flex items-baseline gap-2 text-sm">
          {dense && project && <span data-slot="flight-project" className="shrink-0 truncate font-mono text-xs text-muted-foreground" title={project}>{project}</span>}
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

function Group({ rows, group, dense, selection }: Interactive & { rows: FlightRow[]; group: FlightRow['group']; dense: boolean }) {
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
      <ul>{rows.map(row => <Row selection={selection} key={row.key} row={row} dense={dense} />)}</ul>
    </section>
  )
}

export function FlightList({ rows, total, selection }: Interactive & { rows: FlightRow[]; total: number }) {
  const dense = total > 12
  return (
    <div ref={selection?.list} onKeyDown={selection?.onKeyDown} data-slot="flight-list" data-dense={dense} className="min-w-0 space-y-5">
      {FLIGHT_GROUPS.map(group => <Group selection={selection} key={group} rows={rows.filter(row => row.group === group)} group={group} dense={dense} />)}
    </div>
  )
}
