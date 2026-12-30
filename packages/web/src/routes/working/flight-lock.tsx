import { useServerOffline } from '@/api/server-connection'
import type { ReactNode } from 'react'
import { Link } from 'react-router'
import type { ActivityProject } from '@open-mercato/cezar-api-client/contract/activity'
import { rungNeedsYou } from '@open-mercato/cezar-api-client/contract/attention'
import { runnerDisplayName, useRunners } from '@/api/runners'
import { formatFullTime } from '@/components/data-primitives'
import { ChevronRightIcon } from '@/components/design-icons'
import { SquawkCode } from '@/components/squawk-code'
import { Button } from '@/components/ui/button'
import { shortAge, withAgo } from '@/lib/format'
import { scopeTo } from '@/lib/project-router'
import { SEMANTIC_TEXT_CLASS } from '@/lib/status-semantics'
import { runTitle } from '@/lib/task-groups'
import { prNumber, taskPrUrl } from '@/lib/tasks-table'
import { openSection, type SectionKey } from '@/routes/task-thread/run-activity-dock'
import { FactHead } from '@/routes/task-thread/run-activity-row'
import { TaskStageBar } from '@/routes/task-thread/task-stage-bar'
import { tallyWorkers, workerTallyTexts } from '@/routes/task-thread/worker-roster'
import { FlightComposer } from './flight-composer'
import { waitLabel, type FlightRow } from './flight-model'
import type { FlightSelection } from './use-flight-selection'
import './flight-lock.css'

/** A row with `opens` leads to that section of the Overview tab, which shows it at every width. The
 *  sections act on the project of the page, so they do not unfold here, where the page can show
 *  another project or all of them. */
function Fact({ row, label, opens, title, children }: {
  row: FlightRow; label: string; opens?: SectionKey; title?: string | undefined; children: ReactNode
}) {
  const className = 'flex min-h-tap w-full min-w-0 items-center gap-1.5 border-t border-border py-2.5'
  const head = <FactHead label={label} value={children} />
  if (!opens) return <div className={className}><span aria-hidden className="size-3.5 shrink-0" />{head}</div>
  return <Link to={scopeTo(row.projectId, `/tasks/${encodeURIComponent(row.run.id)}/overview`)} title={title} onClick={() => openSection(row.run.id, opens)}
    className={`${className} hover:bg-muted/40 active:bg-muted focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-ring`}>
    <ChevronRightIcon aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground [:hover>&]:text-foreground" />
    {head}
  </Link>
}

const REQUESTS_SHOWN = 3

function Requests({ row, project }: { row: FlightRow; project: ActivityProject | undefined }) {
  const { id } = row.run
  const requests = project?.requests.filter(r => r.senderRunId === id || r.recipientRunId === id)
  if (!requests?.length) return null
  const more = requests.length - REQUESTS_SHOWN
  return <Fact row={row} label="Requests">
    <ul className="grid gap-1">{requests.slice(0, REQUESTS_SHOWN).map(r => {
      const text = `${r.senderRunId === id ? `To ${r.recipientTitle ?? r.recipientRunId}` : `From ${r.senderTitle ?? r.senderRunId}`}: ${r.text}`
      return <li key={r.requestId} title={text} className="line-clamp-2">{text}</li>
    })}</ul>
    {more > 0 && `+${more} more`}
  </Fact>
}

function Agent({ row }: { row: FlightRow }) {
  const runners = useRunners()
  const runner = row.live?.runner ?? row.run.runner
  if (!runner) return null
  const model = row.live?.model ?? row.run.model
  return <Fact row={row} label="Agent" opens="usage">{[runnerDisplayName(runners.data, runner), model].filter(Boolean).join(' · ')}</Fact>
}

