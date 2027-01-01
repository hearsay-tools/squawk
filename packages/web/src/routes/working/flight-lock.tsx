import { RunnerModelLabel } from '@/components/runner-icon'
import { removedRunnerLabel } from '@open-mercato/cezar-api-client/contract/runner'
import { useServerOffline } from '@/api/server-connection'
import type { ReactNode } from 'react'
import { XIcon } from 'lucide-react'
import { Link } from 'react-router'
import type { ActivityProject } from '@open-mercato/cezar-api-client/contract/activity'
import { rungNeedsYou } from '@open-mercato/cezar-api-client/contract/attention'
import { runnerDisplayName, runnerEntry, useRunners } from '@/api/runners'
import { formatFullTime } from '@/components/data-primitives'
import { CodedHeading } from '@/components/coded-lines'
import { Button } from '@/components/ui/button'
import { shortAge, withAgo } from '@/lib/format'
import { scopeTo } from '@/lib/project-router'
import { SEMANTIC_TEXT_CLASS } from '@/lib/status-semantics'
import { runTitle } from '@/lib/task-groups'
import { prNumber, taskPrUrl } from '@/lib/tasks-table'
import { hasWaitRows } from '@/routes/task-thread/activity-waits'
import { FactHead } from '@/routes/task-thread/run-activity-row'
import { hasWorkerWaitDetails } from '@/routes/task-thread/run-relationships'
import { TaskStageBar } from '@/routes/task-thread/task-stage-bar'
import { tallyWorkers, workerTallyTexts } from '@/routes/task-thread/worker-roster'
import { FlightDetail } from './flight-composer'
import { waitLabel, type FlightRow } from './flight-model'
import type { FlightSelection } from './use-flight-selection'
import './flight-lock.css'

/** A fact with nothing to unfold: the list knows only this much. */
function Fact({ label, title, children }: { label: string; title?: string | undefined; children: ReactNode }) {
  return <div title={title} className="flex min-h-tap w-full min-w-0 items-center gap-1.5 border-t border-border py-2.5 first:border-t-0">
    <span aria-hidden className="size-3.5 shrink-0" />
    <FactHead label={label} value={children} />
  </div>
}

const REQUESTS_SHOWN = 3

function Requests({ row, project }: { row: FlightRow; project: ActivityProject | undefined }) {
  const { id } = row.run
  const requests = project?.requests.filter(r => r.senderRunId === id || r.recipientRunId === id)
  if (!requests?.length) return null
  const more = requests.length - REQUESTS_SHOWN
  return <Fact label="Requests">
    <ul className="grid gap-1">{requests.slice(0, REQUESTS_SHOWN).map(r => {
      const text = `${r.senderRunId === id ? `To ${r.recipientTitle ?? r.recipientRunId}` : `From ${r.senderTitle ?? r.senderRunId}`}: ${r.text}`
      return <li key={r.requestId} title={text} className="line-clamp-2">{text}</li>
    })}</ul>
    {more > 0 && `+${more} more`}
  </Fact>
}

function Agent({ row }: { row: FlightRow }) {
  const runners = useRunners(row.global?.hostId)
  const runner = row.live?.runner ?? row.run.runner
  if (!runner) return null
  const model = row.live?.model ?? row.run.model
  if (row.run.removedRunner) return <Fact label="Agent">{removedRunnerLabel(row.run.removedRunner)}{model && ` · ${model}`}</Fact>
  return <Fact label="Agent"><RunnerModelLabel runner={runnerDisplayName(runners.data, runner)} logo={runnerEntry(runners.data, runner)?.logo} model={model} /></Fact>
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
  return <Fact label="Branch">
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
  const waits = row.group === 'Holding' && <Fact label="Waits" title={row.state}>{waitLabel(row)}</Fact>
  const workers = tallyWorkers(live?.workers.map(({ status, rung }) => status === 'waiting' && rungNeedsYou(rung) ? 'needs-you' : status) ?? [])
  return <>
    <div title={formatFullTime(timestamp)}>
      <TaskStageBar stage={live?.stage} time={`${start ? 'Started' : 'Created'} ${withAgo(shortAge(timestamp, now))}`} />
    </div>
    <Outputs row={row} />
    <FlightDetail key={row.key} row={row} facts={loaded => <div data-slot="flight-facts">
      <Requests row={row} project={project} />
      {loaded ? <>
        {/* A task in the queue holds without a wait on its record. */}
        {!hasWaitRows(loaded.run) && !hasWorkerWaitDetails(loaded.run) && waits}
        {loaded.rows}
      </> : <>
        {waits}
        {workers.length > 0 && <Fact label="Workers">{workerTallyTexts(workers).join(', ')}</Fact>}
        <Branch row={row} />
        <Agent row={row} />
      </>}
    </div>} />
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
  const { pin, current, close } = selection
  const row = current ?? pin
  if (!row) return null
  const { run, projectId } = row
  const project = projects?.find(p => p.projectId === projectId && p.loaded && !p.unavailable)
  return <section data-slot="flight-lock" aria-label="Lock" className="grid gap-2 rounded-xl border border-border bg-card p-4 text-xs wrap-anywhere">
    <CodedHeading code={run.squawkCode} className="gap-y-2" top={<div className="flex items-center gap-2">
      <h2 className="shrink-0 font-semibold">Lock</h2>
      <span className="min-w-0 truncate text-muted-foreground" title={row.global?.projectName}>{row.global?.projectName}</span>
      {current && <strong className={`ms-auto shrink-0 ${SEMANTIC_TEXT_CLASS.running}`}>{offline && <span data-slot="last-known">Last known: </span>}{current.group}</strong>}
      <Button variant="ghost" size="icon-sm" className={`-me-2 -my-2 shrink-0 ${current ? '' : 'ms-auto'}`} aria-label="Close" title="Close (Esc)" onClick={close}><XIcon aria-hidden="true" /></Button>
    </div>} title={<h3 aria-live="polite" className="text-base font-semibold">{runTitle(run)}</h3>} />
    {current ? <Facts now={now} row={current} project={project} /> : <p role="status">
      {uncertain ? 'Could not confirm whether this task is still in flight.' : 'This task has left In flight.'}
    </p>}
    <Button asChild size="sm" className="justify-self-start"><Link to={scopeTo(projectId, `/tasks/${encodeURIComponent(run.id)}`)}>Open thread</Link></Button>
  </section>
}
