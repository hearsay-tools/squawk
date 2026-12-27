import { useEffect, useReducer } from 'react'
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

export function TimeLeft({ at }: { at: number }) {
  const slow = useNow(30_000)
  return at - slow <= 60_000 ? <Seconds at={at} /> : <>in {compactDuration(Math.ceil((at - slow) / 1000))}</>
}

function Seconds({ at }: { at: number }) {
  const seconds = Math.ceil((at - useNow(1000)) / 1000)
  return seconds > 0 ? <>in {seconds}s</> : null
}

/** Only deadline crossings change the order. The countdown itself ticks in the label. */
export function useFlight(projects: Project[]) {
  const [, redraw] = useReducer(value => value + 1, 0)
  const now = Date.now()
  const { running, holding } = radarTasks(projects, now)
  const first = [...holding].sort((a, b) => deadline(a, now) - deadline(b, now)
    || Date.parse(a.run.createdAt) - Date.parse(b.run.createdAt)).slice(0, 3)
  const at = first[0] ? deadline(first[0], now) : Infinity
  useEffect(() => {
    if (!Number.isFinite(at)) return
    const timer = setTimeout(redraw, Math.min(2_147_483_647, Math.max(0, at - Date.now())))
    return () => clearTimeout(timer)
  }, [at])
  return { running, holding, first, at }
}
