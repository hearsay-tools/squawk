import { ArrowLeftIcon } from 'lucide-react'
import { Link } from 'react-router'
import type { RunSummary } from '@open-mercato/cezar-api-client'
import { Button } from '@/components/ui/button'
import { compactDuration } from '@/lib/format'
import { returnTask } from '@/lib/last-thread'
import { scopeTo } from '@/lib/project-router'
import { deriveAttention } from '@/lib/attention'
import { metaStateWord } from '@/lib/run-row-meta'
import { bucketOf, isOwnedWorker, queuePositions, runTitle } from '@/lib/task-groups'
import { useNow } from '@/lib/use-now'
import { ClearSkiesEmptyState, ClearSkiesRadar, type RadarTask } from './clear-skies-radar'

export type Project = { id: string; name: string; runs: readonly RunSummary[] }
const WORKING_TO = '../working'

/** Root tasks the Working group holds, split into those running now and the rest, which hold for something. */
function radarTasks(projects: readonly Project[], now: number): { running: RadarTask[]; holding: RadarTask[] } {
  const running: RadarTask[] = []
  const holding: RadarTask[] = []
  for (const project of projects) {
    const positions = queuePositions(project.runs)
    for (const run of project.runs) {
      if (isOwnedWorker(run) || run.archived || bucketOf(run, 'active') !== 'Working') continue
      if (run.status === 'running') {
        running.push({ projectId: project.id, run })
        continue
      }
      const stateWord = metaStateWord(deriveAttention(run), positions.get(run.id) ?? null, run, now)
      holding.push({ projectId: project.id, run, stateWord })
    }
  }
  return { running, holding }
}

function inFlightText(running: number, holding: number): string {
  const total = running + holding
  const notice = 'You get a notification when one needs you.'
  if (total === 0) return `No tasks in flight. ${notice}`
  return `${total} ${total === 1 ? 'task' : 'tasks'} in flight: ${running} running, ${holding} holding. ${notice}`
}

function deadline({ run }: RadarTask, now: number) {
  const at = run.waitingOn?.kind === 'timer' ? Date.parse(run.waitingOn.at) : NaN
  return at > now ? at : Infinity
}

function timeLeft(task: RadarTask, now: number) {
  const seconds = Math.ceil((deadline(task, now) - now) / 1000)
  if (!Number.isFinite(seconds)) return null
  return `in ${seconds < 10 ? `${seconds}s` : compactDuration(seconds)}`
}

function thread({ projectId, run }: RadarTask) {
  return scopeTo(projectId, `/tasks/${encodeURIComponent(run.id)}`)
}

function Holding({ tasks, now }: { tasks: RadarTask[]; now: number }) {
  const first = [...tasks].sort((a, b) => deadline(a, now) - deadline(b, now)
    || Date.parse(a.run.createdAt) - Date.parse(b.run.createdAt)).slice(0, 3)
  if (!first.length) return null
  return <section>
    <h2 className="text-sm font-semibold">Holding now</h2>
    <ul className="divide-y divide-border" aria-label="Holding now">
      {first.map(task => <li key={thread(task)}>
        <Link to={thread(task)} className="flex items-center gap-3 rounded-sm py-3 text-sm pointer-hover:text-accent-text">
          <span className="min-w-0 flex-1">
            <span className="block truncate">{runTitle(task.run)}</span>
            <span className="block truncate text-xs text-muted-foreground">{task.stateWord}</span>
          </span>
          <span className="text-xs tabular-nums text-muted-foreground">{timeLeft(task, now)}</span>
        </Link>
      </li>)}
    </ul>
  </section>
}

export function Calm({ projects, answered, dotLimit }: {
  projects: Project[]; answered: Parameters<typeof returnTask>[1]; dotLimit: number
}) {
  const now = useNow(1000)
  const { running, holding } = radarTasks(projects, now)
  const back = returnTask(projects, answered)
  return <div className="flex flex-col gap-5">
    {back ? <Link to={thread(back)} className="flex items-center gap-3 rounded-xl border border-border bg-card p-4 text-sm pointer-hover:border-accent-strong/50">
      <ArrowLeftIcon aria-hidden className="size-4 shrink-0" />
      <span className="min-w-0">
        <span className="block truncate font-semibold">Back to {runTitle(back.run)}</span>
        <span className="block text-xs text-muted-foreground">{deriveAttention(back.run).label}</span>
      </span>
    </Link> : null}
    <Holding tasks={holding} now={now} />
    <ClearSkiesEmptyState radar={<ClearSkiesRadar running={running} holding={holding} limit={dotLimit} workingTo={WORKING_TO} />} title="Tasks in flight"
      description={inFlightText(running.length, holding.length)}
      actions={<Button asChild variant="outline"><Link to={WORKING_TO} relative="path">See what's in flight</Link></Button>} />
  </div>
}
