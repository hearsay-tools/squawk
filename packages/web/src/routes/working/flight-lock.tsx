import { useServerOffline } from '@/api/server-connection'
import { Link } from 'react-router'
import type { ActivityProject } from '@open-mercato/cezar-api-client/contract/activity'
import { formatFullTime } from '@/components/data-primitives'
import { SquawkCode } from '@/components/squawk-code'
import { Button } from '@/components/ui/button'
import { shortAge, withAgo } from '@/lib/format'
import { scopeTo } from '@/lib/project-router'
import { rawRunStatusLabel, SEMANTIC_TEXT_CLASS } from '@/lib/status-semantics'
import { runTitle } from '@/lib/task-groups'
import { prNumber, taskPrUrl } from '@/lib/tasks-table'
import { FlightComposer } from './flight-composer'
import { stageName, waitLabel, type FlightRow } from './flight-model'
import type { FlightSelection } from './use-flight-selection'
import './flight-lock.css'

function Requests({ project, id }: { project: ActivityProject | undefined; id: string }) {
  const requests = project?.requests.filter(r => r.senderRunId === id || r.recipientRunId === id)
  if (!requests?.length) return null
  return <div>
    <dt>Open requests</dt>
    <dd><ul>{requests.map(r => <li key={r.requestId}>
      {r.senderRunId === id ? `To ${r.recipientTitle ?? r.recipientRunId}` : `From ${r.senderTitle ?? r.senderRunId}`}: {r.text}
    </li>)}</ul></dd>
  </div>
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

function Facts({ row, project, now }: { row: FlightRow; now: number; project: ActivityProject | undefined }) {
  const { run, live } = row
  const pr = taskPrUrl(run)
  const start = run.startedAt ?? live?.startedAt
  const timestamp = start ?? run.createdAt
  return <>
    <div className="flex flex-wrap items-center gap-2 text-muted-foreground">
      {live && <span>{stageName(live.stage)}</span>}
      <time dateTime={timestamp} title={formatFullTime(timestamp)}>{start ? 'started' : 'created'} {withAgo(shortAge(timestamp, now))}</time>
      <SquawkCode code={run.squawkCode} />
    </div>
    <Outputs row={row} />
    <dl>
      {row.group === 'Holding' && <div><dt>Waits for</dt><dd title={row.state}>{waitLabel(row)}</dd></div>}
      {live && live.workers.length > 0 && <div><dt>Workers</dt><dd><ul>
        {live.workers.map(worker => <li key={worker.runId}>{worker.title} · {rawRunStatusLabel(worker.status)}</li>)}
      </ul></dd></div>}
      <Requests project={project} id={run.id} />
      {run.branch && <div><dt>Branch</dt><dd className="font-mono">{run.branch}</dd></div>}
      {pr && <div><dt>Pull request</dt><dd><a className="text-accent-text hover:underline" href={pr} target="_blank" rel="noreferrer">
        {prNumber(pr) ? `PR #${prNumber(pr)}` : pr}
      </a></dd></div>}
    </dl>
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
      <h2 className="font-semibold">Lock</h2>
      <span className="text-muted-foreground">{row.global?.projectName}</span>
      {current && <strong className={`ms-auto ${SEMANTIC_TEXT_CLASS.running}`}>{offline && <span data-slot="last-known">Last known: </span>}{current.group}</strong>}
    </div>
    <h3 aria-live="polite" className="text-base font-semibold">{runTitle(run)}</h3>
    {current ? <Facts now={now} row={current} project={project} /> : <p role="status">
      {uncertain ? 'Could not confirm whether this task is still in flight.' : 'This task has left In flight.'}
    </p>}
    {current && <FlightComposer key={current.key} row={current} />}
    <Button asChild size="sm" className="justify-self-start"><Link to={scopeTo(projectId, `/tasks/${encodeURIComponent(run.id)}`)}>Open thread</Link></Button>
  </section>
}