function Outputs({ row }: { row: FlightRow }) {
  const { live, age } = row
  if (!live) return null
  const outputs = live.outputs?.slice(0, 3)
  if (!outputs?.length && !live.lastOutputAt && row.group !== 'Running') return null
  return <div className="grid gap-1 rounded-lg bg-muted p-2 font-mono">
    <p className="text-muted-foreground">Last output{age && ` · ${age}`}</p>
    {outputs?.length ? <ol>{outputs.map((line, i) => <li key={i}>{line}</li>)}</ol> :
      !live.lastOutputAt && <p>Starting</p>}
  </div>
}

function Branch({ row }: { row: FlightRow }) {
  const { run } = row
  const pr = taskPrUrl(run)
  if (!run.branch && !pr) return null
  return <Fact row={row} label="Branch">
    {run.branch && <span className="font-mono">{run.branch}</span>}
    {run.branch && pr && ' · '}
    {pr && <a className="text-accent-text hover:underline" href={pr} target="_blank" rel="noreferrer">
      {prNumber(pr) ? `PR #${prNumber(pr)}` : pr}
    </a>}
  </Fact>
}

function Facts({ row, project, now }: { row: FlightRow; now: number; project: ActivityProject | undefined }) {
  const { run, live } = row
  const start = run.startedAt ?? live?.startedAt
  const timestamp = start ?? run.createdAt
  const workers = tallyWorkers(live?.workers.map(({ status, rung }) => status === 'waiting' && rungNeedsYou(rung) ? 'needs-you' : status) ?? [])
  return <>
    <div title={formatFullTime(timestamp)}>
      <TaskStageBar stage={live?.stage} time={`${start ? 'Started' : 'Created'} ${withAgo(shortAge(timestamp, now))}`} />
    </div>
    <Outputs row={row} />
    <div data-slot="flight-facts">
      {row.group === 'Holding' && <Fact row={row} label="Waits" opens="status" title={row.state}>{waitLabel(row)}</Fact>}
      {workers.length > 0 && <Fact row={row} label="Workers" opens="workers">{workerTallyTexts(workers).join(', ')}</Fact>}
      <Requests row={row} project={project} />
      <Branch row={row} />
      <Agent row={row} />
    </div>
  </>
}

interface LockProps {
  selection: FlightSelection
  projects: readonly ActivityProject[] | undefined
  uncertain: boolean
  now: number
}

export function FlightLock({ selection, projects, uncertain, now }: LockProps) {
  const offline = useServerOffline()
  const { pin, current, select } = selection
  const row = current ?? pin
  if (!row) return null
  const { run, projectId } = row
  const project = projects?.find(p => p.projectId === projectId && p.loaded && !p.unavailable)
  const capture = () => { if (!pin) select?.(row) }
  return <section data-slot="flight-lock" aria-label="Lock" className="grid gap-2 rounded-xl border border-border bg-card p-4 text-xs wrap-anywhere"
    onPointerDownCapture={capture} onFocusCapture={capture}>
    <div className="flex items-center gap-2">
      <h2 className="shrink-0 font-semibold">Lock</h2>
      <span className="min-w-0 truncate text-muted-foreground" title={row.global?.projectName}>{row.global?.projectName}</span>
      <SquawkCode code={run.squawkCode} />
      {current && <strong className={`ms-auto shrink-0 ${SEMANTIC_TEXT_CLASS.running}`}>{offline && <span data-slot="last-known">Last known: </span>}{current.group}</strong>}
    </div>
    <h3 aria-live="polite" className="text-base font-semibold">{runTitle(run)}</h3>
    {current ? <Facts now={now} row={current} project={project} /> : <p role="status">
      {uncertain ? 'Could not confirm whether this task is still in flight.' : 'This task has left In flight.'}
    </p>}
    {current && <FlightComposer key={current.key} row={current} />}
    <Button asChild size="sm" className="justify-self-start"><Link to={scopeTo(projectId, `/tasks/${encodeURIComponent(run.id)}`)}>Open thread</Link></Button>
  </section>
}
