import { compactDuration } from '@/lib/format'
import { useNow } from '@/lib/use-now'
import { deriveAttention } from '@/lib/attention'
import { metaStateWord } from '@/lib/run-row-meta'
import { bucketOf, isOwnedWorker, queuePositions } from '@/lib/task-groups'
import type { RadarTask } from './tower-scope'
import type { Project } from './calm'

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

function deadline({ run }: RadarTask, now: number) {
  const at = run.waitingOn?.kind === 'timer' ? Date.parse(run.waitingOn.at) : NaN
  return at > now ? at : Infinity
}

type Countdown = { at: number; title?: string }

function countdown({ at, title }: Countdown, now: number) {
  const seconds = Math.ceil((at - now) / 1000)
  if (!(seconds > 0)) return null
  const left = `in ${seconds < 60 ? `${seconds}s` : compactDuration(seconds)}`
  if (title === undefined) return left
  return <div>
    <dt>Next</dt>
    <dd className="flex min-w-0"><span className="truncate">{title}</span><span className="shrink-0">, {left}</span></dd>
  </div>
}

export function TimeLeft(props: Countdown) {
  const now = useNow(30_000)
  if (props.at <= now) return null
  return props.at - now <= 60_000 ? <Seconds {...props} /> : countdown(props, now)
}

function Seconds(props: Countdown) {
  return countdown(props, useNow(1000))
}

/** Keep relative wait words current. Only the last minute of a countdown ticks each second. */
export function useFlight(projects: Project[]) {
  const now = useNow(30_000)
  const { running, holding } = radarTasks(projects, now)
  const first = [...holding].sort((a, b) => deadline(a, now) - deadline(b, now)
    || Date.parse(a.run.createdAt) - Date.parse(b.run.createdAt)).slice(0, 3)
  const at = first[0] ? deadline(first[0], now) : Infinity
  return { running, holding, first, at }
}
