import type { MouseEvent } from 'react'
import { attentionCardsOf } from '@open-mercato/cezar-api-client/contract/cards'
import type { TaskStage } from '@open-mercato/cezar-api-client/contract/run-status'
import { SquawkCode } from '@/components/squawk-code'
import { StatusDot } from '@/components/status-dot'
import { hostTaskHref } from '@/lib/host-context'
import { runningWatchingPrNumber, watchingPrLabel } from '@/lib/pr-watch-display'
import { TASK_STAGES } from '@/lib/task-stages'
import { Link, scopeTo } from '@/lib/project-router'
import { runTitle } from '@/lib/task-groups'
import { FLIGHT_GROUPS, stageName, waitLabel, type FlightRow } from './flight-model'
import type { FlightSelection } from './use-flight-selection'
import './flight-list.css'

function Stage({ stage, holding }: { stage: TaskStage | undefined; holding: boolean }) {
  const marker = holding ? 'border border-status-running' : 'bg-status-running'
  const current = TASK_STAGES.findIndex(item => item.stage === stage)
  return (
    <span data-slot="flight-stage" className="flex items-center gap-2 whitespace-nowrap text-xs text-muted-foreground">
      <span className="flight-bar" aria-hidden="true">
        {TASK_STAGES.map(({ stage: name }, index) => <span key={name} className={index === current ? marker : index < current ? 'bg-soft-foreground' : 'bg-border'} />)}
      </span>
      {stageName(stage)}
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
    event.currentTarget.scrollIntoView?.({ block: 'nearest' })
    selection.select(row)
    return
  }
  event.currentTarget.querySelector<HTMLAnchorElement>('[data-slot="flight-title"]')?.click()
}

function Title({ row }: { row: FlightRow }) {
  const { run, projectId, global } = row
  const title = runTitle(run)
  const props = { 'data-slot': 'flight-title', className: 'min-w-0 truncate font-semibold hover:underline', title }
  if (global?.hostStale) return <span data-slot="flight-title" className="min-w-0 truncate font-semibold" title={title}>{title}</span>
  if (global?.hostId) return <a {...props} href={hostTaskHref(global.hostId, projectId, run.id)}>{title}</a>
  const actions = attentionCardsOf(run).length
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
  if (row.global?.hostStale) return { 'aria-disabled': true }
  const local = !row.global?.hostId
  return {
    'data-flight-key': local ? row.key : undefined,
    tabIndex: local ? -1 : undefined,
    'aria-current': selection?.selectedKey === row.key ? true : undefined,
    'data-highlighted': selection?.hover === row.key,
    onClick: (event: MouseEvent<HTMLLIElement>) => activateRow(event, row, selection),
    onMouseEnter: () => selection?.setHover(row.key),
    onMouseLeave: () => selection?.setHover(null),
  }
}

function Detail({ row, project }: { row: FlightRow; project: string | undefined }) {
  const holding = row.group === 'Holding'
  const output = holding ? row.live?.outputs?.[0] : row.line
  const detail = [project, output].filter(Boolean).join(' · ')
  if (!detail) return null
  return (
    <div data-slot="flight-detail" className="flex font-mono text-xs text-muted-foreground" title={detail}>
      <span className="truncate">{detail}</span>
      {holding && output && row.age && <span data-slot="flight-age" className="shrink-0 whitespace-pre"> · {row.age}</span>}
    </div>
  )
}

function Last({ row }: { row: FlightRow }) {
  const { age, bold, state } = row
  const running = row.live && row.group === 'Running'
  const last = running ? age : row.live && row.group === 'Holding' ? waitLabel(row) : state
  return (
    <span data-slot="flight-last" className="truncate text-end font-mono text-xs tabular-nums text-muted-foreground" title={running ? age : state}>
      {last.startsWith('Timer · ') ? <>Timer <span className="flight-last-prefix">· </span>{last.slice(8)}</> :
        running && bold ? <strong className="text-foreground">{last}</strong> : last}
    </span>
  )
}

function Row({ row, dense, selection }: Interactive & { row: FlightRow; dense: boolean }) {
  const { global, live, state } = row
  const remote = global?.hostId
  const project = remote ? `${global.hostLabel ?? remote} · ${global.projectName}` : global?.projectName
  return (
    <li data-slot="flight-row" data-run-id={row.run.id} data-host-id={remote} {...rowEvents(row, selection)}
      className="flight-grid aria-disabled:cursor-default cursor-pointer border-b border-border hover:bg-muted focus-within:bg-muted data-[highlighted=true]:bg-muted focus-visible:-outline-offset-2 focus-visible:outline-2 focus-visible:outline-ring">
      <StatusDot role="img" aria-label={state} tone="running" shape={row.run.status === 'running' ? 'filled' : 'ring'} />
      <SquawkCode code={row.run.squawkCode} tone="running" className="flight-code" />
      <div className="flight-name flex min-w-0 items-baseline gap-2 text-sm">
        {dense && project && <span data-slot="flight-project" className="shrink-0 truncate font-mono text-xs text-muted-foreground" title={project}>{project}</span>}
        <Title row={row} />
      </div>
      {!dense && <Detail row={row} project={project} />}
      {live && <Stage stage={live.stage} holding={row.group === 'Holding'} />}
      <Last row={row} />
    </li>
  )
}

function Group({ rows, group, dense, selection }: Interactive & { rows: FlightRow[]; group: FlightRow['group']; dense: boolean }) {
  if (!rows.length) return null
  const hasLive = rows.some(row => row.live)
  const waits = hasLive && group === 'Holding'
  return (
    <section data-slot="flight-group">
      <div className="flight-grid border-b border-border font-mono text-xs font-semibold uppercase tracking-wider text-muted-foreground">
        {group !== 'Last known' && <StatusDot aria-hidden="true" tone="running" shape={group === 'Running' ? 'filled' : 'ring'} />}
        <span className="flight-code" aria-hidden="true">Squawk</span>
        <h2 className="flight-name truncate text-foreground">{group} · {rows.length}</h2>
        {hasLive && <span className="col-start-4" aria-hidden="true">Stage</span>}
        <span className="col-start-5 whitespace-nowrap text-right" aria-hidden="true">{!hasLive ? 'State' : waits ? 'Waits for' : <><span className="flight-last-prefix">Last </span>output</>}</span>
      </div>
      <ul>{rows.map(row => <Row selection={selection} key={row.key} row={row} dense={dense} />)}</ul>
    </section>
  )
}

export function FlightList({ rows, total, selection }: Interactive & { rows: FlightRow[]; total: number }) {
  const dense = total > 12
  return (
    <div data-slot="flight-list" data-dense={dense} className="min-w-0 space-y-5">
      {FLIGHT_GROUPS.map(group => <Group selection={selection} key={group} rows={rows.filter(row => row.group === group)} group={group} dense={dense} />)}
    </div>
  )
}
